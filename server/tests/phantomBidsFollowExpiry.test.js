"use strict";

// b26: phantom price limits are re-checked when a player or faction order leaves the book. b23 C2 re-read a
// capped item only on a new order or after recheckHours (6 h), so an expired or cancelled best order kept
// its phantom rows wrong for hours: too low when the order that capped them expired, and too high when the
// best bid expired and left a lower one behind (the rule is "always under the best bid"). The market's
// terminal order events (GetOrderEvents: expired, cancelled) now queue the same re-read as a new order.
// Daemon = the phantom fixture mock, store in memory.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const { readFollowConfig, floorCents } = require(path.join(base, "follow"));

const T0 = 100 * DAY;
const SALT = "e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1";
const silent = { info() {}, warn() {}, err() {}, debug() {} };

function build({ follow = {}, followOn = true } = {}) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 50, rollSpacingMs: 0, cohortCount: 1, cohortStaggerMs: 1_000,
    pActive: { high: 1, low: 1, null: 1 },
    follow: readFollowConfig({ phantomBidsPriceFollowEnabled: followOn, phantomBidsFollowMinDepthIsk: 0, ...follow }) });
  const repo = makeMemoryRepo();
  const daemon = makeDaemon();
  const stations = makeStations(14);
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(), localRangeIDsFor: () => new Set(),
    newSalt: () => SALT });
  return { state, daemon, scheduler, stations };
}

async function rollAll(env) {
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + 1_000);
  return T0 + 1_000;
}

const regionOfStation = (env, stationID) => env.stations.find((s) => s.stationID === stationID).regionID;
const rowOf = (env, stationID, typeID) => env.daemon.rowsByStation.get(stationID).rows.find((row) => row.type_id === typeID);
const bestCalls = (env) => env.daemon.callsOf("GetBestMarketOrders").length;

function pick(env) {
  const [stationID, entry] = [...env.daemon.rowsByStation.entries()][0];
  const row = entry.rows[0];
  return { stationID, typeID: row.type_id, price: row.price, regionID: regionOfStation(env, stationID) };
}

function placeBid(env, { regionID, typeID, price, quantity = 1_000 }) {
  env.scheduler.noteOrderWrite("PlaceOrder", { bid: true, price, quantity, source: "living_economy", type_id: typeID },
    { region_id: regionID, type_id: typeID, station_id: 1, solar_system_id: 1, order_id: "9" });
}

// A GetOrderEvents answer, shaped as the daemon sends it (market-common MarketOrderEvent / OwnerOrderRow).
let eventID = 0;
function terminal({ regionID, typeID, price, bid = true, volRemaining = 1_000, source = "living_economy", eventType = "expired", seedSource }) {
  eventID += 1;
  return {
    event_id: String(eventID), event_type: eventType, occurred_at: "2026-11-17T00:00:00Z",
    order: { order_id: String(900 + eventID), owner_id: 1000035, is_corp: false, state: eventType, source, last_state_change_at: null,
      row: { order_id: String(900 + eventID), price, vol_remaining: volRemaining, type_id: typeID, range_value: 0, vol_entered: volRemaining,
        min_volume: 1, bid, issued_at: "2026-10-17T00:00:00Z", duration_days: 30, station_id: 60000004, region_id: regionID,
        solar_system_id: 30000001, constellation_id: 20000001, source, ...(seedSource ? { seed_source: seedSource } : {}) } },
  };
}

function deliver(env, events) {
  env.scheduler.noteOrderWrite("GetOrderEvents", { after_event_id: "0", limit: 100 }, events);
}

test("an expired faction bid that capped a phantom row lifts the row at the next tick, not after recheckHours", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  env.daemon.best.set(`${regionID}:${typeID}`, { bid: price });
  placeBid(env, { regionID, typeID, price });
  await env.scheduler.tick(t + 5_000);
  const cap = floorCents(price * 0.95);
  assert.equal(rowOf(env, stationID, typeID).price, cap, "capped under the bid");

  env.daemon.best.delete(`${regionID}:${typeID}`);
  deliver(env, [terminal({ regionID, typeID, price })]);
  await env.scheduler.tick(t + 10_000);
  assert.equal(rowOf(env, stationID, typeID).price, price, "back to its own price once the bid expired");
  assert.equal(env.state.getStation(stationID).liveCap, undefined);
});

test("an expired best bid that leaves a lower bid behind pulls the row under the lower bid at once (expired and cancelled)", async () => {
  for (const eventType of ["expired", "cancelled"]) {
    const env = build();
    const t = await rollAll(env);
    const { stationID, typeID, price, regionID } = pick(env);
    // Two bids live: 1.5x (the best; its cap does not bind) and 0.8x under it.
    env.daemon.best.set(`${regionID}:${typeID}`, { bid: price * 1.5 });
    placeBid(env, { regionID, typeID, price: price * 1.5 });
    await env.scheduler.tick(t + 5_000);
    assert.equal(rowOf(env, stationID, typeID).price, price, `${eventType}: the 1.5x bid does not bind`);

    env.daemon.best.set(`${regionID}:${typeID}`, { bid: price * 0.8 });
    deliver(env, [terminal({ regionID, typeID, price: price * 1.5, eventType })]);
    await env.scheduler.tick(t + 10_000);
    const row = rowOf(env, stationID, typeID);
    assert.ok(row.price <= floorCents(price * 0.8 * 0.95), `${eventType}: under the remaining 0.8x bid (${row.price})`);
    assert.ok(row.quantity > 0, `${eventType}: followed, not withdrawn`);
  }
});

test("an expired ask is re-checked the same way", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  env.daemon.best.set(`${regionID}:${typeID}`, { ask: price * 0.9 });
  env.scheduler.noteOrderWrite("PlaceOrder", { bid: false, price: price * 0.9, quantity: 1_000, source: "living_station", type_id: typeID },
    { region_id: regionID, type_id: typeID, station_id: 1, solar_system_id: 1, order_id: "9" });
  await env.scheduler.tick(t + 5_000);
  assert.ok(rowOf(env, stationID, typeID).price < price, "capped under the ask");
  env.daemon.best.delete(`${regionID}:${typeID}`);
  deliver(env, [terminal({ regionID, typeID, price: price * 0.9, bid: false, source: "living_station" })]);
  await env.scheduler.tick(t + 10_000);
  assert.equal(rowOf(env, stationID, typeID).price, price);
});

test("terminal events that cannot move a phantom cap queue no read; a gone order skips the min-depth filter", async () => {
  const env = build({ follow: { phantomBidsFollowMinDepthIsk: 1_000_000 } });
  const t = await rollAll(env);
  const { typeID, price, regionID } = pick(env);
  const unlistedType = 999_999;
  const otherRegion = env.stations.map((s) => s.regionID).find((id) => id !== regionID) || regionID + 1;
  const before = bestCalls(env);
  const deep = Math.ceil(2_000_000 / price);
  deliver(env, [
    terminal({ regionID, typeID, price, volRemaining: deep, source: "seed", seedSource: "phantom" }), // a phantom row
    terminal({ regionID, typeID, price, volRemaining: deep, source: "living_station" }),             // not a bid source
    terminal({ regionID, typeID, price, volRemaining: deep, bid: false, source: "living_economy" }), // not an ask source
    terminal({ regionID, typeID: unlistedType, price, volRemaining: deep }),                         // phantom does not list it
    terminal({ regionID: 0, typeID, price, volRemaining: deep }),                                     // no region
    terminal({ regionID, typeID, price, volRemaining: deep, eventType: "open" }),                    // not terminal
  ]);
  deliver(env, null);
  deliver(env, { events: [] });
  await env.scheduler.tick(t + 5_000);
  assert.equal(bestCalls(env), before, "no best-order read");
  if (otherRegion !== regionID) {
    deliver(env, [terminal({ regionID: otherRegion, typeID: unlistedType, price, volRemaining: deep })]);
    await env.scheduler.tick(t + 10_000);
    assert.equal(bestCalls(env), before, "another region's unlisted type: no read");
  }
  deliver(env, [terminal({ regionID, typeID, price, volRemaining: deep })]);
  await env.scheduler.tick(t + 15_000);
  assert.equal(bestCalls(env), before + 1, "a deep enough player/faction bid on a listed type: one read");
  // A deep order that set the cap and was mostly filled before it expired: its leftover is under min depth, but the
  // cap it set must still be re-read (the depth filter is for new orders, not for orders leaving the book).
  deliver(env, [terminal({ regionID, typeID, price, volRemaining: 1 })]);
  await env.scheduler.tick(t + 20_000);
  assert.equal(bestCalls(env), before + 2, "a gone order is re-read whatever its leftover volume");
});

test("switched off: terminal events are ignored", async () => {
  const env = build({ followOn: false });
  const t = await rollAll(env);
  const { typeID, price, regionID } = pick(env);
  const before = bestCalls(env);
  deliver(env, [terminal({ regionID, typeID, price })]);
  await env.scheduler.tick(t + 5_000);
  assert.equal(bestCalls(env), before);
});

test("the market daemon client hands terminal order event reads to the observer", async () => {
  const { MarketDaemonClient, setOrderWriteObserver } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
  const client = new MarketDaemonClient({});
  client.ensureConnected = async () => {};
  client._ensureCompatible = async () => true;
  client._sendRequest = async () => [];
  const seen = [];
  setOrderWriteObserver((method) => { seen.push(method); });
  try {
    await client.call("GetOrderEvents", { after_event_id: "0", limit: 100 });
    await client.call("GetOrders", {});
    assert.deepEqual(seen, ["GetOrderEvents"]);
  } finally {
    setOrderWriteObserver(null);
  }
});

test("a re-read in flight when the order expires is read again", async () => {
  const env = build();
  const t = await rollAll(env);
  const { stationID, typeID, price, regionID } = pick(env);
  env.daemon.best.set(`${regionID}:${typeID}`, { bid: price });
  placeBid(env, { regionID, typeID, price });
  // The expiry lands while the tick's best-order read is in flight; that read still saw the bid.
  const call = env.daemon.call;
  let injected = false;
  env.daemon.call = async (method, params) => {
    const answer = await call.call(env.daemon, method, params);
    if (method === "GetBestMarketOrders" && !injected) {
      injected = true;
      env.daemon.best.delete(`${regionID}:${typeID}`);
      deliver(env, [terminal({ regionID, typeID, price })]);
    }
    return answer;
  };
  const before = bestCalls(env);
  await env.scheduler.tick(t + 5_000);
  assert.equal(bestCalls(env), before + 2, "the in-flight read saw the old bid, so the expiry kept the item queued for a second read");
  assert.equal(rowOf(env, stationID, typeID).price, price, "the expiry queued a fresh read");
});
