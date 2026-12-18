"use strict";

process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
// buildPopulationPlan hands out actors that have never drawn from the corporation
// stock, and canMaterialize now asks canDepart() whether they may undock, so with
// the ledger on every defender here is refused. Genesis is not the answer: the
// suite shares one store and a second plan re-uses these actorIDs with different
// hulls, which is a DEPLOYMENT_TOKEN_COLLISION. This script is about whether a
// battle materialises, so it says so the same way it says it is not the universe.
process.env.EVEJS_LIVING_UNIVERSE_CORPORATION_STOCK_ENABLED = "false";

const assert = require("node:assert/strict");

const spaceRuntime = require("../src/space/runtime");
const npcService = require("../src/space/npc/npcService");
const npcPhysicalBudget = require("../src/space/npc/npcPhysicalBudget");
const conflictRuntime = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const universeRuntime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

const SYSTEM_ID = 30_001_376;

function runVerification() {
  if (spaceRuntime._tickHandle) clearInterval(spaceRuntime._tickHandle);
  const nowMs = Date.now();
  const state = universeRuntime.plan.buildPopulationPlan(4_000, nowMs);
  const encounter = conflictRuntime.forceEncounter(state, nowMs, SYSTEM_ID, {
    isFlightEligible: () => true,
    estimateTravelMs: () => 30_000,
  }, {
    forceMajor: true,
    combatDefendersOnly: true,
    wingFlightCount: 3,
    stagingDelayMs: 1_000,
  });
  assert.ok(encounter, "major conflict must be schedulable");
  // Three wings a side. Police wings are three or four ships since empire raider
  // gangs became four-ship patrols, so the battle size follows the chosen wings.
  const expectedShips = new Set([...encounter.attackerActorIDs, ...encounter.defenderActorIDs]).size;
  assert.ok(expectedShips >= 21, `a major battle of three wings a side, got ${expectedShips} ships`);
  assert.equal(encounter.plannedShipCount, expectedShips);

  const activeAtMs = encounter.startsAtMs + 1;
  conflictRuntime.tick(state, activeAtMs, {
    isFlightEligible: () => true,
    isSystemObserved: () => false,
    moveFlightToSystem(flight, systemID) {
      flight.currentSystemID = systemID;
      for (const actorID of flight.actorIDs || []) {
        if (state.actors[actorID]) state.actors[actorID].currentSystemID = systemID;
      }
    },
  });
  assert.equal(encounter.phase, conflictRuntime.PHASE.ACTIVE);

  npcPhysicalBudget._testing.resetForTests({ limits: { global: 180, perSystem: 64 } });
  universeRuntime._testing.setRuntimeStateForTest(state, activeAtMs);
  const scene = spaceRuntime.ensureScene(SYSTEM_ID);
  const observerKey = "living-conflict-materialization-observer";
  scene.sessions.set(observerKey, {
    characterID: 0,
    _space: { systemID: SYSTEM_ID, shipID: 0 },
  });

  const acquisitionBatches = [];
  const removedEntityIDs = [];
  const removedEntities = [];
  const originalBroadcastAddBalls = scene.broadcastAddBalls.bind(scene);
  const originalRemoveDynamicEntity = scene.removeDynamicEntity.bind(scene);
  scene.broadcastAddBalls = (entities, ...args) => {
    acquisitionBatches.push((entities || []).map((entity) => entity.itemID));
    return originalBroadcastAddBalls(entities, ...args);
  };
  scene.removeDynamicEntity = (entityID, options = {}) => {
    if (options.broadcast === true) {
      removedEntityIDs.push(Number(entityID));
      removedEntities.push(scene.getEntityByID(Number(entityID)));
    }
    return originalRemoveDynamicEntity(entityID, options);
  };

  try {
    const result = universeRuntime.machines.materializeConflictEncounter(
      spaceRuntime,
      encounter,
      nowMs + 2_000,
    );
    assert.equal(result.success, true, result.errorMsg || "materialization failed");
    const participantFlightIDs = [
      ...encounter.attackerFlightIDs,
      ...encounter.defenderFlightIDs,
    ];
    const participantFlights = participantFlightIDs.map((flightID) => state.flights[flightID]);
    const parentEntityIDs = participantFlights.flatMap((flight) => flight.entityIDs || []);
    assert.equal(parentEntityIDs.length, expectedShips);
    assert.equal(acquisitionBatches[0].length, expectedShips);
    assert.deepEqual(
      [...acquisitionBatches[0]].sort((left, right) => left - right),
      [...parentEntityIDs].sort((left, right) => left - right),
      "the first client acquisition must contain the complete battle",
    );
    const parentEntityIDSet = new Set(parentEntityIDs);
    assert.equal(parentEntityIDSet.size, expectedShips, "each battle hull must be acquired exactly once");
    const removedBattleEntityIDs = removedEntityIDs.filter((entityID) => parentEntityIDSet.has(entityID));
    assert.equal(removedBattleEntityIDs.length, 0, "no battle ship may be removed during acquisition");
    assert.ok(parentEntityIDs.every((entityID) => scene.getEntityByID(entityID)),
      "the complete acquired battle must remain on grid");
    // Drone assignment can reject a wing outside its controller's range after
    // publishing it. Those transient removals must never mask a lost battle hull.
    const acquiredDroneIDs = new Set(acquisitionBatches.slice(1).flat());
    assert.ok(removedEntities.every((entity) => (
      entity && entity.kind === "drone" && entity.categoryID === 18 &&
      entity.transientNpcDrone === true &&
      parentEntityIDSet.has(Number(entity.launcherID)) &&
      acquiredDroneIDs.has(Number(entity.itemID)) &&
      !scene.getEntityByID(entity.itemID)
    )), "every other acquisition removal must be a published transient drone of this battle");
    assert.ok(participantFlights.every((flight) => flight.materialized === true));
    assert.ok(parentEntityIDs.every((entityID) => (
      npcService.getControllerByEntityID(entityID).runtimeKind === "nativeCombat"
    )), "every battle controller must be promoted from ambient to combat runtime");

    let movingShips = [];
    for (let index = 0; index < 30 && movingShips.length <= 0; index += 1) {
      npcService.tickScene(scene, nowMs + 2_250 + (index * 100));
      movingShips = parentEntityIDs
        .map((entityID) => scene.getEntityByID(entityID))
        .filter((entity) => entity && ["FOLLOW", "ORBIT"].includes(String(entity.mode).toUpperCase()));
    }
    assert.ok(
      movingShips.length > 0,
      `combat AI must issue real subwarp movement commands: ${JSON.stringify(
        parentEntityIDs.slice(0, 4).map((entityID) => {
          const entity = scene.getEntityByID(entityID);
          const controller = npcService.getControllerByEntityID(entityID);
          return {
            entityID,
            mode: entity && entity.mode,
            bubbleID: entity && entity.bubbleID,
            targetEntityID: entity && entity.targetEntityID,
            controllerTargetID: controller && controller.currentTargetID,
            preferredTargetID: controller && controller.preferredTargetID,
            runtimeKind: controller && controller.runtimeKind,
            nextThinkAtMs: controller && controller.nextThinkAtMs,
          };
        }),
      )}`,
    );

    return {
      success: true,
      battleShips: parentEntityIDs.length,
      participantFlights: participantFlights.length,
      firstAcquireShips: acquisitionBatches[0].length,
      acquireBatchesIncludingDrones: acquisitionBatches.length,
      removalsDuringAcquire: removedBattleEntityIDs.length,
      rejectedDronesDuringAcquire: removedEntityIDs.length,
      combatControllers: parentEntityIDs.length,
      movingAfterFirstThink: movingShips.length,
      physicalBudget: npcPhysicalBudget.getStatus(),
    };
  } finally {
    universeRuntime.machines.dematerializeConflictEncounter(
      spaceRuntime,
      encounter,
      nowMs + 3_000,
    );
    scene.broadcastAddBalls = originalBroadcastAddBalls;
    scene.removeDynamicEntity = originalRemoveDynamicEntity;
    scene.sessions.delete(observerKey);
    npcPhysicalBudget._testing.resetForTests();
  }
}

if (require.main === module) {
  console.log(JSON.stringify(runVerification(), null, 2));
}

module.exports = { runVerification };
