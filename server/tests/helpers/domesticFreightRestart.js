"use strict";
process.env.EVEJS_TEST_STORE_KEEP = "1";
const isolation = require("./testEnv")({ livingEconomy: true });
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [stage, receiptFile] = process.argv.slice(2);
const root = "../../src/space/npc/ambientTraffic/";
if (stage === "cold") {
  const saved = JSON.parse(fs.readFileSync(receiptFile));
  fs.copyFileSync(path.join(saved.storeRoot, "gamestore.sqlite"), path.join(isolation.storeRoot, "gamestore.sqlite"), fs.constants.COPYFILE_EXCL);
}
assert.equal(require("./referenceData").linkWorldData().available, true);
const { fixture, travel, NOW } = require("./domesticFreight");

async function main() {
  if (stage === "warm") {
    const ctx = fixture();
    assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
    const job = ctx.eco.jobs[ctx.flight.freightJobID];
    assert.ok(job); assert.equal(job.jumps, 5); assert.equal(job.quantity, 17);
    const at = travel(ctx, () => ctx.flight.currentNodeIndex > 0 && ctx.flight.currentNodeIndex < 5);
    assert.equal(job.status, "in_transit");
    assert.equal(require(root + "livingUniverseState").writeState(ctx.state).success, true);
    assert.equal(require(root + "livingEconomyState").writeState(ctx.eco).success, true);
    assert.equal(require("../../src/gameStore").flushAllSync().success, true);
    require("../../src/gameStore").shutdown("domestic-freight-warm");
    fs.writeFileSync(receiptFile, JSON.stringify({ storeRoot: isolation.storeRoot, at,
      flightID: ctx.flight.flightID, job: structuredClone(job), cursor: ctx.flight.currentNodeIndex,
      currentSystemID: ctx.flight.currentSystemID, source: ctx.source, destination: ctx.destination }));
    console.log("DOMESTIC_FREIGHT_WARM_OK");
    return;
  }
  assert.equal(stage, "cold");
  const saved = JSON.parse(fs.readFileSync(receiptFile));
  const state = require(root + "livingUniverseState").readState();
  const eco = require(root + "livingEconomyState").readState({ strict: true });
  const flight = state.flights[saved.flightID], job = eco.jobs[saved.job.jobID];
  assert.deepEqual(job, saved.job, "cold process retains the complete freight job");
  assert.equal(flight.freightJobID, job.jobID); assert.equal(flight.currentNodeIndex, saved.cursor);
  assert.equal(flight.currentSystemID, saved.currentSystemID);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(state);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("COLD_DOMESTIC_PUBLIC_MARKET_FORBIDDEN"); } },
  });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: space,
  });
  universe._testing.setRuntimeStateForTest(state, saved.at);
  economy._testing.setRuntimeStateForTest(eco, saved.at);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  assert.equal(universe.plan.assignFreightRoute(flight, flight.dynamicRouteSpec, saved.at,
    { preserveProgress: true }), true);
  const logistics = economy._testing.buildPulsePort().factionLogistics;
  assert.equal(ledger.factionResources.getOperation(job.corporationID, job.jobID).status, "in-transit");
  assert.equal(ledger.factionResources.available(500001, 34, saved.source.stationID), 0);
  assert.equal(ledger.factionResources.available(500001, 34, saved.destination.stationID), 0);
  assert.equal(flight.actorIDs.flatMap(id => economy.getActorCargo(state.actors[id], flight))
    .reduce((sum, row) => sum + row.quantity, 0), 17);
  const ctx = { state, eco, flight, universe, economy, ledger, logistics, space,
    territorial: require(root + "livingTerritorialPopulation"), world: require("../../src/space/worldData") };
  const at = travel(ctx, () => job.status === "delivered", saved.at);
  assert.equal(ledger.factionResources.available(500001, 34, saved.destination.stationID), 17);
  assert.equal(ledger.factionResources.available(500001, 34, saved.source.stationID), 0);
  assert.deepEqual(flight.actorIDs.flatMap(id => economy.getActorCargo(state.actors[id], flight)), []);
  logistics.reconcile(state, at + 1);
  assert.equal(ledger.factionResources.available(500001, 34, saved.destination.stationID), 17);
  assert.equal(eco.metrics.jobsDelivered, 1);
  require("../../src/gameStore").shutdown("domestic-freight-cold");
  console.log("DOMESTIC_FREIGHT_COLD_OK");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
