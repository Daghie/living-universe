"use strict";
require("./helpers/testEnv")();

// Phantom bids: while they are on, the faction surplus-sales review is told never to list below the local
// price floor (0.8 x anchor); the phantom bid ceilings assume that floor (Market MUST, P2's wiring request).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const src = path.join(__dirname, "../src");

const factionMarkets = require(path.join(src, "_secondary/factionMarkets"));
const originalCreate = factionMarkets.createFactionMarkets;
const seen = [];
factionMarkets.createFactionMarkets = (args) => { seen.push(args); return originalCreate(args); };
// Load the stage AFTER the spy is in place (it destructures the factory at load time).
const stage = require(path.join(src, "space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading"));
const config = require(path.join(src, "config"));
const employers = require(path.join(src, "space/npc/ambientTraffic/factionProductionOwners"));
const { marketDaemonClient } = require(path.join(src, "services/market/marketDaemonClient"));

async function runReview() {
  const owner = employers.EMPLOYERS.find((row) => !row.pirate && row.specialty === "industry");
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  const goods = [{ typeID: 34, name: "Fixture material", category: "low_mineral", priceAnchor: 10, volume: 0.01, targetQuantity: 10 }];
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const pool = { listBalances: () => [], available: () => 0 };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: { jobs: {} }, stationTradingEnabled: () => true, getStationExchange: () => ({ recover: async () => {}, list: () => [] }),
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: (good) => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: goods, PROCUREMENT_INPUT_GOODS: goods,
      getGood: (id) => goods.find((row) => row.typeID === id), isMineralGood: () => true,
      getFactionIndustryStation: (row) => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: (_stage, _id, error) => { throw error; }, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => true, accountFor: () => funds,
    createFactionSupply: () => require(path.join(src, "space/npc/ambientTraffic/livingFactionEconomy")).createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource, mineralPolicy: port.mineralPolicy }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async () => ({ buys: [], sells: [] });
  try {
    await stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]), livingState: { actors: {} }, nowMs: 1 });
  } finally {
    marketDaemonClient.call = original;
  }
}

test("the surplus review gets an ask floor of 0.8 while phantom bids are on, and 0 (unchanged) while they are off", async () => {
  const before = config.phantomBidsEnabled;
  try {
    config.phantomBidsEnabled = false;
    seen.length = 0;
    await runReview();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].surplusAskFloorFactor, 0, "off: the valuation is untouched");
    config.phantomBidsEnabled = true;
    seen.length = 0;
    await runReview();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].surplusAskFloorFactor, 0.8, "on: no surplus ask below 0.8 x anchor");
  } finally {
    config.phantomBidsEnabled = before;
  }
});
