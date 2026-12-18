"use strict";
require("./helpers/testEnv")();
// Lane A (markets, 7 Dec 2026) keep-wiring rows (RV 20261209 F1/F3): the REAL station-trading stage must turn the
// port's plan-need rows into the review's ownUseNeed. A wrong field name, a last-wins Map or a dropped
// ownUseNeed argument must fail here; the rows use stub port rows, no reference data.
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

const SALVAGE = 90700;   // fixture type ids: not in the real catalog
const GAS = 90701;

async function runKeepStage({ typeID, category, available, categories, inputRows = [], gasRows = [], batches = [] }) {
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  // Anchor 1000 keeps the 100 ISK minimum broker fee inside the 2x price band for a 1-unit listing (at 100 the
  // fee forced a minimum ask above 2 x reference and the review blocked PRICE_ABOVE_BAND - probe, 9 Dec).
  const goods = [{ typeID, name: "Fixture " + category, category, priceAnchor: 1000, volume: 0.01, targetQuantity: 10 }];
  const sells = [], failures = [];
  const exchange = { recover: async () => {}, list: () => [], cancel: async () => {},
    sell: async (input, onCreated) => {
      const row = { ...input, kind: "sell", status: "open", orderID: "s" + sells.length, brokerFeeISK: 100 };
      sells.push(row);
      onCreated?.(row);
      return row;
    } };
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const pool = { listBalances: () => [], available: (_factionID, goodID) => Number(goodID) === typeID ? available : 0 };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: { jobs: {} }, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: good => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: goods, PROCUREMENT_INPUT_GOODS: goods,
      getGood: id => goods.find(row => row.typeID === id), isMineralGood: () => false,
      getFactionIndustryStation: row => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: (_stage, item, error) => failures.push([item, error.message]), listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false,
    factionSurplusSalesEnabled: () => true, factionSurplusCategories: () => categories,
    factionSurplusBrokerFeeCapPercent: () => 1, factionSellDailyBrokerBudgetPercent: () => 0.25,
    accountFor: () => funds,
    listFactionStockInputNeed: () => inputRows, listGasNeedTargets: () => gasRows, factoryBatches: () => batches,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async () => ({ buys: [], sells: [] });
  try {
    await stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
      livingState: { actors: {} }, nowMs: 1 });
  } finally { marketDaemonClient.call = original; }
  assert.deepEqual(failures, [], "no stage item failed: " + JSON.stringify(failures));
  return sells;
}

test("lane A keep: two plan rows for one key keep their SUM, not the last row (18 held, 10+9 needed -> no listing)", async () => {
  // Band = ceil(10 x 5/3) = 17; the two rows sum to 19, so the summed keep (19) holds all 18. A last-wins Map
  // (9) keeps only the band 17 and lists 1 - the RED this row was built on (RV 20261209 F1).
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const sells = await runKeepStage({ typeID: SALVAGE, category: "salvage", available: 18, categories: ["salvage"],
    inputRows: [
      { factionID: owner.factionID, stationID: 60003760, typeID: SALVAGE, remainingQuantity: 10 },
      { factionID: owner.factionID, stationID: 60003760, typeID: SALVAGE, remainingQuantity: 9 },
    ] });
  assert.equal(sells.length, 0, "nothing listed while the summed plan need (19) covers the 18 on hand");
});

test("lane A keep: the stage passes the gas own-need target to the review (30 held, target 21 -> keep 42 -> no listing)", async () => {
  // Gas keeps twice its gasHarvestingDemand target. targetRows() dedupes per key, so one row: 21 x 2 = 42 > 30.
  // A dropped ownUseNeed argument (0) keeps only the band 17 and lists 13 - the stage-wiring RED (F3).
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const sells = await runKeepStage({ typeID: GAS, category: "raw_gas", available: 30, categories: ["gas"],
    gasRows: [{ factionID: owner.factionID, stationID: 60003760, typeID: GAS, targetQuantity: 21 }] });
  assert.equal(sells.length, 0, "nothing listed while twice the gas need (42) covers the 30 on hand");
});

test("lane A keep: a fully supplied bill waiting for a slot keeps its salvage, band on top (C2, final review 9 Dec)", async () => {
  // A bill whose inputs are all present has NO plan row (livingStockProductionInputs rows are short lines only);
  // only the pending bill list names its 50 salvage. Keep = band ceil(10 x 5/3) = 17 + 50 = 67 > 60 -> nothing
  // lists. Before C2 the keep was the band alone (17) and 43 units were sold out from under the ready bill.
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const bills = [{ station: { stationID: 60003760, corporationID: owner.corporationID }, good: { typeID: 90702 },
    inputs: [{ typeID: SALVAGE, quantity: 50 }] }];
  const sells = await runKeepStage({ typeID: SALVAGE, category: "salvage", available: 60, categories: ["salvage"], batches: bills });
  assert.equal(sells.length, 0, "the pending bill's 50 plus the 17 band hold all 60");
});

test("lane A keep: a plan row covering the same bill line is not counted twice (C2 sibling case)", async () => {
  // The short line's plan row (remainingQuantity is the full line quantity) covers the bill input, so the
  // protection's additional for that line is 0: keep = max(band 17, plan need 50) = 50 and the 10 above it lists.
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const bills = [{ station: { stationID: 60003760, corporationID: owner.corporationID }, good: { typeID: 90702 },
    inputs: [{ typeID: SALVAGE, quantity: 50 }] }];
  const sells = await runKeepStage({ typeID: SALVAGE, category: "salvage", available: 60, categories: ["salvage"],
    inputRows: [{ factionID: owner.factionID, corporationID: owner.corporationID, stationID: 60003760, typeID: SALVAGE,
      remainingQuantity: 50, outputTypeID: 90702, demandKind: "production_input", demandClass: "stock" }],
    batches: bills });
  assert.equal(sells.length, 1, "only the 10 above the covered bill lists");
  assert.equal(sells[0].quantity, 10, "keep = max(17, 50) + 0");
});
