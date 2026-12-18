"use strict";

// Phantom bids: scheduler, expiry, reconciliation, kill switch (plan sections 0.3, 0.10 items 3-4).
// The daemon is the mock from helpers/phantomBidsFixture (P1's RPC names), the store is in memory.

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

const T0 = 100 * DAY;
const silent = { info() {}, warn() {}, err() {}, debug() {} };

function build({ repo = makeMemoryRepo(), daemon = makeDaemon(), stationCount = 60, overrides = {} } = {}) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, ...overrides });
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const stations = makeStations(stationCount);
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(),
    localRangeIDsFor: () => new Set() });
  return { policy, state, ledger, daemon, scheduler, repo, stations };
}

async function runUntil(env, fromMs, toMs, stepMs = 5_000) {
  const perTick = [];
  for (let t = fromMs; t <= toMs; t += stepMs) {
    const result = await env.scheduler.tick(t);
    perTick.push(result.rolled + (result.restored || 0));
  }
  return perTick;
}

test("initialize creates the world salt once and a cycle record per station with cohort offsets", async () => {
  const env = build();
  await env.scheduler.initialize(T0);
  const salt = env.state.getMeta().salt;
  assert.match(salt, /^[0-9a-f]{32}$/);
  assert.equal(env.state.listStations().length, 60);
  const offsets = env.state.listStations().map((r) => r.nextRollAtMs - T0);
  assert.ok(offsets.every((ms) => ms >= 0 && ms < 24 * 60_000), "within the 24 cohorts");
  assert.ok(new Set(offsets.map((ms) => Math.floor(ms / 60_000))).size >= 15, "spread over most cohorts");
  const again = build({ repo: env.repo, daemon: env.daemon });
  await again.scheduler.initialize(T0 + HOUR);
  assert.equal(again.state.getMeta().salt, salt, "the salt is never regenerated");
  assert.equal(env.daemon.calls.length, 0, "initialize sends nothing to the daemon");
});

test("nothing is sent before a station is due; rolls are bounded per tick and use P1's row shape", async () => {
  const env = build();
  await env.scheduler.initialize(T0);
  const first = await env.scheduler.tick(T0 - 1);
  assert.equal(first.rolled, 0);
  const perTick = await runUntil(env, T0, T0 + 3 * HOUR);
  assert.ok(Math.max(...perTick) <= 5, "max rolls per tick respected");
  const replaces = env.daemon.callsOf("ReplaceSeedBuyOrders");
  assert.ok(replaces.length > 0);
  for (const { params } of replaces) {
    assert.ok(Number.isInteger(params.station_id));
    assert.match(String(params.cycle_id), /^\d+:\d+\.\d+$/);
    for (const row of params.rows) {
      assert.deepEqual(Object.keys(row).sort(), ["price", "quantity", "type_id"]);
      assert.ok(row.price > 0 && row.quantity >= 1 && Number.isInteger(row.type_id));
    }
  }
  const records = env.state.listStations();
  assert.ok(records.every((r) => r.cycleNo >= 1), "everyone rolled once in 3 h with 10-minute cohorts");
  assert.ok(records.every((r) => r.nextRollAtMs >= T0 && r.nextRollAtMs - T0 > 0));
});

test("each station re-rolls after 24-48 h; no fingerprint repeats; expired rows are replaced", async () => {
  const env = build({ stationCount: 30, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 8 * DAY, 60_000);
  for (const record of env.state.listStations()) {
    assert.ok(record.cycleNo >= 4 && record.cycleNo <= 9, `cycles in 8 days: ${record.cycleNo}`);
    const all = [record.fingerprint, ...record.history].filter(Boolean);
    assert.equal(new Set(all).size, all.length, "no repeated fingerprint");
    assert.ok(record.history.length <= 8);
    assert.ok(record.nextRollAtMs > T0 + 8 * DAY - 48 * HOUR);
  }
  const rolledTimes = new Map();
  for (const call of env.daemon.callsOf("ReplaceSeedBuyOrders")) {
    rolledTimes.set(call.params.station_id, (rolledTimes.get(call.params.station_id) || 0) + 1);
  }
  assert.ok([...rolledTimes.values()].every((n) => n >= 4));
});

test("a failed daemon call keeps the station due and retries without advancing the cycle", async () => {
  const env = build({ stationCount: 3, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  env.daemon.failNext = new Error("connection reset");
  await env.scheduler.tick(T0 + HOUR);
  const afterFail = env.state.listStations().filter((r) => r.cycleNo === 0).length;
  assert.equal(afterFail, 3, "the failed roll stopped the batch and advanced nothing");
  assert.equal(env.daemon.callsOf("ReplaceSeedBuyOrders").length, 1);
  await env.scheduler.tick(T0 + HOUR + 5_000);
  assert.ok(env.state.listStations().every((r) => r.cycleNo === 1), "retried and rolled");
});

test("one unknown item type does not stop a station: it is dropped for good and the rest is sent in the same tick", async () => {
  const env = build({ stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 }, rangesPerStation: [12, 12], itemShare: [1, 1] } });
  env.daemon.unknownTypes = new Set([1000, 1001]);
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  const result = await env.scheduler.tick(T0 + HOUR);
  assert.equal(result.rolled, 5);
  const replaces = env.daemon.callsOf("ReplaceSeedBuyOrders");
  const accepted = replaces.filter((c) => c.params.rows.every((r) => !env.daemon.unknownTypes.has(r.type_id)));
  assert.ok(accepted.length >= 5, "each station ended with a Replace that holds no unknown type");
  assert.deepEqual([...env.state.getMeta().badTypeIDs].sort(), [1000, 1001]);
  const before = replaces.length;
  await env.scheduler.tick(T0 + HOUR + 5_000);
  const after = env.daemon.callsOf("ReplaceSeedBuyOrders").slice(before);
  assert.ok(after.length >= 1 && after.every((c) => c.params.rows.every((r) => !env.daemon.unknownTypes.has(r.type_id))), "later rolls never offer them");
  assert.ok(env.state.listStations().every((r) => r.cycleNo >= 1));
});

test("a definitive refusal postpones that station (1 h, doubling) and the batch goes on; no hammering", async () => {
  const env = build({ stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  env.daemon.refuseWith = "seed_buy:value_too_high: row worth more than 25000000 may hold at most 2 units";
  const first = await env.scheduler.tick(T0 + HOUR);
  assert.equal(first.rolled, 0);
  const attempts = env.daemon.callsOf("ReplaceSeedBuyOrders").length;
  assert.equal(attempts, 5, "all five due stations were tried once (the batch is not abandoned after the first refusal)");
  assert.ok(env.state.listStations().filter((r) => r.failures === 1 && r.nextRollAtMs >= T0 + 2 * HOUR).length >= 5);
  await env.scheduler.tick(T0 + HOUR + 5_000);
  assert.ok(env.daemon.callsOf("ReplaceSeedBuyOrders").length <= attempts + 1, "refused stations wait; only the sixth station is tried");
  env.daemon.refuseWith = null;
  await env.scheduler.tick(T0 + 4 * HOUR);
  assert.ok(env.state.listStations().filter((r) => r.cycleNo >= 1).length >= 5, "after the postponement they roll normally");
  assert.ok(env.state.listStations().filter((r) => r.cycleNo >= 1).every((r) => r.failures === 0));
});

test("rolls inside one tick are paced: a pause between daemon writes, none before the first", async () => {
  const sleeps = [];
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 1_000, rollSpacingMs: 250, pActive: { high: 1, low: 1, null: 1 } });
  const repo = makeMemoryRepo(), daemon = makeDaemon();
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const scheduler = createScheduler({ policy, state, ledger, daemon, log: silent, universe: createUniverse(makeUniverse()),
    stations: makeStations(20), hubStationIDs: new Set(), localRangeIDsFor: () => new Set(), sleep: async (ms) => { sleeps.push(ms); } });
  await scheduler.initialize(T0);
  await scheduler.reconcile(T0);
  const result = await scheduler.tick(T0 + HOUR);
  assert.equal(result.rolled, 5);
  assert.deepEqual(sleeps, [250, 250, 250, 250], "four pauses between five writes");
  sleeps.length = 0;
  const idle = await scheduler.tick(T0 + HOUR + 1);
  assert.ok(idle.rolled <= 5);
  const off = normalizePolicy({ enabled: true, rollSpacingMs: 0 });
  assert.equal(off.rollSpacingMs, 0, "0 switches pacing off");
});

test("startup repairs are paced too: a rebuilt market re-applies its books with a pause between writes", async () => {
  const daemon = makeDaemon();
  const env = build({ daemon, stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const keys = [...daemon.rowsByStation.keys()];
  assert.ok(keys.length >= 10);
  for (const id of keys.slice(0, 10)) daemon.rowsByStation.delete(id); // the daemon lost ten books
  const sleeps = [];
  const policy = normalizePolicy({ enabled: true, cohortStaggerMs: 60_000, rollSpacingMs: 250, pActive: { high: 1, low: 1, null: 1 } });
  const state = createPhantomState({ repo: env.repo });
  const again = createScheduler({ policy, state, ledger: createBudgetLedger({ policy, state }), daemon, log: silent, universe: createUniverse(makeUniverse()),
    stations: makeStations(12), hubStationIDs: new Set(), localRangeIDsFor: () => new Set(), sleep: async (ms) => { sleeps.push(ms); } });
  await again.initialize(T0 + 3 * HOUR + 60_000);
  const report = await again.reconcile(T0 + 3 * HOUR + 60_000);
  assert.equal(report.reapplied, 10);
  assert.deepEqual(sleeps, new Array(9).fill(250), "nine pauses between ten repair writes");
});

test("a station that was active and rolls inactive gets its rows cleared", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 0.5, low: 0.5, null: 0.5 } } });
  await env.scheduler.initialize(T0);
  let sawClear = false, sawRows = false;
  for (let day = 0; day < 40 && !(sawClear && sawRows); day += 1) {
    await env.scheduler.tick(T0 + (day + 1) * 49 * HOUR);
    const last = env.daemon.callsOf("ReplaceSeedBuyOrders").at(-1);
    if (last && last.params.rows.length === 0) sawClear = true;
    if (last && last.params.rows.length > 0) sawRows = true;
  }
  assert.ok(sawRows && sawClear, "rows when active, an empty replace when the next cycle is inactive");
  for (const call of env.daemon.callsOf("ReplaceSeedBuyOrders")) {
    assert.ok(call.params.rows.length > 0 || env.daemon.calls.some((c) => c.params.station_id === call.params.station_id));
  }
});

test("an inactive station that never had rows costs no RPC", async () => {
  const env = build({ stationCount: 20, overrides: { pActive: { high: 0, low: 0, null: 0 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 5 * HOUR, 30_000);
  assert.ok(env.daemon.calls.every((call) => /^(List(Phantom)?SeedBuy|GetSeedBuyHoldState)/.test(call.method)), "only the startup reads, no write");
  assert.ok(env.state.listStations().every((r) => r.cycleNo >= 1), "cycles still advance");
});

test("sales drive decay: the sold row is repriced through AdjustSeedBuyOrders, floored at 50%", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + HOUR);
  const rolled = env.daemon.callsOf("ReplaceSeedBuyOrders")[0].params;
  const row = [...rolled.rows].sort((a, b) => b.quantity - a.quantity)[0];
  env.scheduler.noteSale({ stationID: rolled.station_id, typeID: row.type_id, quantity: Math.floor(row.quantity / 2), nowMs: T0 + HOUR });
  await env.scheduler.tick(T0 + HOUR + 5_000);
  const adjust = env.daemon.callsOf("AdjustSeedBuyOrders");
  assert.equal(adjust.length, 1);
  const order = adjust[0].params.adjustments.find((o) => o.type_id === row.type_id);
  assert.equal(order.adjustment_id, undefined, "decay sets an absolute price, so it is retry-safe without a receipt id (the daemon keeps each id ~300 bytes)");
  assert.equal(order.station_id, rolled.station_id);
  assert.ok(order.new_price < row.price && order.new_price >= row.price * 0.5 - 0.01);
  assert.equal(order.new_quantity, undefined, "decay changes price only; the daemon owns quantity");
  assert.equal(order.allow_create, undefined, "decay never creates a row");
  env.scheduler.noteSale({ stationID: rolled.station_id, typeID: row.type_id, quantity: row.quantity * 5, nowMs: T0 + HOUR + 6_000 });
  await env.scheduler.tick(T0 + HOUR + 10_000);
  const floor = env.daemon.callsOf("AdjustSeedBuyOrders").at(-1).params.adjustments.find((o) => o.type_id === row.type_id);
  assert.ok(Math.abs(floor.new_price - Math.round(row.price * 60) / 100) <= 0.011, "floor is 60% of the rolled price");
  assert.equal(floor.adjustment_id, undefined);
});

test("an exhausted station budget zeroes that lane's rows until the next roll, which restores them", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 1, low: 1, null: 1 }, playerDailyCapIsk: 1e12, rareStationShare: 1, rangesPerStation: [12, 12] } });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + HOUR);
  const record = env.state.listStations()[0];
  const rolled = env.daemon.callsOf("ReplaceSeedBuyOrders")[0].params;
  const universe = createUniverse(makeUniverse());
  const isSpecial = (row) => universe.gradeOf(row.type_id) === "special";
  const normalRows = rolled.rows.filter((r) => !isSpecial(r)), specialRows = rolled.rows.filter(isSpecial);
  assert.ok(normalRows.length > 0);
  assert.ok(specialRows.length > 0, "a rare station that offers every range buys rare loot too");
  const row = normalRows[0];
  const hold = env.ledger.reserve({ characterID: 9, stationID: record.stationID, typeID: row.type_id, price: row.price,
    quantity: row.quantity, nowMs: T0 + HOUR });
  // Spend the whole normal station budget in one go.
  env.state.saveStation({ ...env.state.getStation(record.stationID), spentIsk: record.budgetIsk });
  const settled = env.ledger.settle(hold.token, Math.max(1, hold.allowedQuantity), T0 + HOUR);
  assert.equal(settled.stationExhausted, true);
  env.scheduler.noteSale({ stationID: record.stationID, typeID: row.type_id, quantity: 1, nowMs: T0 + HOUR, lane: "normal", stationExhausted: true });
  const replacesBefore = env.daemon.callsOf("ReplaceSeedBuyOrders").length;
  await env.scheduler.tick(T0 + HOUR + 5_000);
  const zeroCalls = env.daemon.callsOf("AdjustSeedBuyOrders").filter((c) => c.params.adjustments.some((a) => a.reason === "budget_spent"));
  assert.equal(zeroCalls.length, 1);
  const zeroed = zeroCalls[0].params.adjustments;
  assert.deepEqual(zeroed.map((a) => a.type_id).sort((x, y) => x - y), normalRows.map((r) => r.type_id).sort((x, y) => x - y), "exactly the normal-lane rows");
  assert.ok(zeroed.every((a) => a.new_quantity === 0 && a.new_price === undefined && a.adjustment_id === undefined), "absolute zero, no receipt id");
  assert.equal(env.daemon.callsOf("ReplaceSeedBuyOrders").length, replacesBefore, "rows are zeroed in place, not deleted");
  assert.equal(env.daemon.visibleRowCount(), specialRows.length, "the rare lane keeps trading");
  assert.equal(env.state.getStation(record.stationID).haltedLanes.normal, true);
  await env.scheduler.tick(T0 + HOUR + 10_000);
  assert.equal(env.daemon.callsOf("AdjustSeedBuyOrders").filter((c) => c.params.adjustments.some((a) => a.reason === "budget_spent")).length, 1, "no repeat call");
  await env.scheduler.tick(T0 + 3 * DAY);
  const restored = env.daemon.callsOf("ReplaceSeedBuyOrders").at(-1);
  assert.ok(restored.params.rows.length > 0, "next roll puts a fresh book back");
  assert.deepEqual(env.state.getStation(record.stationID).haltedLanes, {});
  assert.equal(env.state.getStation(record.stationID).spentIsk, 0, "budget resets with the cycle");
});

test("a rare sale zeroes only that station's rare rows; the normal rows keep trading", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 1, low: 1, null: 1 }, rareStationShare: 1, rangesPerStation: [12, 12] } });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + HOUR);
  const record = env.state.listStations()[0];
  const rolled = env.daemon.callsOf("ReplaceSeedBuyOrders")[0].params;
  const universe = createUniverse(makeUniverse());
  const special = rolled.rows.filter((r) => universe.gradeOf(r.type_id) === "special");
  const normal = rolled.rows.filter((r) => universe.gradeOf(r.type_id) !== "special");
  assert.ok(special.length > 0 && normal.length > 0);
  const hold = env.ledger.reserve({ characterID: 9, stationID: record.stationID, typeID: special[0].type_id, price: special[0].price,
    quantity: 1, nowMs: T0 + HOUR, lane: "rare" });
  const settled = env.ledger.settle(hold.token, 1, T0 + HOUR);
  assert.equal(settled.stationExhausted, true);
  env.scheduler.noteSale({ stationID: record.stationID, typeID: special[0].type_id, quantity: 1, nowMs: T0 + HOUR, lane: "rare", stationExhausted: true });
  await env.scheduler.tick(T0 + HOUR + 5_000);
  assert.equal(env.daemon.visibleRowCount(), normal.length, "only the rare rows went to quantity 0");
  assert.equal(env.state.getStation(record.stationID).haltedLanes.rare, true);
  assert.equal(env.state.getStation(record.stationID).haltedLanes.normal, undefined);
});

test("world ceiling holds all phantom rows once; the next UTC day releases them; rolls wait while held", async () => {
  const env = build({ stationCount: 40, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const live = env.daemon.visibleRowCount();
  assert.ok(live > 100);
  const hold = env.ledger.reserve({ characterID: 9, stationID: env.stations[0].stationID, typeID: 1000, price: 10, quantity: 100, nowMs: T0 + 3 * HOUR });
  const settled = env.ledger.settle(hold.token, hold.allowedQuantity, T0 + 3 * HOUR);
  assert.equal(settled.worldExhausted, true);
  env.scheduler.noteSale({ stationID: env.stations[0].stationID, typeID: 1000, quantity: 100, nowMs: T0 + 3 * HOUR, worldExhausted: true });
  await env.scheduler.tick(T0 + 3 * HOUR + 5_000);
  const holds = env.daemon.callsOf("HoldSeedBuyOrders");
  assert.equal(holds.length, 1);
  assert.equal(holds[0].params.hold, true);
  assert.equal(holds[0].params.station_ids, undefined, "all phantom rows in one call, no 100k-row loop");
  assert.equal(env.daemon.visibleRowCount(), 0, "no bid is visible while the world ceiling is reached");
  assert.equal(env.state.getMeta().worldHalted, true);
  const replacesAtHalt = env.daemon.callsOf("ReplaceSeedBuyOrders").length;
  const row0 = [...env.daemon.rowsByStation.values()][0].rows[0];
  env.scheduler.noteSale({ stationID: [...env.daemon.rowsByStation.keys()][0], typeID: row0.type_id, quantity: 1, nowMs: T0 + 3 * HOUR + 6_000 });
  // Stations due while held do not publish new visible rows.
  await runUntil(env, T0 + 3 * HOUR + 10_000, T0 + 20 * HOUR, 60_000);
  assert.equal(env.daemon.callsOf("ReplaceSeedBuyOrders").length, replacesAtHalt, "rolls wait for the release");
  assert.equal(env.daemon.callsOf("AdjustSeedBuyOrders").length, 0, "no reprice while the world is held either");
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").length, 1, "only once");
  assert.equal(env.daemon.visibleRowCount(), 0);
  // Next UTC day (T0 is 00:00 UTC, so +1 day).
  await env.scheduler.tick(T0 + DAY + 1_000);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").length, 2);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders")[1].params.hold, false);
  assert.equal(env.state.getMeta().worldHalted, false);
  assert.ok(env.daemon.visibleRowCount() >= live * 0.8, "books are back at their rolled prices and quantities");
  await runUntil(env, T0 + DAY + 6_000, T0 + DAY + 3 * HOUR, 30_000);
  assert.ok(env.daemon.callsOf("ReplaceSeedBuyOrders").length > replacesAtHalt, "overdue stations roll again, in bounded batches");
});

test("restart mid-cycle: matching daemon rows cost no calls and keep counters; missing rows are re-applied; orphans cleared", async () => {
  const env = build({ stationCount: 20, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const callsBefore = env.daemon.calls.length;
  const listsBefore = env.daemon.callsOf("ListSeedBuyOrders").length;
  const hold = env.ledger.reserve({ characterID: 4, stationID: env.stations[1].stationID, typeID: 1000, price: 10, quantity: 5, nowMs: T0 + 3 * HOUR });
  env.ledger.settle(hold.token, 5, T0 + 3 * HOUR);
  // New process: same repo, same daemon rows.
  const restarted = build({ repo: env.repo, daemon: env.daemon, stationCount: 20, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await restarted.scheduler.initialize(T0 + 3 * HOUR + 60_000);
  const report = await restarted.scheduler.reconcile(T0 + 3 * HOUR + 60_000);
  assert.equal(report.reapplied, 0);
  assert.equal(report.orphansCleared, 0);
  assert.equal(report.rerolled, 0);
  assert.equal(restarted.state.getDaily().playerPaid["4"], 50, "counters persisted");
  assert.equal(env.daemon.callsOf("ListSeedBuyOrders").length - listsBefore, 1);
  const reconcileCalls = env.daemon.calls.slice(callsBefore).map((c) => c.method);
  assert.deepEqual(reconcileCalls, ["ListPhantomSeedBuyStations", "ListSeedBuyOrders", "GetSeedBuyHoldState"], "reconcile = one probe of the station list (old daemon: unsupported) + one row page + one read of the hold flags, nothing else");
  // Daemon lost one station's rows (e.g. a rebuilt market) and holds a stray one.
  const lostID = [...env.daemon.rowsByStation.keys()][0];
  env.daemon.rowsByStation.delete(lostID);
  env.daemon.rowsByStation.set(99999999, { cycle_id: "99999999:1.0", rows: [{ type_id: 34, price: 1, quantity: 1 }] });
  const second = build({ repo: env.repo, daemon: env.daemon, stationCount: 20, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await second.scheduler.initialize(T0 + 3 * HOUR + 120_000);
  const report2 = await second.scheduler.reconcile(T0 + 3 * HOUR + 120_000);
  assert.equal(report2.reapplied, 1);
  assert.equal(report2.orphansCleared, 1);
  assert.ok(env.daemon.rowsByStation.has(lostID));
  assert.ok(!env.daemon.rowsByStation.has(99999999));
});

test("restart reconcile uses the station list when the daemon has it (no row paging) and falls back when it does not", async () => {
  const daemon = makeDaemon({ stationList: true });
  const env = build({ daemon, stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const lostID = [...daemon.rowsByStation.keys()][0];
  daemon.rowsByStation.delete(lostID);
  daemon.rowsByStation.set(99999998, { cycle_id: "x", rows: [{ type_id: 34, price: 1, quantity: 1, held_quantity: 0 }] });
  const listBefore = daemon.callsOf("ListSeedBuyOrders").length;
  const again = build({ repo: env.repo, daemon, stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await again.scheduler.initialize(T0 + 3 * HOUR + 60_000);
  const report = await again.scheduler.reconcile(T0 + 3 * HOUR + 60_000);
  assert.equal(report.reapplied, 1);
  assert.equal(report.orphansCleared, 1);
  assert.equal(daemon.callsOf("ListPhantomSeedBuyStations").length >= 1, true);
  assert.equal(daemon.callsOf("ListSeedBuyOrders").length, listBefore, "no row paging when the station list exists");
});

test("long outage: on return every expired station re-rolls (no stale prices) and the rest are untouched", async () => {
  const env = build({ stationCount: 30, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const idsBefore = new Map(env.state.listStations().map((r) => [r.stationID, r.cycleNo]));
  const back = T0 + 6 * DAY;
  const restarted = build({ repo: env.repo, daemon: env.daemon, stationCount: 30, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await restarted.scheduler.initialize(back);
  const report = await restarted.scheduler.reconcile(back);
  assert.equal(report.rerolled, 30, "all 30 cycles ended during the outage");
  assert.equal(env.daemon.visibleRowCount(), 0, "yesterday's prices are held at once, before the first re-roll");
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").at(-1).params.hold, true);
  for (let i = 0; i < 20; i += 1) await restarted.scheduler.tick(back + i * 5_000);
  for (const record of restarted.state.listStations()) {
    assert.equal(record.cycleNo, idsBefore.get(record.stationID) + 1, "one new cycle, not six catch-up cycles");
    assert.ok(record.nextRollAtMs > back);
  }
  assert.equal(env.daemon.holdStations.size, 0, "every held station was released after its re-roll (the daemon keeps the hold flag)");
  assert.equal(env.daemon.visibleRowCount() > 100, true, "the fresh books are on sale, not stored held");
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").filter((c) => c.params.hold === false).length >= 30, true);
});

test("a restart between the outage hold and the re-roll still releases the station after its re-roll", async () => {
  const env = build({ stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const back = T0 + 6 * DAY;
  const first = build({ repo: env.repo, daemon: env.daemon, stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await first.scheduler.initialize(back);
  await first.scheduler.reconcile(back);
  assert.equal(env.daemon.visibleRowCount(), 0, "held");
  assert.equal(env.daemon.holdStations.size, 6);
  const second = build({ repo: env.repo, daemon: env.daemon, stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await second.scheduler.initialize(back + 1_000);
  const callsBefore = env.daemon.calls.length;
  await second.scheduler.tick(back + 2_000);
  const beforeFirstRoll = env.daemon.calls.slice(callsBefore);
  const firstReplace = beforeFirstRoll.findIndex((c) => c.method === "ReplaceSeedBuyOrders");
  assert.ok(firstReplace > 0);
  assert.equal(beforeFirstRoll.slice(0, firstReplace).filter((c) => c.method === "HoldSeedBuyOrders" && c.params.hold === false).length, 0,
    "outage-held stations are not released as 'strays' while they wait for their re-roll");
  await second.scheduler.tick(back + 7_000);
  assert.equal(env.daemon.holdStations.size, 0);
  assert.ok(env.daemon.visibleRowCount() > 0);
});

test("the UTC-midnight world release keeps stations that are still waiting for their re-roll held", async () => {
  const env = build({ stationCount: 6, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12, maxRollsPerTick: 1 } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const back = T0 + 6 * DAY + 3_600_000; // 01:00 UTC
  await env.scheduler.reconcile(back);        // outage: all six held, waiting for their re-roll
  const hold = env.ledger.reserve({ characterID: 9, stationID: env.stations[0].stationID, typeID: 1000, price: 10, quantity: 100, nowMs: back });
  env.ledger.settle(hold.token, hold.allowedQuantity, back);
  env.scheduler.noteSale({ stationID: env.stations[0].stationID, typeID: 1000, quantity: 100, nowMs: back, worldExhausted: true });
  await env.scheduler.tick(back + 1_000);    // world ceiling: Hold all
  const nextDay = back + DAY;
  await env.scheduler.tick(nextDay);         // midnight release + re-roll of one station
  const stale = [...env.daemon.rowsByStation.entries()].filter(([id, e]) => e.cycle_id && e.rows.some((r) => r.quantity > 0) &&
    env.state.getStation(id).cycleNo < 2);
  assert.equal(stale.length, 0, "no un-rerolled station shows its old prices after the world release");
  for (let i = 1; i <= 8; i += 1) await env.scheduler.tick(nextDay + i * 5_000);
  assert.equal(env.daemon.holdStations.size, 0);
  assert.ok(env.daemon.visibleRowCount() > 0);
});

// Market MUST: the daemon commits hold flags first and meta.worldHalted is saved afterwards; a crash in between must not freeze the bids.
async function crashedAfterFlag({ ceiling }) {
  const env = build({ stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const back = T0 + 3 * HOUR + 600_000;
  if (ceiling) {
    const hold = env.ledger.reserve({ characterID: 9, stationID: env.stations[0].stationID, typeID: 1000, price: 10, quantity: 100, nowMs: back });
    env.ledger.settle(hold.token, hold.allowedQuantity, back); // today's ledger sits at the 1,000 ISK ceiling
  }
  await env.daemon.call("HoldSeedBuyOrders", { hold: true, reason: "world_ceiling" }); // the daemon flag committed ...
  assert.equal(env.daemon.visibleRowCount(), 0);
  assert.equal(env.state.getMeta().worldHalted === true, false);                      // ... but the process died before meta was saved
  const restarted = build({ repo: env.repo, daemon: env.daemon, stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 } });
  await restarted.scheduler.initialize(back + 5_000);
  const report = await restarted.scheduler.reconcile(back + 5_000);
  return { env, restarted, report, back };
}

test("crash after the daemon world flag, ledger NOT at the ceiling: the stray flag is released at start (bids are not frozen)", async () => {
  const { env, report } = await crashedAfterFlag({ ceiling: false });
  assert.equal(report.holdSynced, "released");
  assert.equal(env.daemon.holdAll, false);
  assert.ok(env.daemon.visibleRowCount() > 0, "the books are back on sale");
});

test("crash after the daemon world flag, ledger AT the ceiling: the hold is finished as today's hold and released at the next UTC midnight", async () => {
  const { env, restarted, report, back } = await crashedAfterFlag({ ceiling: true });
  assert.equal(report.holdSynced, "finished");
  assert.equal(restarted.state.getMeta().worldHalted, true);
  assert.equal(restarted.state.getMeta().haltedDayKey, Math.floor(back / DAY));
  assert.equal(env.daemon.visibleRowCount(), 0, "still held today");
  await restarted.scheduler.tick(back + DAY); // next UTC day
  assert.equal(env.daemon.holdAll, false, "released at midnight");
  assert.equal(restarted.state.getMeta().worldHalted, false);
  assert.ok(env.daemon.visibleRowCount() > 0);
});

test("an intended hold of today is repeated once at start (finishes an interrupted sliced hold); stray station flags are released, outage holds are kept", async () => {
  const env = build({ stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const back = T0 + 3 * HOUR + 600_000;
  const hold = env.ledger.reserve({ characterID: 9, stationID: env.stations[0].stationID, typeID: 1000, price: 10, quantity: 100, nowMs: back });
  env.ledger.settle(hold.token, hold.allowedQuantity, back);
  env.scheduler.noteSale({ stationID: env.stations[0].stationID, typeID: 1000, quantity: 100, nowMs: back, worldExhausted: true });
  await env.scheduler.tick(back + 1_000);
  assert.equal(env.state.getMeta().worldHalted, true);
  const stray = [...env.daemon.rowsByStation.keys()][0];
  env.daemon.holdStations.add(stray); // a station flag nobody owns
  const holdsBefore = env.daemon.callsOf("HoldSeedBuyOrders").length;
  const again = build({ repo: env.repo, daemon: env.daemon, stationCount: 12, overrides: { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 } });
  await again.scheduler.initialize(back + 60_000);
  const report = await again.scheduler.reconcile(back + 60_000);
  const holdCalls = env.daemon.callsOf("HoldSeedBuyOrders").slice(holdsBefore).map((c) => [c.params.hold, c.params.station_ids ? c.params.station_ids.length : "all"]);
  assert.equal(report.holdSynced, "repeated");
  assert.deepEqual(holdCalls, [[true, "all"], [false, 1]], "the world hold is repeated once, the one stray station flag is released");
  assert.equal(report.strayStationHolds, 1);
  assert.equal(env.daemon.holdAll, true, "today's world hold stays");
  assert.equal(env.daemon.visibleRowCount(), 0);
});

test("a failed release leaves the station to be re-rolled as a replay and released on the next tick", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  const back = T0 + 6 * DAY;
  await env.scheduler.reconcile(back);
  assert.equal(env.daemon.holdStations.size, 1);
  const real = env.daemon.call.bind(env.daemon);
  let failRelease = true;
  env.daemon.call = async (method, params) => {
    if (method === "HoldSeedBuyOrders" && params.hold === false && failRelease) { failRelease = false; throw new Error("connection reset"); }
    return real(method, params);
  };
  await env.scheduler.tick(back + 1_000);
  assert.equal(env.daemon.holdStations.size, 1, "release failed, still held");
  await env.scheduler.tick(back + 7_000);
  assert.equal(env.daemon.holdStations.size, 0);
  assert.ok(env.daemon.visibleRowCount() > 0);
});

test("kill switch: disabling with live rows clears them once; disabled and empty never touches the daemon", async () => {
  const env = build({ stationCount: 20, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await runUntil(env, T0, T0 + 3 * HOUR, 30_000);
  assert.ok(env.daemon.rowsByStation.size > 0);
  const off = build({ repo: env.repo, daemon: env.daemon, stationCount: 20, overrides: { enabled: false } });
  await off.scheduler.initialize(T0 + 4 * HOUR);
  await off.scheduler.tick(T0 + 4 * HOUR);
  assert.equal(env.daemon.visibleRowCount(), 0, "rows zeroed");
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").length, 1);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders")[0].params.hold, true);
  await off.scheduler.tick(T0 + 4 * HOUR + 5_000);
  await off.scheduler.tick(T0 + 5 * HOUR);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").length, 1, "not repeated");
  assert.equal(off.scheduler.status().state, "off");
  assert.equal(off.state.getMeta().killSwitchEngaged, true);
  // Switching the feature back on releases the held rows first, then reconciles expired cycles.
  const on = build({ repo: env.repo, daemon: env.daemon, stationCount: 20, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await on.scheduler.initialize(T0 + 5 * HOUR);
  await on.scheduler.reconcile(T0 + 5 * HOUR);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").at(-1).params.hold, false);
  assert.ok(env.daemon.visibleRowCount() > 0);
  assert.equal(on.state.getMeta().killSwitchEngaged, false);
  const fresh = build({ overrides: { enabled: false } });
  await fresh.scheduler.initialize(T0);
  await fresh.scheduler.reconcile(T0);
  await fresh.scheduler.tick(T0 + HOUR);
  assert.deepEqual(fresh.daemon.calls.map((c) => c.method), ["ListSeedBuyOrders"], "a default-off world only looks once, read-only");
  assert.equal(fresh.state.getMeta().killSwitchEngaged, false);
});

test("feature OFF with phantom rows on the market but no JS state (lost or never saved): held once at start", async () => {
  const daemon = makeDaemon();
  daemon.rowsByStation.set(60000042, { cycle_id: "60000042:3.0", rows: [{ type_id: 34, price: 2.34, quantity: 5000, held_quantity: 0 }] });
  const off = build({ daemon, repo: makeMemoryRepo(), stationCount: 5, overrides: { enabled: false } });
  await off.scheduler.initialize(T0);
  await off.scheduler.reconcile(T0);
  assert.equal(daemon.visibleRowCount(), 0, "the stray phantom bid can no longer be sold into");
  assert.equal(daemon.callsOf("HoldSeedBuyOrders").length, 1);
  assert.equal(daemon.callsOf("HoldSeedBuyOrders")[0].params.hold, true);
  assert.deepEqual(daemon.calls.map((c) => c.method).sort(), ["HoldSeedBuyOrders", "ListSeedBuyOrders"], "read once, hold once, nothing else");
  await off.scheduler.tick(T0 + HOUR);
  assert.equal(daemon.callsOf("HoldSeedBuyOrders").length, 1, "not repeated");
  assert.equal(off.scheduler.isSettled(), true);
});

test("feature OFF: a daemon that is down is retried until it answers; an old daemon is simply fine", async () => {
  const daemon = makeDaemon();
  const off = build({ daemon, stationCount: 3, overrides: { enabled: false } });
  await off.scheduler.initialize(T0);
  daemon.failNext = new Error("connection refused");
  await off.scheduler.tick(T0);
  assert.equal(off.scheduler.isSettled(), false);
  await off.scheduler.tick(T0 + 5_000);
  assert.equal(off.scheduler.isSettled(), true, "second look succeeded");
  const old = build({ daemon: makeDaemon({ unsupported: true }), stationCount: 3, overrides: { enabled: false } });
  await old.scheduler.initialize(T0);
  await old.scheduler.tick(T0);
  assert.equal(old.scheduler.isSettled(), true, "an old daemon has no phantom rows to hold");
  assert.equal(old.scheduler.status().state, "off");
});

test("an old daemon without the RPCs switches the service off with one reason and no more calls", async () => {
  const daemon = makeDaemon({ unsupported: true });
  const env = build({ daemon, stationCount: 5, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  await env.scheduler.tick(T0 + HOUR);
  const callsAfterFirst = daemon.calls.length;
  await env.scheduler.tick(T0 + 2 * HOUR);
  assert.equal(daemon.calls.length, callsAfterFirst, "no retry storm");
  assert.equal(env.scheduler.status().state, "daemon_too_old");
  assert.match(env.scheduler.status().reason, /ReplaceSeedBuyOrders|unsupported/);
});

// #488: a world BEHIND a kept market (fresh or restored world, market not restored with it) reuses cycle
// ids the market already holds with other rows. The station must get through on a new id, not be refused
// forever; one log line per station; a retry of one roll never sends two row sets under one id.
test("#488 cycle_id_conflict: the station moves to a fresh revision and rolls; one log line per station", async () => {
  const warnings = [];
  const daemon = makeDaemon();
  const receipts = new Map(); // "station|cycle" -> rows hash, like the market's seed_buy_replacements
  const hashOf = (rows) => JSON.stringify(rows);
  const inner = daemon.call.bind(daemon);
  daemon.call = async (method, params) => {
    if (method === "ReplaceSeedBuyOrders") {
      const key = `${params.station_id}|${params.cycle_id}`;
      if (receipts.has(key) && receipts.get(key) !== hashOf(params.rows)) {
        daemon.calls.push({ method, params });
        throw new Error(`seed_buy:cycle_id_conflict: cycle ${params.cycle_id} was already applied to station ${params.station_id} with different rows`);
      }
      receipts.set(key, hashOf(params.rows));
    }
    return inner(method, params);
  };
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, pActive: { high: 1, low: 1, null: 1 } });
  const state = createPhantomState({ repo: makeMemoryRepo() });
  const stations = makeStations(3);
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger: createBudgetLedger({ policy, state }),
    daemon, log: { ...silent, warn: (line) => warnings.push(line) }, universe: createUniverse(makeUniverse()),
    stations, hubStationIDs: new Set(), localRangeIDsFor: () => new Set() });
  await scheduler.initialize(T0);
  await scheduler.reconcile(T0);
  // The kept market already applied cycles 1..3 (rev 0) of an older world with other rows at every station.
  for (const station of stations) {
    for (let cycle = 1; cycle <= 3; cycle += 1) receipts.set(`${station.stationID}|${station.stationID}:${cycle}.0`, "old-world-rows");
  }
  await scheduler.tick(T0 + HOUR);
  const records = state.listStations();
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.equal(record.cycleNo, 1, "the first roll went through");
    assert.equal(record.applied, true);
    assert.ok(record.rev > 0 && record.revBase === record.rev, "the roll moved to a fresh revision");
    assert.ok(!record.failures, "not postponed");
  }
  // Every id the world sent was either refused (old receipt) or carried exactly one row set.
  const sent = new Map();
  for (const call of daemon.callsOf("ReplaceSeedBuyOrders")) {
    const id = call.params.cycle_id, rows = hashOf(call.params.rows);
    if (receipts.get(`${call.params.station_id}|${id}`) === "old-world-rows") continue;
    assert.ok(!sent.has(id) || sent.get(id) === rows, `id ${id} never carries two row sets`);
    sent.set(id, rows);
  }
  // Later cycles keep the station's revision: no new conflict, no new log line.
  const attemptsAfterFirst = daemon.callsOf("ReplaceSeedBuyOrders").length;
  await scheduler.tick(records[0].nextRollAtMs + 1);
  for (const record of state.listStations()) assert.ok(!record.failures);
  const rolledAgain = daemon.callsOf("ReplaceSeedBuyOrders").slice(attemptsAfterFirst);
  assert.ok(rolledAgain.length > 0 && rolledAgain.every((call) => !/\.0$/.test(call.params.cycle_id)),
    "the next cycle uses the station's revision, not .0 again");
  const conflictLines = warnings.filter((line) => /cycle_id_conflict|cycle id conflict/i.test(line));
  assert.equal(conflictLines.length, 3, "one line per station, not per attempt");
});

test("#488 a conflict that keeps coming back is bounded: at most 3 attempts, then postponed as before", async () => {
  const env = build({ stationCount: 1, overrides: { pActive: { high: 1, low: 1, null: 1 } } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  env.daemon.refuseWith = "seed_buy:cycle_id_conflict: cycle X was already applied to station 1 with different rows";
  await env.scheduler.tick(T0 + HOUR);
  assert.equal(env.daemon.callsOf("ReplaceSeedBuyOrders").length, 3, "one try + two fresh revisions");
  const [record] = env.state.listStations();
  assert.equal(record.failures, 1, "then postponed (1 h, doubling) like any definitive refusal");
  assert.equal(record.cycleNo, 0, "nothing recorded as rolled");
});

// #488 review: the fresh revision is saved BEFORE it is sent. If the market takes the fresh id but the answer is lost
// (or the process stops), the retry must replay the SAME id (the market's receipt makes it idempotent), never draw a
// second revision: two ids for one cycle would apply it twice and pay its phantom budget twice.
test("#488 answer lost after the market took the fresh id: the retry replays the same id, one row set", async () => {
  const daemon = makeDaemon();
  const receipts = new Map();
  let loseNextAccept = false;
  const inner = daemon.call.bind(daemon);
  daemon.call = async (method, params) => {
    if (method === "ReplaceSeedBuyOrders") {
      const key = `${params.station_id}|${params.cycle_id}`, hash = JSON.stringify(params.rows);
      if (receipts.has(key) && receipts.get(key) !== hash) {
        daemon.calls.push({ method, params });
        throw new Error(`seed_buy:cycle_id_conflict: cycle ${params.cycle_id} was already applied to station ${params.station_id} with different rows`);
      }
      receipts.set(key, hash);
      if (loseNextAccept && !params.cycle_id.endsWith(".0")) {
        loseNextAccept = false;
        daemon.calls.push({ method, params });
        await inner(method, params); // the market applied it ...
        throw new Error("connection reset"); // ... but the answer never arrived
      }
    }
    return inner(method, params);
  };
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, pActive: { high: 1, low: 1, null: 1 } });
  const state = createPhantomState({ repo: makeMemoryRepo() });
  const stations = makeStations(1);
  const make = () => createScheduler({ sleep: async () => {}, policy, state, ledger: createBudgetLedger({ policy, state }),
    daemon, log: silent, universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(),
    localRangeIDsFor: () => new Set() });
  let scheduler = make();
  await scheduler.initialize(T0);
  await scheduler.reconcile(T0);
  const id = stations[0].stationID;
  receipts.set(`${id}|${id}:1.0`, "old-world-rows");
  loseNextAccept = true;
  await scheduler.tick(T0 + HOUR);
  assert.equal(state.getStation(id).cycleNo, 0, "the lost answer left the roll unrecorded");
  scheduler = make(); // the process restarts
  await scheduler.initialize(T0 + HOUR + 1);
  await scheduler.tick(T0 + 2 * HOUR);
  const record = state.getStation(id);
  assert.equal(record.cycleNo, 1, "the retry recorded the roll");
  const fresh = daemon.callsOf("ReplaceSeedBuyOrders").map((c) => c.params.cycle_id).filter((cid) => cid.startsWith(`${id}:1.`) && !cid.endsWith(".0"));
  assert.equal(new Set(fresh).size, 1, `one fresh id for cycle 1, sent ${[...new Set(fresh)].join(", ")}`);
  assert.equal(record.cycleId, fresh[0]);
  const applied = [...receipts.keys()].filter((key) => key.startsWith(`${id}|${id}:1.`) && !key.endsWith(".0"));
  assert.equal(applied.length, 1, "the market holds cycle 1 under one id only (one budget)");
});
