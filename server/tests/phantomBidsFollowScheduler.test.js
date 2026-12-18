"use strict";

// b23 C2: phantom price-follow inside the scheduler: roll caps, live follow, decay, sale guard, bounds,
// switch off, restart and the bulk kinds (spec internal-docs/reviewers/market/SPEC-b23-C2-phantom-price-follow-DRAFT-20261109.md,
// rows F5-F12, F14, B1, B3). Daemon = the phantom fixture mock, store in memory.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const { readFollowConfig, floorCents } = require(path.join(base, "follow"));
const saleHook = require(path.join(base, "saleHook"));

const T0 = 100 * DAY;
const SALT = "c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2";
const silent = { info() {}, warn() {}, err() {}, debug() {} };

function build({ repo = makeMemoryRepo(), daemon = makeDaemon(), follow = {}, followOn = true, universe = makeUniverse(),
  stations = makeStations(14), overrides = {} } = {}) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 50, rollSpacingMs: 0, cohortCount: 1, cohortStaggerMs: 1_000,
    pActive: { high: 1, low: 1, null: 1 }, ...overrides,
    follow: readFollowConfig({ phantomBidsPriceFollowEnabled: followOn, phantomBidsFollowMinDepthIsk: 0, ...follow }) });
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const loaded = createUniverse(universe);
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent, universe: loaded, stations,
    hubStationIDs: new Set(), localRangeIDsFor: () => new Set(), newSalt: () => SALT });
  return { policy, state, ledger, daemon, scheduler, repo, stations, universe: loaded };
}

async function rollAll(env, atMs = T0 + 1_000) {
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(atMs);
  return atMs;
}

const regionOfStation = (env, stationID) => env.stations.find((s) => s.stationID === stationID).regionID;
const rowsAt = (env, stationID) => env.daemon.rowsByStation.get(stationID).rows;
const rowOf = (env, stationID, typeID) => rowsAt(env, stationID).find((row) => row.type_id === typeID);
const bestCalls = (env) => env.daemon.callsOf("GetBestMarketOrders");

// A station with rows and a type it lists, plus every station of that region listing the same type.
function pick(env, index = 0) {
  const [stationID, entry] = [...env.daemon.rowsByStation.entries()][index];
  const row = entry.rows[0];
  const regionID = regionOfStation(env, stationID);
  return { stationID, typeID: row.type_id, price: row.price, regionID };
}

function placeBid(env, { regionID, typeID, price, quantity = 1_000 }, source = "living_economy") {
  env.daemon.best.set(`${regionID}:${typeID}`, { ...(env.daemon.best.get(`${regionID}:${typeID}`) || {}), bid: price });
  env.scheduler.noteOrderWrite("PlaceOrder", { bid: true, price, quantity, source, type_id: typeID },
    { region_id: regionID, type_id: typeID, station_id: 1, solar_system_id: 1, order_id: "9" });
}

test("F5: roll caps are read once, stored before the Replace; a retry and a reapply send the same rows", async () => {
  // The same salt gives the same cycles: learn the rows without bids, then roll again with bids under them.
  const probe = build();
  await rollAll(probe);
  const { stationID, regionID } = pick(probe);
  const rolled = rowsAt(probe, stationID);
  const [capType, outType] = [rolled[0], rolled[1]];

  const env = build();
  env.daemon.best.set(`${regionID}:${capType.type_id}`, { bid: capType.price * 0.9 });
  env.daemon.best.set(`${regionID}:${outType.type_id}`, { ask: outType.price * 0.3 });
  // The first Replace of this station fails without an answer (outcome unknown).
  const call = env.daemon.call;
  let failed = false;
  env.daemon.call = async (method, params) => {
    if (method === "ReplaceSeedBuyOrders" && params.station_id === stationID && !failed) {
      failed = true;
      env.daemon.calls.push({ method, params: JSON.parse(JSON.stringify(params)) });
      throw new Error("socket closed");
    }
    return call(method, params);
  };
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + 1_000);
  const pending = env.state.getStation(stationID).pendingRoll;
  assert.ok(pending && pending.rollCap, "the roll's caps were stored before the Replace");
  const capped = floorCents(capType.price * 0.9 * 0.95);
  assert.equal(pending.rollCap[capType.type_id], capped);
  assert.equal(pending.rollCap[outType.type_id], 0, "an ask under half the rolled price withdraws the row");

  // The books move before the retry; the retry must not read them again.
  env.daemon.best.set(`${regionID}:${capType.type_id}`, { bid: capType.price * 0.6 });
  const readsBefore = bestCalls(env).length;
  for (let t = T0 + 2_000; !env.daemon.rowsByStation.has(stationID) && t < T0 + 10 * 60_000; t += 5_000) await env.scheduler.tick(t);
  const attempts = env.daemon.callsOf("ReplaceSeedBuyOrders").filter((c) => c.params.station_id === stationID);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].params.rows, attempts[0].params.rows, "byte-identical retry (no cycle_id_conflict)");
  const firstReplace = env.daemon.calls.findIndex((c) => c.method === "ReplaceSeedBuyOrders" && c.params.station_id === stationID);
  const ownRead = env.daemon.calls.slice(0, firstReplace).filter((c) => c.method === "GetBestMarketOrders").at(-1);
  assert.equal(bestCalls(env).slice(readsBefore).filter((c) => JSON.stringify(c.params) === JSON.stringify(ownRead.params)).length, 0,
    "no new roll read for the retried station");
  const sent = attempts[1].params.rows;
  assert.equal(sent.find((r) => r.type_id === capType.type_id).price, capped);
  assert.equal(sent.find((r) => r.type_id === outType.type_id), undefined, "the withdrawn row is not offered");
  const record = env.state.getStation(stationID);
  assert.deepEqual(record.rollCap, pending.rollCap);
  assert.equal(record.pendingRoll, undefined);

  // Boot reapply (the daemon lost the book): the roll's rows again, no read.
  env.daemon.rowsByStation.delete(stationID);
  const restarted = build({ repo: env.repo, daemon: env.daemon });
  await restarted.scheduler.initialize(T0 + 5 * 60_000);
  const reads = bestCalls(env).length;
  await restarted.scheduler.reconcile(T0 + 5 * 60_000);
  const reapply = env.daemon.callsOf("ReplaceSeedBuyOrders").filter((c) => c.params.station_id === stationID).at(-1);
  assert.equal(reapply.params.reason, "reapply");
  assert.deepEqual(reapply.params.rows, sent, "the reapply sends the roll's rows byte for byte");
  assert.equal(bestCalls(env).length, reads, "no book read in reconcile");
});

test("F6: decay never lifts a capped row above its cap", async () => {
  const probe = build();
  await rollAll(probe);
  const { stationID, regionID } = pick(probe);
  const row = rowsAt(probe, stationID)[0];
  const env = build();
  env.daemon.best.set(`${regionID}:${row.type_id}`, { bid: row.price * 0.8 });
  await rollAll(env);
  const cap = env.state.getStation(stationID).rollCap[row.type_id];
  assert.ok(cap < row.price);
  env.scheduler.noteSale({ stationID, typeID: row.type_id, quantity: 1 });
  await env.scheduler.tick(T0 + 10_000);
  const decay = env.daemon.callsOf("AdjustSeedBuyOrders").flatMap((c) => c.params.adjustments).filter((a) => a.reason === "decay");
  assert.equal(decay.length, 1);
  assert.ok(decay[0].new_price <= cap, `decayed ${decay[0].new_price} stays under the cap ${cap}`);
});

test("F7/B1: a faction bid above a phantom row caps every row of that type in the region within 2 ticks; gone -> back up after the re-check", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  const holders = [...env.daemon.rowsByStation.entries()].filter(([id, e]) => regionOfStation(env, id) === regionID && e.rows.some((r) => r.type_id === typeID));
  const other = [...env.daemon.rowsByStation.entries()].find(([id, e]) => regionOfStation(env, id) !== regionID && e.rows.some((r) => r.type_id === typeID));
  placeBid(env, { regionID, typeID, price });
  await env.scheduler.tick(t + 5_000);
  await env.scheduler.tick(t + 10_000);
  const cap = floorCents(price * 0.95);
  for (const [id] of holders) {
    assert.ok(rowOf(env, id, typeID).price <= cap, `station ${id} capped under the bid`);
    assert.ok(rowOf(env, id, typeID).price < price);
  }
  if (other) assert.equal(rowOf(env, other[0], typeID).price, other[1].rows.find((r) => r.type_id === typeID).price, "another region is not touched");
  const record = env.state.getStation(stationID);
  assert.equal(record.liveCap[typeID].price, cap);
  // The bid is cancelled (no hook): the slow re-check lifts the row back to its own price.
  env.daemon.best.delete(`${regionID}:${typeID}`);
  await env.scheduler.tick(t + 3 * HOUR);
  assert.ok(rowOf(env, stationID, typeID).price <= cap, "not before recheckHours");
  await env.scheduler.tick(t + 6 * HOUR + 10_000);
  assert.equal(rowOf(env, stationID, typeID).price, price, "back to min(decayed, no cap) = its own price");
  assert.equal(env.state.getStation(stationID).liveCap, undefined);
});

test("F8: a very low order withdraws the row until the next roll; withdrawShare 0 follows it down instead", async () => {
  for (const share of [0.5, 0]) {
    const env = build({ follow: { phantomBidsFollowWithdrawShare: share } });
    const t = await rollAll(env);
    const { stationID, typeID, price, regionID } = pick(env);
    placeBid(env, { regionID, typeID, price: price * 0.2 });
    await env.scheduler.tick(t + 5_000);
    const row = rowOf(env, stationID, typeID);
    if (share === 0.5) {
      assert.equal(row.quantity, 0, "withdrawn");
      env.daemon.best.delete(`${regionID}:${typeID}`);
      await env.scheduler.tick(t + 7 * HOUR);
      assert.equal(rowOf(env, stationID, typeID).quantity, 0, "stays out until the next roll");
    } else {
      assert.ok(row.quantity > 0);
      assert.equal(row.price, floorCents(price * 0.2 * 0.95));
    }
  }
});

test("F9: a queued, unapplied event refuses a phantom sale above its cap; nothing is reserved; no event -> unchanged", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  saleHook.setActive({ ledger: env.ledger, scheduler: env.scheduler, policy: env.policy, universe: env.universe, now: () => t });
  try {
    const buyOrder = { seed_source: "phantom", station_id: stationID, region_id: regionID };
    const plain = saleHook.beginSale({ buyOrder, characterID: 90000001, stationID, typeID, price, quantity: 1 });
    assert.ok(plain.allowedQuantity > 0, "no pending event: the sale is unchanged");
    plain.abort();
    placeBid(env, { regionID, typeID, price });
    const refused = saleHook.beginSale({ buyOrder, characterID: 90000001, stationID, typeID, price, quantity: 1 });
    assert.equal(refused.allowedQuantity, 0);
    assert.equal(refused.refusal, saleHook.PHANTOM_PRICE_UPDATING);
    assert.equal(env.state.getDaily().worldPaid, 0, "ledger untouched");
    const under = saleHook.beginSale({ buyOrder, characterID: 90000001, stationID, typeID, price: floorCents(price * 0.95), quantity: 1 });
    assert.ok(under.allowedQuantity > 0, "a phantom row already at the cap may still buy");
    under.abort();
    assert.equal(bestCalls(env).filter((c) => c.params.type_ids.length === 1).length, 0, "no daemon call on the sale path");
    await env.scheduler.tick(t + 5_000);
    const after = saleHook.beginSale({ buyOrder, characterID: 90000001, stationID, typeID, price: rowOf(env, stationID, typeID).price, quantity: 1 });
    assert.ok(after.allowedQuantity > 0, "applied: the guard lets go");
    after.abort();
    assert.equal(env.scheduler.followStatus().refusedUpdating, 1);
  } finally {
    saleHook.setActive(null);
  }
});

test("F10: at most 2 best-order calls and typesPerTick types per tick; overflow is counted", async () => {
  const env = build({ stations: makeStations(70), follow: { phantomBidsFollowTypesPerTick: 16 }, overrides: { maxRollsPerTick: 100 } });
  const t = await rollAll(env);
  const callsBefore = bestCalls(env).length;
  for (const [stationID, entry] of env.daemon.rowsByStation) {
    for (const row of entry.rows) placeBid(env, { regionID: regionOfStation(env, stationID), typeID: row.type_id, price: row.price * 2 });
  }
  const queued = env.scheduler.followStatus().dirty;
  assert.ok(queued > 32);
  let previous = bestCalls(env).length;
  for (let i = 1; i <= 3; i += 1) {
    await env.scheduler.tick(t + i * 5_000);
    const now = bestCalls(env);
    const thisTick = now.slice(previous);
    assert.ok(thisTick.length <= 2, "<= 2 calls per tick");
    assert.ok(thisTick.reduce((n, c) => n + c.params.type_ids.length, 0) <= 16, "<= typesPerTick types");
    previous = now.length;
  }
  assert.ok(bestCalls(env).length > callsBefore);
  assert.equal(env.scheduler.followStatus().dirtyDropped, 0);
});

test("F11: switched off it is b22: same rows, no reads, no record fields, observer and guard inert", async () => {
  const off = build({ followOn: false });
  const on = build();
  await rollAll(off);
  await rollAll(on);
  const replaces = (env) => env.daemon.callsOf("ReplaceSeedBuyOrders").map((c) => c.params);
  assert.deepEqual(replaces(off), replaces(on), "no orders: the same Replace calls either way");
  const { stationID, typeID, price, regionID } = pick(off);
  placeBid(off, { regionID, typeID, price });
  await off.scheduler.tick(T0 + 10_000);
  off.scheduler.noteSale({ stationID, typeID, quantity: 1 });
  await off.scheduler.tick(T0 + 20_000);
  assert.equal(bestCalls(off).length, 0, "never reads the books while off");
  assert.equal(rowOf(off, stationID, typeID).price > floorCents(price * 0.95), true);
  assert.equal(off.scheduler.followGuard({ stationID, typeID, price }), false);
  for (const record of off.state.listStations()) {
    for (const key of ["rollCap", "liveCap", "pendingRoll"]) assert.equal(key in record, false);
  }
  assert.deepEqual(off.scheduler.followStatus(), { enabled: false });
});

test("F12/F14: caps survive a restart and are re-read once; a failed read changes nothing and is retried", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  placeBid(env, { regionID, typeID, price });
  env.daemon.bestFails = 1;
  await env.scheduler.tick(t + 5_000);
  assert.equal(rowOf(env, stationID, typeID).price, price, "fail closed: no change");
  assert.equal(env.scheduler.followStatus().errors, 1);
  assert.equal(env.scheduler.followStatus().dirty, 1, "still queued");
  await env.scheduler.tick(t + 10_000);
  const cap = floorCents(price * 0.95);
  assert.equal(rowOf(env, stationID, typeID).price, cap);

  const restarted = build({ repo: env.repo, daemon: env.daemon });
  await restarted.scheduler.initialize(t + HOUR);
  assert.equal(restarted.state.getStation(stationID).liveCap[typeID].price, cap, "persisted");
  const before = bestCalls(env).length;
  await restarted.scheduler.tick(t + HOUR + 5_000);
  const reread = bestCalls(env).slice(before);
  assert.ok(reread.some((c) => c.params.region_id === regionID && c.params.type_ids.includes(typeID)), "re-checked once after the restart");
  await restarted.scheduler.tick(t + HOUR + 10_000);
  assert.equal(bestCalls(env).length, before + reread.length, "once, not every tick");
});

test("F14: an old daemon without GetBestMarketOrders switches only the follow off; phantom bids keep rolling", async () => {
  const env = build();
  env.daemon.bestUnsupported = true;
  await rollAll(env);
  assert.ok(env.daemon.rowsByStation.size > 0, "rolled at own prices");
  assert.equal(env.scheduler.followStatus().state, "daemon_too_old");
  assert.equal(env.scheduler.status().state, "running");
});

test("B3: every ore, moon ore, mineral, ice, ice product, gas and moon material in the universe follows a bid above it", async () => {
  const real = require(path.join(base, "phantomBidUniverse.json"));
  const wanted = (range) => ["ore", "mineral", "ice", "gas"].includes(range.kind) || range.name === "Moon Materials";
  const ranges = real.ranges.filter(wanted);
  const kinds = new Set(ranges.map((r) => r.name));
  for (const name of ["Mineral", "Ice", "Ice Product", "Harvestable Cloud", "Moon Materials", "Veldspar", "Rare Moon Asteroids"]) {
    assert.ok(kinds.has(name), `group ${name} is in the walk`);
  }
  const universe = { ...real, ranges };
  const stations = [{ stationID: 60003760, solarSystemID: 30000142, regionID: 10000002, security: 0.9 }];
  const env = build({ universe, stations, follow: { phantomBidsFollowTypesPerTick: 512 },
    overrides: { rangesPerStation: [ranges.length, ranges.length], itemShare: [1, 1], maxItemsPerRange: 1_000, localShare: 0 } });
  const t = await rollAll(env);
  const rows = rowsAt(env, 60003760);
  const expected = new Set(env.universe.ranges.flatMap((r) => r.items.filter((i) => i.grade !== "special").map((i) => i.typeID)));
  assert.deepEqual(new Set(rows.map((r) => r.type_id)), expected, "the station lists every type of these groups");
  const bids = new Map();
  for (const row of rows) {
    bids.set(row.type_id, row.price);
    placeBid(env, { regionID: 10000002, typeID: row.type_id, price: row.price });
  }
  for (let i = 1; i <= 4; i += 1) await env.scheduler.tick(t + i * 5_000);
  for (const row of rowsAt(env, 60003760)) {
    assert.ok(row.price < bids.get(row.type_id) || row.quantity === 0, `type ${row.type_id} is under the bid ${bids.get(row.type_id)}`);
  }
});
