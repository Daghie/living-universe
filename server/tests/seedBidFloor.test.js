"use strict";
// b24 (VERDICT-b24-A1-pirate-buy-orders, seed-price window, ruling a'): an economy seed-stock write never prices a
// seed line under a standing FACTION procurement bid in the same region x 1.02 (in-memory index, no market read).
require("./helpers/testEnv")({ livingEconomy: true });
require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const baseConfig = require("../src/config");
const bidIndex = require("../src/_secondary/factionMarkets/factionBidIndex");

const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };
const A = 70000001, B = 70000002, OTHER_REGION = 70000003;
const station = (stationID, regionID = 10000002) => Object.freeze({ stationID, systemID: stationID, regionID, security: 0.9,
  name: `S${stationID}`, hubTier: "local", production: {}, demand: { low_mineral: 1 } });
const STATIONS = [station(A), station(B), station(OTHER_REGION, 10000043)];
function catalog() {
  return { CATEGORY: { LOW_MINERAL: "low_mineral" }, STATIONS: Object.freeze(STATIONS), GOODS: Object.freeze([TRIT]),
    TRADE_GOODS: Object.freeze([TRIT]), REGIONAL_HUBS: Object.freeze([]), getProducerCeiling: () => 0,
    isMineralGood: good => good.category === "low_mineral", getProductionMultiplier: () => 0, getInitialQuantity: () => 0,
    getTargetQuantity: (s, good) => Math.round(good.targetQuantity * (s.demand[good.category] || 0)),
    getStation: id => STATIONS.find(row => row.stationID === Number(id)) || null };
}
function runtimeWith() {
  stateStore.removeState();
  const sent = [];
  const client = { call: async (method, request) => {
    if (method === "AdjustSeedStock") { sent.push(request); return { station_id: request.station_id, type_id: request.type_id,
      quantity: request.new_quantity ?? request.delta_quantity, price: request.new_price, applied: true }; }
    return [];
  } };
  const runtime = runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: "off" },
    catalog: catalog(), marketDaemonClient: client });
  runtime.getEventJournal();
  const state = runtime._testing.getRuntimeState();
  state.procurement ||= { corporations: {}, orders: {} };
  state.procurement.orders ||= {};
  return { runtime, state, sent };
}
const bid = (orderID, stationID, price, extra = {}) => ({ orderID, stationID, typeID: 34, price, remainingQuantity: 100,
  state: "open", source: "living_economy", ...extra });
// A big delivery at station A: stock ratio >= 1 -> the plain price is 0.8 x anchor = 3.20.
const deliver = (f, stationID = A) => f.runtime._testing.adjustStock({ adjustmentID: "d" + f.sent.length, station: STATIONS.find(s => s.stationID === stationID),
  good: TRIT, deltaQuantity: 50000, reason: "test delivery", stockMap: new Map() });

test("no faction bid: the delivery price is unchanged (0.8 x anchor)", async () => {
  const f = runtimeWith();
  await deliver(f);
  assert.equal(f.sent[0].new_price, 3.2);
});

test("a delivery under a standing empire bid in the same region is floored at bid x 1.02 (5.00 -> 5.10)", async () => {
  const f = runtimeWith();
  f.state.procurement.orders["11"] = bid("11", B, 5);
  await deliver(f);
  assert.equal(f.sent[0].new_price, 5.1);
});

test("the highest live bid counts; a bid in another region, a filled one or one with no units left does not", async () => {
  const f = runtimeWith();
  Object.assign(f.state.procurement.orders, { 1: bid("1", B, 4.5), 2: bid("2", OTHER_REGION, 9), 3: bid("3", B, 8, { state: "filled" }),
    4: bid("4", B, 7, { remainingQuantity: 0 }), 5: bid("5", A, 4.9, { state: "cancelling" }) });
  await deliver(f);
  assert.equal(f.sent[0].new_price, 5); // 4.9 x 1.02 = 4.998 -> 5.00 (a cancelling bid is still on the market)
});

test("bid cancelled or filled -> the floor is gone at the next write (no hook needed)", async () => {
  const f = runtimeWith();
  const order = f.state.procurement.orders["11"] = bid("11", B, 5);
  await deliver(f);
  assert.equal(f.sent[0].new_price, 5.1);
  order.state = "cancelled";
  await deliver(f);
  assert.equal(f.sent[1].new_price, 3.2);
});

test("a bid placed after the index was built is seen at once through the journal's noteSaved", async () => {
  const f = runtimeWith();
  await deliver(f); // builds the index (no bid)
  const order = bid("21", B, 6);
  f.state.procurement.orders["21"] = order;
  bidIndex.noteSaved(f.state.procurement, [order]);
  await deliver(f);
  assert.equal(f.sent[1].new_price, 6.12);
});

test("restart (a new procurement object loaded from disk) rebuilds the index from the saved bids", async () => {
  const f = runtimeWith();
  f.state.procurement.orders["11"] = bid("11", B, 5);
  await deliver(f);
  f.state.procurement = structuredClone(f.state.procurement); // what a reload gives
  f.state.procurement.orders["12"] = bid("12", B, 6); // also unseen by any noteSaved
  await deliver(f);
  assert.equal(f.sent[1].new_price, 6.12);
});

test("the journal feeds the index on every save", async () => {
  const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
  const procurement = { corporations: { 1: { cashISK: 1000, escrowISK: 0 } }, orders: {} };
  const index = bidIndex.createFactionBidIndex({ getProcurement: () => procurement, regionOf: () => 10000002 });
  assert.equal(index.bestBid(10000002, 34), 0); // index built, empty
  const journal = createProcurementJournal({ state: { procurement, metrics: { procurementOrdersPlaced: 0 } }, checkpoint: () => {},
    accountFor: (p, id) => p.corporations[id],
    call: async (method, args) => method === "PlaceOrder" ? { order_id: "7" } : { state: "open", row: { vol_remaining: args?.quantity ?? 20, price: 6 } } });
  await journal.place({ owner_id: 1, station_id: B, type_id: 34, bid: true, price: 6, quantity: 20 },
    { corporationID: 1, stationID: B, typeID: 34, price: 6, remainingQuantity: 20, escrowISK: 120 });
  assert.equal(index.bestBid(10000002, 34), 6);
  assert.equal(index.seedFloor(10000002, 34), 6.12);
});
