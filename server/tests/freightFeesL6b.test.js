"use strict";

// b27 L6b: paid haulers. A delivered market pick-up/import trip pays a freight fee that leaves the game (ledger sink
// "freight"). Design: internal-docs/reviewers/market/DESIGN-b27-L6b-paid-haulers-20261117.md (section 7 = must-fix).
// Proof rows: L6-3' once + balanced ledger + sink rises by the fee; L6-3'' refunded / rejected / lost = no fee;
// L6-3''' daily cap; L6-4 restart mid-trip = one fee. Real createStationExchange + createFactionResources.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const freight = require("../src/_secondary/factionMarkets/freight");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");

const empire = employers.EMPLOYERS.find(row => !row.pirate);
const HOME = 60003760, SELLER = 60004588, TYPE = 34;
const DAY = 86_400_000;
let clock = 10 * DAY;

// Cash large enough that the 0.25% daily cap (25M) never interferes unless a test says so.
function world({ cashISK = 10_000_000_000, fee = freight.createFreightFee(), stateIn = null, purchase } = {}) {
  const state = stateIn || { stationTrades: {}, jobs: {}, funds: { factionID: empire.factionID, cashISK, escrowISK: 0, spentISK: 0 } };
  const stock = stateIn?.stock || new Map();
  state.stock = stock;
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush() {} });
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market: async () => { throw Error("no ask"); },
    purchase: purchase || (async row => ({ quantity: row.quantity, price: row.price })), bidSale: async () => { throw Error("no bid"); },
    accountFor: () => state.funds, canUseStation: () => true, saleCosts: () => ({ broker: 0, tax: 0 }), now: () => clock,
    ...(fee ? { freightFee: fee } : {}) });
  return { state, pool, exchange };
}

// A 10-jump pick-up of `quantity` units of 0.01 m3 Tritanium at `price` (the hauler's return leg carries them).
let nextJob = 1;
async function pickUp(w, { quantity = 1_000_000, price = 10, jumps = 10 } = {}) {
  const jobID = `station-collection:t${nextJob++}`;
  const systems = Array.from({ length: jumps + 1 }, (_, i) => 30000000 + i);
  w.state.jobs[jobID] = { jobID, status: "reserving", corporationID: empire.corporationID, sourceStationID: HOME,
    destinationStationID: SELLER, quantity, cargoVolume: quantity * 0.01,
    routeSpec: { systemIDs: [...systems].reverse() }, returnRouteSpec: { systemIDs: systems } };
  const row = await w.exchange.buy({ corporationID: empire.corporationID, stationID: SELLER, destinationStationID: HOME,
    typeID: TYPE, quantity, price, orderID: `o-${jobID}`, collection: { jobID, ready: true } });
  return { row, jobID };
}
function arrive(w, { row, jobID }) {
  w.state.jobs[jobID].status = "delivery_pending";
  row.collection.returning = true;
  return w.exchange.collect(row.tradeID, true);
}

test("L6-3': a delivered pick-up pays base + jumps x m3 x rate ONCE; the freight sink rises by it; ledger balanced", async () => {
  const w = world();
  const trip = await pickUp(w);
  assert.equal(trip.row.status, "awaiting_collection");
  const cashBefore = w.state.funds.cashISK;
  arrive(w, trip);
  // 10 jumps x 10,000 m3 x 5 + 50,000 = 550,000 ISK (value 10M -> 5% ceiling 500,000 applies).
  assert.equal(freight.feeCents({ jumps: 10, m3: 10_000 }), 55_000_000);
  assert.equal(trip.row.freightFeeFullCents, 55_000_000);
  assert.equal(trip.row.freightFeeCents, 50_000_000, "capped at 5% of the 10M delivered value");
  assert.equal(trip.row.freightJumps, 10);
  assert.equal(trip.row.freightM3, 10_000);
  assert.equal(w.state.funds.cashISK, cashBefore - 500_000);
  assert.equal(w.state.funds.ledger.sinks.freight, 50_000_000);
  assert.equal(treasury.balance(w.state.funds).balanced, true);
  assert.equal(w.pool.available(empire.factionID, TYPE, HOME), 1_000_000, "the goods arrived once");
  // A replay (the collection loop again, or an exchange rebuilt from the saved state) charges nothing more.
  w.exchange.collect(trip.row.tradeID, true);
  const again = world({ stateIn: structuredClone({ ...w.state, stock: undefined }) });
  again.state.stock = w.state.stock;
  again.exchange.collect(trip.row.tradeID, true);
  assert.equal(again.state.funds.ledger.sinks.freight, 50_000_000);
  assert.equal(again.state.funds.cashISK, cashBefore - 500_000);
});

test("a big trip below the 5% ceiling pays the full fee", async () => {
  const w = world();
  const trip = await pickUp(w, { quantity: 1_000_000, price: 100 }); // 100M value, fee 550k < 5M
  arrive(w, trip);
  assert.equal(trip.row.freightFeeCents, 55_000_000);
});

test("L6-3'': a refunded trip, an empty rejected return and a lost hauler pay no fee", async () => {
  // Refunded before the market fill.
  const refunded = world();
  const jobID = "station-collection:refund";
  refunded.state.jobs[jobID] = { jobID, status: "reserving", corporationID: empire.corporationID, sourceStationID: HOME,
    destinationStationID: SELLER, quantity: 100, cargoVolume: 1, returnRouteSpec: { systemIDs: [1, 2, 3] } };
  const pending = await refunded.exchange.buy({ corporationID: empire.corporationID, stationID: SELLER,
    destinationStationID: HOME, typeID: TYPE, quantity: 100, price: 10, orderID: "o-r", collection: { jobID, ready: false } });
  assert.equal(pending.status, "purchasing");
  refunded.state.jobs[jobID].status = "lost";
  refunded.exchange.cancelCollectionPurchase(pending.tradeID);
  assert.equal(pending.status, "rejected");
  assert.equal(refunded.state.funds.ledger?.sinks?.freight || 0, 0);
  // Rejected at the market (empty return): never reaches collect.
  const rejected = world({ purchase: async () => { throw Error("TRADING_QUOTE_CHANGED"); } });
  await assert.rejects(pickUp(rejected), /TRADING_QUOTE_CHANGED/);
  assert.equal(rejected.state.funds.ledger?.sinks?.freight || 0, 0);
  assert.equal(rejected.state.funds.cashISK, 10_000_000_000);
  // Lost hauler after the purchase: the loss only.
  const lost = world();
  const trip = await pickUp(lost);
  lost.state.jobs[trip.jobID].status = "lost";
  lost.exchange.collect(trip.row.tradeID, false);
  assert.equal(trip.row.status, "lost");
  assert.equal(trip.row.freightFeeCents, undefined);
  assert.equal(lost.state.funds.ledger.sinks.freight || 0, 0);
  assert.equal(treasury.balance(lost.state.funds).balanced, true);
});

test("L6-3''': the daily cap (0.25% of spendable at the day's first fee) holds; over it a trip pays 0; a new day resets", async () => {
  clock = 20 * DAY + 1000;
  const w = world({ cashISK: 500_000_000 }); // after the first 100M buy: cap 0.25% x 400M = 1,000,000; a trip pays 550,000
  const one = await pickUp(w, { price: 100 }); arrive(w, one);
  const two = await pickUp(w, { price: 100 }); arrive(w, two);
  const three = await pickUp(w, { price: 100 }); arrive(w, three);
  const cap = w.state.funds.freightDay.capCents;
  assert.equal(one.row.freightFeeCents, 55_000_000);
  assert.equal(two.row.freightFeeCents, cap - 55_000_000, "the remainder of the cap");
  assert.equal(three.row.freightFeeCents, 0, "over the cap: the trip runs and pays nothing");
  assert.equal(three.row.freightFeeFullCents, 55_000_000, "the waived fee stays visible");
  assert.equal(w.state.funds.ledger.sinks.freight, cap);
  assert.equal(treasury.balance(w.state.funds).balanced, true);
  clock += DAY;
  const four = await pickUp(w, { price: 100 }); arrive(w, four);
  // New day: a new cap from today's spendable (about 99M left -> 247,500), so the trip pays up to it again.
  assert.equal(w.state.funds.freightDay.day, Math.floor(clock / DAY));
  assert.ok(four.row.freightFeeCents > 0, "new day, new cap");
  assert.equal(four.row.freightFeeCents, Math.min(55_000_000, w.state.funds.freightDay.capCents));
});

test("review must-fix: never below 0 cash - a fee is limited to the cash there is now", async () => {
  clock = 30 * DAY;
  const w = world();
  arrive(w, await pickUp(w, { price: 100 }));   // the day's first fee fixes the cap (25M)
  const trip = await pickUp(w, { price: 100 });
  w.state.funds.cashISK = 1_234.56;             // cash fell since (other spending)
  const sinkBefore = w.state.funds.ledger.sinks.freight;
  arrive(w, trip);
  assert.equal(trip.row.freightFeeCents, 123_456);
  assert.equal(w.state.funds.cashISK, 0);
  assert.equal(w.state.funds.ledger.sinks.freight, sinkBefore + 123_456);
});

test("L6-4: restart mid-trip (state from disk between purchase and arrival): one arrival, one fee", async () => {
  clock = 40 * DAY;
  const w = world();
  const trip = await pickUp(w);
  const saved = structuredClone({ ...w.state, stock: undefined });
  const restarted = world({ stateIn: saved });
  restarted.state.stock = w.state.stock;
  const row = restarted.state.stationTrades[trip.row.tradeID];
  arrive(restarted, { row, jobID: trip.jobID });
  restarted.exchange.collect(row.tradeID, true);
  assert.equal(row.freightFeeCents, 50_000_000);
  assert.equal(restarted.state.funds.ledger.sinks.freight, 50_000_000);
  assert.equal(treasury.balance(restarted.state.funds).balanced, true);
});

test("switch OFF = today: no hook, no fee field, cash as before; an old ledger without a freight key counts from 0", async () => {
  const off = world({ fee: null });
  const trip = await pickUp(off);
  arrive(off, trip);
  assert.equal(trip.row.status, "settled");
  assert.equal(trip.row.freightFeeCents, undefined);
  assert.equal(off.state.funds.cashISK, 10_000_000_000 - 10_000_000);
  assert.equal("freight" in off.state.funds.ledger.sinks ? off.state.funds.ledger.sinks.freight : 0, 0);
  // A ledger opened before b27 has no freight key.
  const w = world();
  const first = await pickUp(w);
  delete w.state.funds.ledger.sinks.freight;
  arrive(w, first);
  assert.equal(w.state.funds.ledger.sinks.freight, 50_000_000);
  assert.equal(treasury.balance(w.state.funds).balanced, true);
});

test("Monitor summary: per faction trips, fee, waived and the latest trips", () => {
  const rows = [
    { kind: "buy", corporationID: empire.corporationID, tradeID: "a", typeID: 34, quantity: 5, freightJumps: 3,
      freightM3: 0.05, freightFeeCents: 5_000_000, freightFeeFullCents: 5_000_000, collectedAtMs: 2 },
    { kind: "buy", corporationID: empire.corporationID, tradeID: "b", typeID: 34, quantity: 5, freightJumps: 3,
      freightM3: 0.05, freightFeeCents: 0, freightFeeFullCents: 5_000_000, collectedAtMs: 3 },
    { kind: "buy", corporationID: empire.corporationID, tradeID: "c", typeID: 34, quantity: 5 },
  ];
  const [row] = freight.summarize(rows, employers.getEmployer);
  assert.equal(row.factionID, empire.factionID);
  assert.equal(row.trips, 2);
  assert.equal(row.feeISK, 50_000);
  assert.equal(row.waivedISK, 50_000);
  assert.deepEqual(row.recent.map(entry => entry.tradeID), ["b", "a"]);
});

test("Monitor: the market snapshot lists freight per faction with today's cap use", async () => {
  const { buildMarketSnapshot } = require("../src/_secondary/factionMarkets/snapshot");
  clock = 50 * DAY;
  const w = world();
  arrive(w, await pickUp(w));
  const snapshot = buildMarketSnapshot({ nowMs: clock, stationTrades: w.state.stationTrades,
    factionAccounts: [w.state.funds], employerOf: employers.getEmployer });
  const [row] = snapshot.freight;
  assert.equal(row.factionID, empire.factionID);
  assert.equal(row.trips, 1);
  assert.equal(row.feeISK, 500_000);
  assert.equal(row.today.usedISK, 500_000);
  assert.equal(row.recent[0].jumps, 10);
  assert.deepEqual(buildMarketSnapshot({ nowMs: clock }).freight, [], "no fee rows: an empty list");
});

test("ruling 17 Nov: a pirate haul pays no freight fee (no sink, no row fields), an empire haul still does", async () => {
  clock = 60 * DAY;
  const pirate = employers.EMPLOYERS.find(row => row.pirate);
  const isPirate = corporationID => employers.getEmployer(corporationID)?.pirate === true;
  const w = world({ fee: freight.createFreightFee({ isPirate }) });
  w.state.funds.factionID = pirate.factionID;
  const jobID = "station-collection:pirate";
  w.state.jobs[jobID] = { jobID, status: "reserving", corporationID: pirate.corporationID, sourceStationID: HOME,
    destinationStationID: SELLER, quantity: 1000, cargoVolume: 10, returnRouteSpec: { systemIDs: [1, 2, 3, 4] } };
  const row = await w.exchange.buy({ corporationID: pirate.corporationID, stationID: SELLER, destinationStationID: HOME,
    typeID: TYPE, quantity: 1000, price: 10, orderID: "o-p", collection: { jobID, ready: true } });
  const cash = w.state.funds.cashISK;
  arrive(w, { row, jobID });
  assert.equal(row.status, "settled");
  assert.equal(row.freightFeeCents, undefined);
  assert.equal(row.freightFeeFullCents, undefined);
  assert.equal(w.state.funds.cashISK, cash);
  assert.equal(w.state.funds.ledger.sinks.freight || 0, 0);
  // The same hook still charges an empire trip.
  const e = world({ fee: freight.createFreightFee({ isPirate }) });
  const trip = await pickUp(e);
  arrive(e, trip);
  assert.ok(trip.row.freightFeeCents > 0);
});
