"use strict";
require("./helpers/testEnv")();
// #445: the stage-level wiring of the disabled-kind sweep (deleting the stage line must fail here).
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

async function runStage({ surplusOn, cancelThrows = false, workBudget }) {
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  const goods = [{ typeID: 34, name: "Fixture material", category: "low_mineral", priceAnchor: 10, volume: 0.01, targetQuantity: 10 }];
  // typeID 99999 is unknown to the catalog (unlisted kind): swept when surplus selling is on, untouched otherwise.
  const rows = [{ kind: "sell", status: "open", orderID: "stale1", corporationID: owner.corporationID, stationID: station.stationID,
    typeID: 99999, price: 5, remainingQuantity: 3, createdAtMs: 0 }];
  const cancels = [], failures = []; let lists = 0, books = 0, statusReads = 0;
  Object.defineProperty(rows[0], "status", { enumerable: true, get() { statusReads++; return "open"; } });
  const exchange = { recover: async () => {}, list: () => { lists++; return rows; },
    cancel: async id => { if (cancelThrows) throw new Error("cancel boom"); cancels.push(id); } };
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const pool = { listBalances: () => [], available: () => 0 };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: { jobs: {} }, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: good => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: goods, PROCUREMENT_INPUT_GOODS: goods,
      getGood: id => goods.find(row => row.typeID === id), isMineralGood: () => true,
      getFactionIndustryStation: row => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: (_stage, item, error) => failures.push([item.orderID, error.message]), listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false,
    factionSurplusSalesEnabled: () => surplusOn, factionSurplusCategories: () => ["datacore"], accountFor: () => funds,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async () => { books++; return { buys: [], sells: [] }; };
  try {
    await stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
      livingState: { actors: {} }, nowMs: 1, workBudget });
  } finally { marketDaemonClient.call = original; }
  return { cancels, failures, lists, books, statusReads };
}

test("445 stage: surplus ON cancels an open ask of an unlisted kind in the pass", async () => {
  assert.deepEqual((await runStage({ surplusOn: true })).cancels, ["stale1"]);
});
test("445 stage: surplus OFF runs no sweep", async () => {
  assert.deepEqual((await runStage({ surplusOn: false })).cancels, []);
});
test("445 stage: a throwing cancel is reported through reportFailure and does not abort the pass", async () => {
  const out = await runStage({ surplusOn: true, cancelThrows: true });
  assert.deepEqual(out.failures, [["stale1", "cancel boom"]]);
});
test("445 stage: the work budget checkpoint runs before each sweep cancel", async () => {
  let marks = 0;
  const out = await runStage({ surplusOn: true, workBudget: { checkpoint: async () => { marks++; }, waitFor: async (_n, fn) => fn() } });
  assert.deepEqual(out.cancels, ["stale1"]);
  assert.ok(marks >= 2, "checkpoint seen (sweep + target loop): " + marks);
});
test("445 stage: the sweep does not use the 4-change cap, and the review loop still runs after a failed cancel", async () => {
  const on = await runStage({ surplusOn: true });
  const failed = await runStage({ surplusOn: true, cancelThrows: true });
  assert.ok(failed.books >= 1, "target review (book read) still ran after the failed sweep cancel: " + failed.books);
  assert.equal(failed.books, on.books, "same review work with or without a sweep cancel");
});
test("445 stage: surplus OFF builds no sale index (fewer row reads than ON)", async () => {
  const on = await runStage({ surplusOn: true }), off = await runStage({ surplusOn: false });
  assert.ok(off.statusReads < on.statusReads, `OFF ${off.statusReads} < ON ${on.statusReads}`);
});
