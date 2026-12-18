"use strict";
// #594 (b29): run8's empire low-sec pick-up was never seen and nothing said why: reserve() and station trading
// dropped it at silent exits. Now every reserve() null answer names a reason (notes.miss), station trading counts it
// (stationTradingBuyingSkips), a shortfall an open bid covers is counted, and the TEST ONLY proof target gets one
// '[PickupProof] ... not bought: reason=' line per reason. RED on the code before: no notes.miss, no counters, no line.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { createStationCollection } = require("../src/space/npc/ambientTraffic/livingStationCollection");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const proof = require("../src/_secondary/factionMarkets/pickupProof");
const logger = require("../src/utils/logger");
const { createLocalPricer } = require("../src/_secondary/factionMarkets/localPricing");

const owner = EMPLOYERS.find(row => row.specialty === "industry");
const HOME = 60000001, FOREIGN = 60000002;

// ---- reserve(): a reason on every null answer -------------------------------------------------------------------
function collection({ authorize = true, jobs = {}, capacityM3 = 20, supports = true, security = 1, flight = {} } = {}) {
  const state = { jobs, stationTrades: {} };
  const living = { actors: { carrier: { role: "hauler" } }, flights: { hauler: { flightID: "hauler", family: "hauler",
    actorIDs: ["carrier"], phase: "docked", stationID: HOME, currentSystemID: 1, homeCorporationID: owner.corporationID, ...flight } } };
  const world = { getStationByID: id => [HOME, FOREIGN].includes(id) ? { stationID: id, solarSystemID: id === HOME ? 1 : 2,
    corporationID: id === HOME ? owner.corporationID : 1000045 } : null, getSolarSystemByID: () => ({ security }) };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID] }), routeSupportsProfile: () => supports };
  const service = createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: () => authorize } }, getDockedStationID: f => f.stationID,
    getFlightLogisticsProfile: () => ({ capacityM3, maximumCargoValueISK: 100 }), assignRoute: () => true,
    markFlight: () => {}, checkpoint: () => {}, completeJob: () => {}, exchange: () => null, routeFlyable: () => true,
    log: () => {} });
  const input = { corporationID: owner.corporationID, stationID: FOREIGN, destinationStationID: HOME, quantity: 10,
    typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer" };
  return { reserve: (notes, over = {}) => service.reserve({ ...input, ...over }, living, 1, notes) };
}
const missOf = (f, over) => { const notes = {}; assert.equal(f.reserve(notes, over), null); return notes; };

test("reserve(): every silent null answer now names its reason in notes.miss", () => {
  assert.equal(missOf(collection({ authorize: false })).miss, "COLLECTION_NOT_AUTHORIZED");
  const open = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`j${i}`, { status: "in_transit", stationCollection: true }]));
  assert.equal(missOf(collection({ jobs: open })).miss, "COLLECTION_CAP");
  assert.equal(missOf(collection({ flight: { family: "convoy" } })).miss, "NO_HAULER");
  assert.equal(missOf(collection({ flight: { stationID: FOREIGN } })).miss, "NO_HAULER", "hauler docked elsewhere");
  assert.equal(missOf(collection({ capacityM3: 1 })).miss, "HAULER_CARGO");
  assert.equal(missOf(collection({ supports: false })).miss, "ROUTE_PROFILE");
  // a low-sec route with escorted routes off: no escorted route applies -> ROUTE_NOT_PUBLIC (was a silent continue)
  assert.equal(missOf(collection({ security: 0.3 })).miss, "ROUTE_NOT_PUBLIC");
});

test("reserve(): a reserved pick-up and the old blockers keep their meaning (no miss on top)", () => {
  const notes = {};
  assert.ok(collection().reserve(notes));
  assert.equal(notes.miss, undefined);
});

// ---- station trading: counters + the proof target's reason line -------------------------------------------------
function trading({ openBids = [], reserve, escorts = false } = {}) {
  const station = { ...owner, stationID: HOME, systemID: 30000142, regionID: 10000002, security: 0.9 };
  const good = { typeID: 34, name: "Fixture good", priceAnchor: 100, volume: 0.01, category: "low_mineral" };
  const state = { jobs: {}, stationTrades: {} };
  const catalog = { CATEGORY: { ORE: "ore", LOW_MINERAL: "low_mineral" }, STATIONS: [station], GOODS: [good],
    PROCUREMENT_INPUT_GOODS: [good], getGood: () => good, getTargetQuantity: () => 1000, getProductionMultiplier: () => 1,
    getFactionIndustryStation: row => row, isMineralGood: () => true };
  const pricer = createLocalPricer({ catalog, classify: s => s >= 0.45 ? "highsec" : s > 0 ? "lowsec" : "nullsec" });
  const exchange = { recover: async () => {}, list: () => Object.values(state.stationTrades),
    buy: async () => { throw Error("no buy expected"); }, sell: async () => { throw Error("no sale expected"); } };
  const port = { runtimeState: state, catalog, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: { listBalances: () => [], available: () => 0 }, factionAccess: {
      active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true } }),
    getStockRow: () => ({ quantity: 0 }), computePrice: (item, dest, qty) => Math.round(pricer.price(item, dest, qty) * 100) / 100,
    createFactionSupply: () => ({ stations: subset => subset || [station] }), listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => ({ cashISK: 1e9 }), listOpenOrders: () => openBids },
    stationCollection: { reserve },
    marketEscortedRoutesEnabled: () => escorts,
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false,
    accountFor: () => ({ cashISK: 1e9 }), commitFactionSource: () => {}, reportFailure: (_s, _i, error) => { throw error; } };
  async function run(offers) {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async () => ({ sells: offers });
    try { await stage.run({ port, pass: new Map([["planningShard", { regionID: 10000002, stations: [station] }], ["stockMap", new Map()]]),
      livingState: { actors: {}, flights: {} }, nowMs: 1 }); }
    finally { marketDaemonClient.call = original; }
  }
  return { state, run, skips: () => state.stationTradingBuyingSkips?.[owner.factionID] || {} };
}
const remoteOffer = { order_id: "o1", station_id: FOREIGN, source: "player", price: 1, vol_remaining: 50 };

test("station trading counts reserve's misses and a shortfall an open bid already covers", async () => {
  const f = trading({ reserve: (_input, _living, _now, notes) => { notes.miss = "NO_HAULER"; return null; } });
  await f.run([remoteOffer]);
  assert.equal(f.skips().noDockedHauler, 1);
  const covered = trading({ openBids: [{ stationID: HOME, typeID: 34, remainingQuantity: 1e9 }],
    reserve: () => { throw Error("not reached"); } });
  await covered.run([remoteOffer]);
  assert.equal(covered.skips().needCoveredByBid, 1);
});

test("TEST ONLY proof target: one '[PickupProof] ... not bought: reason=' line per reason, other sellers ignored", async t => {
  process.env.EVEJS_TEST_ESCORTED_PICKUP = "auto";
  proof._resetForTest();
  const lines = [];
  t.mock.method(logger, "info", line => lines.push(String(line)));
  t.mock.method(logger, "warn", () => {});
  t.after(() => { delete process.env.EVEJS_TEST_ESCORTED_PICKUP; proof._resetForTest(); });
  const f = trading({ escorts: true, reserve: (_input, _living, _now, notes) => { notes.miss = "COLLECTION_CAP"; return null; } });
  f.state.factionMarkets = { pickupProof: { needs: {}, attempts: {}, seeded: { empire: { key: `${owner.factionID}:${HOME}:34`,
    sellerStationID: FOREIGN } } } };
  await f.run([remoteOffer]); await f.run([remoteOffer]);
  const proofLines = lines.filter(line => line.includes("[PickupProof]"));
  assert.equal(proofLines.length, 1, proofLines.join("\n"));
  assert.match(proofLines[0], /seeded kind=empire not bought: reason=COLLECTION_CAP .*seller_station=60000002/);
  assert.equal(f.state.factionMarkets.pickupProof.seeded.empire.misses.COLLECTION_CAP, 2, "counted after the first line");
  assert.equal(proof.noteMiss(f.state, { factionID: owner.factionID, stationID: HOME, typeID: 34 }, false, "BUY_LIMIT",
    { sellerStationID: 60009999 }), false, "another seller's reason is not the proof's");
});
