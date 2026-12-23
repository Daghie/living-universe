"use strict";
if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") throw Error("SCRATCH_STORE_REQUIRED");
const fs = require("node:fs"), assert = require("node:assert/strict");
const fixture = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), mode = process.argv[3];
require("../helpers/idleXEveKernel")();
const ambient = "../../src/space/npc/ambientTraffic/";
const universeStore = require(ambient + "livingUniverseState"), economyStore = require(ambient + "livingEconomyState");
const state = universeStore.readState({ strict: true }), economyState = economyStore.readState({ strict: true });
const economy = require(ambient + "livingEconomyRuntime").createLivingEconomyRuntime();
const space = require("../../src/space/runtime");
const runtime = require(ambient + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: space,
  livingEconomyRuntime: economy, config: { miningMissionsEnabled: true, livingEconomyEnabled: true } });
runtime._testing.setRuntimeStateForTest(state, fixture.tick);
runtime._testing.setRouteDefinitionsForTest([fixture.route]);
economy._testing.setRuntimeStateForTest(economyState, fixture.tick);
runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
const gasSites = require("../../src/_secondary/gasSites"), dungeon = require("../../src/services/dungeon/dungeonRuntime");
const flight = state.flights[fixture.flightID], miner = state.actors[fixture.minerID];
(async () => {
  assert.equal(gasSites.recover(fixture.siteID, fixture.tick).success, true);
  const taskID = `gas:${flight.gasExpedition?.ownerID || "fixture-gas-shortage"}`;
  if (mode === "recover") {
    const hold = runtime.capsuleers.hold(taskID, { lossID: "fixture-saved-task-hold",
      flightID: flight.flightID, worldCreatedAtMs: state.createdAtMs }, fixture.tick);
    assert.equal(hold.holdUntilMs, fixture.tick + 3_600_000);
  }
  if (mode === "held") {
    assert.equal(runtime.capsuleers.isHeld(taskID), true, "the one-hour task hold survives process restart");
    runtime.capsuleers.tick(fixture.tick + 3_600_000 - 1);
    runtime.gasHarvesting.tick(fixture.tick + 3_600_000 - 1);
    assert.equal(runtime.capsuleers.isHeld(taskID), true);
    assert.equal(flight.gasExpedition.status, "mining");
  }
  if (mode === "deliver") {
    let tick = fixture.tick + 3_600_000;
    runtime.capsuleers.tick(tick);
    assert.equal(runtime.capsuleers.isHeld(taskID), false, "task resumes at its saved hour deadline");
    for (let i = 0; i < 120 && flight.gasExpedition; i++) {
      runtime.journeys.tick(space, flight, tick); runtime.gasHarvesting.tick(tick);
      await economy._testing.processPendingMiningDeposits(state, new Map(), tick);
      tick = Math.max(tick + 60000, Number(flight.nextTransitionAtMs) || tick);
    }
    assert.equal(flight.gasExpedition, undefined, JSON.stringify({ journey: flight.missionJourney,
      op: flight.gasExpedition, error: flight.lastError, deposits: economyState.miningDeposits }));
    // Returning hulls still use the ordinary finite home repair/rearm wait.
    // Ending a gas reservation does not skip that berth's recovery machinery.
    for (let i = 0; i < 20 && flight.actorIDs.some(id => state.actors[id].miningFitRole !== "ore"); i++) {
      runtime.machines.shouldHoldFlightAwaitingStock(flight, tick);
      tick += 60000;
    }
  } else if (mode === "replay") {
    await economy._testing.processPendingMiningDeposits(state, new Map(), fixture.tick + 9999999);
  }
  const ledger = runtime.machines.getCorporationStockLedger(), site = dungeon.getInstance(fixture.siteID);
  const result = { held: (miner.miningHold?.ore || []).reduce((sum, row) => sum + row.quantity, 0),
    remaining: site.spawnState.miningRockRemainingByID[fixture.cloudID], pilotReceipt: Boolean(miner.gasCargoReceipt),
    ready: ledger.factionResources.available(fixture.factionID, fixture.typeID, fixture.stationID),
    deposits: Object.keys(economyState.miningDeposits).length, lifecycle: site.lifecycleState,
    cooldownMs: require("../../src/_secondary/gasSiteCatalog").respawnAt(site) - site.timers.completedAtMs,
    fits: flight.actorIDs.map(id => state.actors[id].miningFitRole), refitBlocker: flight.miningRefitBlocker,
    phase: flight.phase, homeRecovery: flight.actorIDs.map(id => ({ shipEquipment: state.actors[id].shipEquipment,
      shipCondition: state.actors[id].shipCondition, repairReadyAtMs: state.actors[id].repairReadyAtMs })) };
  assert.equal(universeStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);
  assert.equal(economyStore.writeState(economyState, { force: true, fullRewrite: true }).success, true);
  assert.equal(economyStore.flushDurably().success, true);
  await new Promise(resolve => setImmediate(resolve));
  await require("../../src/services/killmail/killmailPostCommitPipeline").shutdown();
  const store = require("../../src/gameStore"); assert.equal(store.flushAllSync().success, true);
  await store._shutdownPersistenceWorkerForTests(); store._closeSqliteForTests();
  process.stdout.write("GAS_HARVEST_RESTART=" + JSON.stringify(result) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
