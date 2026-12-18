"use strict";
const isolation = require("../helpers/testEnv")({ durableFenceQueue: true });
const assert = require("node:assert/strict");
const { finishPendingSave } = require("../helpers/finishPending");
assert.equal(require("../helpers/referenceData").linkWorldData().available, true);
const database = require("../../src/gameStore");
const store = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const conflict = require("../../src/space/npc/ambientTraffic/livingConflictRuntime");
const { createLivingUniverseRuntime } = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
const NOW = 1_800_000_000_000;
const BLOOD = 1000134;
const forbidden = () => assert.fail("cancellation must not create losses, salvage or campaign demand");
const success = () => ({ success: true, data: {} });
const runtime = createLivingUniverseRuntime({
  config: { ...require("../../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, livingUniverseCorporationStockEnabled: false,
    livingConflictEnabled: true, livingConflictCampaignsEnabled: false, xEveEnabled: false },
  log: { info() {}, warn() {}, error() {}, debug() {} },
  spaceRuntime: { scenes: new Map() }, chatRuntime: { syncSyntheticLocalMembers() {} },
  livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
    registerReplacementLoss: forbidden, registerSalvageOpportunity: forbidden, registerCampaignDemand: forbidden },
  miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
  miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: success,
    ensurePersistedAsteroidBaselines: success, flushPersistedBaselines: success },
});

async function main() {
if (process.argv[2] === "seed") {
  const state = runtime.plan.buildPopulationPlan(1000, NOW);
  const raiders = Object.values(state.flights).filter(f => f.homeCorporationID === BLOOD &&
    f.family === "pirate" && f.pirateRole !== "scout");
  const defenders = Object.values(state.flights).filter(f => f.homeCorporationID === BLOOD &&
    ["police", "miner"].includes(f.family));
  assert.ok(raiders.length >= 2 && defenders.length >= 2);
  for (const [index, phase] of ["staging", "active"].entries()) {
    const attacker = raiders[index], defender = defenders[index];
    // Recreate an encounter saved by the old scheduler, keeping real pilots,
    // employers, profiles, cargo and route snapshots from the world plan.
    defender.homeCorporationID = 1000035;
    const encounter = conflict.scheduleEncounter(state, NOW, { config: { livingConflictEnabled: true } },
      { attackerFlightIDs: [attacker.flightID], defenderFlightIDs: [defender.flightID] });
    assert.ok(encounter);
    defender.homeCorporationID = BLOOD;
    encounter.phase = phase;
    encounter.materialized = phase === "active";
    encounter.observed = phase === "active";
  }
  state.nextConflictAtMs = Number.MAX_SAFE_INTEGER;
  assert.equal(store.writeState(state).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  console.log(JSON.stringify({ seeded: Object.keys(state.encounters).length, population: state.populationSize,
    storeRoot: isolation.storeRoot, dataDir: isolation.dataDir }));
} else {
  const before = store.readState();
  const losses = JSON.stringify(before.shipLossLog);
  const actorLosses = Object.fromEntries(Object.values(before.actors).map(a => [a.actorID, a.losses || 0]));
  const expected = process.argv[2] === "restart" ? 0 : 2;
  assert.equal(before.metrics.encountersCalledOff || 0, expected);
  const state = (await finishPendingSave(() => runtime.pass.open(NOW + 1000), {
    pendingErrors: ["CAPSULEER_CONFLICT_OUTCOME_CHECKPOINT_PENDING",
      "LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING"],
  })).livingState;
  assert.equal(Object.keys(state.actors).length, 1000, "restart must retain the saved population");
  assert.equal(state.createdAtMs, NOW);
  assert.equal(state.metrics.encountersCalledOff, 2, "cancellation is durable and happens once");
  assert.equal(state.metrics.shipLosses, 0);
  assert.equal(state.metrics.conflictShipLosses, 0);
  assert.equal(JSON.stringify(state.shipLossLog), losses);
  for (const actor of Object.values(state.actors)) assert.equal(actor.losses || 0, actorLosses[actor.actorID]);
  for (const encounter of Object.values(state.encounters)) {
    assert.equal(encounter.phase, "resolved");
    assert.equal(encounter.calledOffReason, "same-faction");
    assert.equal(encounter.resolutionReason, "called-off");
    assert.deepEqual(encounter.victimActorIDs || [], []);
    assert.deepEqual(encounter.evidence, []);
    for (const id of [...encounter.attackerFlightIDs, ...encounter.defenderFlightIDs]) {
      assert.equal(state.flights[id].encounterID, null);
      assert.equal(state.flights[id].phase, "docked", "saved working route resumes at its real home berth");
      assert.equal(state.flights[id].routeID, encounter.participantSnapshots[id].routeID);
      assert.equal(state.flights[id].currentSystemID, encounter.participantSnapshots[id].currentSystemID);
    }
  }
  assert.equal(await finishPendingSave(() => runtime.persistence.checkpoint(NOW + 1001)), true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  console.log(JSON.stringify({ cancelled: state.metrics.encountersCalledOff, losses: state.metrics.shipLosses,
    population: Object.keys(state.actors).length, phase: process.argv[2] }));
}
// Drain before closing: a disposable database worker must not flush after its
// connection is closed during fixture teardown.
assert.equal(database.flushAllSync().success, true);
database._closeSqliteForTests();

}
main().catch(error => { console.error(error); process.exitCode = 1; });
