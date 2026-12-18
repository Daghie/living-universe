"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
const root = "../../src/space/npc/ambientTraffic/";
const saved = stage === "cold" ? JSON.parse(fs.readFileSync(receiptFile)) : null;
if (saved) fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"),
  path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
assert.equal(require("./referenceData").linkWorldData().available, true);
const sources = require("./freightSources");
const choice = rows => rows.map(row => ({ source: row.sourceStation.stationID,
  destination: row.destinationStation.stationID, typeID: row.good.typeID,
  jumps: row.jumps, quantity: row.sourceAvailable }));

if (stage === "warm") {
  const ctx = sources.fixture();
  const unavailable = ctx.reachable[1];
  assert.ok(unavailable.route);
  ctx.credit(unavailable, 10000000);
  const unavailableStationID = unavailable.station.stationID;
  const expected = choice(sources.offers(ctx, { routePlanner: sources.withoutRoute(ctx, unavailableStationID) }));
  assert.equal(expected.length, 4);
  assert.equal(expected[0].source, ctx.near.station.stationID);
  assert.equal(require(root + "livingUniverseState").writeState(ctx.state).success, true);
  assert.equal(require(root + "livingEconomyState").writeState(ctx.eco).success, true);
  assert.equal(require("../../src/gameStore").flushAllSync().success, true);
  require("../../src/gameStore").shutdown("freight-sources-warm");
  fs.writeFileSync(receiptFile, JSON.stringify({ storeRoot: isolation.storeRoot,
    requests: ctx.requests, expected, unavailableStationID, balances: ctx.ledger.factionResources.listBalances() }));
} else {
  assert.equal(stage, "cold");
  const state = require(root + "livingUniverseState").readState();
  const eco = require(root + "livingEconomyState").readState({ strict: true });
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(state);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("FREIGHT_SOURCES_PUBLIC_MARKET_FORBIDDEN"); } },
  });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    corporationStockLedger: ledger, livingEconomyRuntime: economy, spaceRuntime: { scenes: new Map() },
  });
  universe._testing.setRuntimeStateForTest(state, sources.NOW);
  economy._testing.setRuntimeStateForTest(eco, sources.NOW);
  const logistics = require(root + "livingFactionLogistics"), create = logistics.createFactionLogistics;
  let native;
  logistics.createFactionLogistics = services => { native = services; return create(services); };
  try { economy._testing.buildPulsePort(); } finally { logistics.createFactionLogistics = create; }
  assert.ok(native.buildSourceReach, "cold restart uses the production reach factory");
  assert.deepEqual(ledger.factionResources.listBalances(), saved.balances, "saved stock is identical");
  const ctx = { state, eco, ledger, native, requests: saved.requests,
    catalog: require(root + "livingEconomyCatalog"), planner: require(root + "livingEconomyRoutePlanner"),
    territorial: require(root + "livingTerritorialPopulation"), world: require("../../src/space/worldData") };
  assert.deepEqual(choice(sources.offers(ctx, { routePlanner: sources.withoutRoute(ctx, saved.unavailableStationID) })), saved.expected, "cold services choose the same ordered sources and lendable quantities");
  require("../../src/gameStore").shutdown("freight-sources-cold");
}
console.log("FREIGHT_SOURCES_" + stage.toUpperCase() + "_OK");
