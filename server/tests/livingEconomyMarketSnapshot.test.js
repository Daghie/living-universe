"use strict";

// LU Monitor's Market view: the runtime accessor behind GET /market. Built only
// when asked, from what the runtime already holds; a source it cannot read is
// reported unavailable, and `stationID` narrows the catalog to one station.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const NOW = 1_800_000_000_000;
const STATIONS = [
  { stationID: 60000001, name: "Alpha Hub", factionID: 500001, regionID: 1, regionName: "One", hubTier: "regional" },
  { stationID: 60000002, name: "Beta Post", factionID: 500002, regionID: 1, regionName: "One", hubTier: "local" },
];
const GOODS = [{ typeID: 34, name: "Tritanium", priceAnchor: 5 }];

function runtime() {
  const realCatalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const catalog = Object.create(realCatalog, {
    STATIONS: { value: STATIONS }, TRADE_GOODS: { value: GOODS }, getTargetQuantity: { value: () => 100 },
  });
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .createLivingEconomyRuntime({ catalog });
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  state.procurement = { orders: { o1: { orderID: "o1", state: "open", factionID: 500001, stationID: 60000001,
    typeID: 34, price: 4, remainingQuantity: 70 } }, factions: {} };
  state.stationTrades = {};
  economy._testing.setRuntimeStateForTest(state, NOW);
  return economy;
}

test("market snapshot is built on request, says the public stock cache is not loaded, and counts faction bids", () => {
  const economy = runtime();
  const answer = economy.getMarketSnapshot({ nowMs: NOW, limits: { maxRowsPerStation: 10 } });
  assert.equal(answer.running, true);
  assert.equal(answer.sources.publicStock.state, "unavailable", "never stands in an empty stock map for a loading cache");
  assert.equal(answer.snapshot.schemaVersion, 3);
  assert.deepEqual(answer.snapshot.buyingGuards.factions.find(row => row.factionID === 500001), {
    factionID: 500001, purchases: { count: 0, valueISK: 0 },
    busiestSourceStation: null, busiestSourceShare: null,
    skipped: { shopReserve: 0, seedReserve: 0, buyLimit: 0, busyStationCap: 0 },
  });
  assert.equal(answer.snapshot.summary.stationsConsidered, 2);
  assert.equal(answer.snapshot.summary.stationsWithFactionBuyOrder, 1);
  const alpha = answer.snapshot.stations.find(row => row.stationID === 60000001);
  assert.deepEqual(alpha.rows[0].bids, { count: 1, highestPrice: 4, volumeLeft: 70 });
});

test("b22 C3: the runtime hands the shared daily broker budget to the snapshot", () => {
  const economy = runtime();
  const fresh = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  fresh.procurement = { orders: {}, factions: {} }; fresh.stationTrades = {};
  fresh.stationTradingLegacyBrokerDays = { 500001: { day: 20000, budgetISK: 25e6, spentISK: 1e6 } };
  economy._testing.setRuntimeStateForTest(fresh, NOW);
  assert.deepEqual(economy.getMarketSnapshot({ nowMs: NOW }).snapshot.brokerBudgets,
    [{ factionID: 500001, dayKey: 20000, budgetISK: 25e6, spentISK: 1e6 }]);
});

test("b22 C3 3b: the runtime snapshot carries the datacore sale pile list (empty without source rows)", () => {
  const economy = runtime();
  const fresh = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  fresh.procurement = { orders: {}, factions: {} }; fresh.stationTrades = {};
  economy._testing.setRuntimeStateForTest(fresh, NOW);
  assert.ok(Array.isArray(economy.getMarketSnapshot({ nowMs: NOW }).snapshot.datacoreSalePiles));
});

test("stationID narrows the build to that one station, and an unknown station says so", () => {
  const economy = runtime();
  const one = economy.getMarketSnapshot({ nowMs: NOW, stationID: 60000002 });
  assert.deepEqual(one.snapshot.stations.map(row => row.stationID), [60000002]);
  assert.equal(one.snapshot.summary.stationsConsidered, 1);
  const missing = economy.getMarketSnapshot({ nowMs: NOW, stationID: 1 });
  assert.equal(missing.snapshot, null);
  assert.match(missing.reason, /not an economy station/);
});

// #355: the same answer says which trading flags are on, so a quiet market view is not a mystery.
test("#355 D: the market answer carries the resolved trading flags and the broker-fee cap", () => {
  const catalog = Object.create(require("../src/space/npc/ambientTraffic/livingEconomyCatalog"), {
    STATIONS: { value: STATIONS }, TRADE_GOODS: { value: GOODS }, getTargetQuantity: { value: () => 100 } });
  const base = require("../src/config");
  const make = values => require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .createLivingEconomyRuntime({ catalog, config: { ...base, livingEconomyEnabled: true,
      // b35: NPC restock ships ON; this row pins it off so it reads only the switches it names.
      livingEconomyNpcRestockEnabled: false, ...values } });
  const flagsOf = economy => {
    const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
    state.procurement = { orders: {}, factions: {} }; state.stationTrades = {};
    economy._testing.setRuntimeStateForTest(state, NOW);
    return economy.getMarketSnapshot({ nowMs: NOW }).flags;
  };
  assert.deepEqual(flagsOf(make({ livingEconomyStationTradingEnabled: false, livingEconomyFactionSurplusSalesEnabled: true,
    livingEconomyFactionTreasuryEnabled: true, livingEconomyFactionOrderExpiryEnabled: false })),
  { stationTrading: false, surplusSales: false, legacySurplusSales: false, orderExpiry: false, treasury: false, surplusBrokerFeeCapPercent: 1, npcRestock: false,
    // b25 L1: the two new market switches join the resolved flags (added keys; existing values unchanged).
    marketImports: false, deadStockMarkdown: false,
    // b26 Card 1: the escorted-routes switch joins the same way.
    marketEscortedRoutes: false, marketPirateHaulers: false, crossFactionTrade: false },
  "surplus sales and treasury need station trading, so they resolve to off");
  assert.deepEqual(flagsOf(make({ livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: true,
    livingEconomyFactionTreasuryEnabled: false, livingEconomyFactionOrderExpiryEnabled: true,
    livingEconomyFactionSurplusBrokerFeeCapPercent: 0.25,
    // b30: escorted routes ship ON; this row pins them off so it reads only the switches it names.
    livingEconomyMarketEscortedRoutesEnabled: false })),
  { stationTrading: true, surplusSales: true, legacySurplusSales: false, orderExpiry: true, treasury: false, surplusBrokerFeeCapPercent: 0.25, npcRestock: false,
    // b27: market imports ship ON by default, so with station trading on they resolve to on.
    marketImports: true, deadStockMarkdown: false, marketEscortedRoutes: false, marketPirateHaulers: false, crossFactionTrade: false });
  // b21.x: the old sell branch has its own switch (default off); the Installer reads it back here.
  assert.equal(flagsOf(make({ livingEconomyStationTradingEnabled: true, livingEconomyFactionLegacySurplusSalesEnabled: true })).legacySurplusSales, true);
  assert.equal(flagsOf(make({ livingEconomyStationTradingEnabled: false, livingEconomyFactionLegacySurplusSalesEnabled: true })).legacySurplusSales, false,
    "it needs station trading");
  assert.equal(flagsOf(make({ livingEconomyFactionSurplusBrokerFeeCapPercent: 0 })).surplusBrokerFeeCapPercent, 1,
    "a value outside 0-100 falls back to the default rather than switching the cap off");
});
