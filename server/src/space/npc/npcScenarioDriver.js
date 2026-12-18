"use strict";

// This driver reads real combat state and advances a supplied scene. It does not
// model combat. A future in-memory scene can implement the same contract.
function createScenarioDriver({ scene, spawnedEntries, npcService }) {
  let disposed = false;
  // Start level with real time, then pay off the sim time the scene already
  // owes for it. `getCurrentSimTimeMs` reports `simTimeMs` plus the real time
  // elapsed since the last tick, and it is what stamps cooldown and lock
  // deadlines read outside a tick -- so a scene last ticked thirty seconds ago
  // stamps deadlines thirty seconds beyond the clock `step` advances, and no
  // affordable number of ticks brings them due. Settling the debt here is what
  // makes a step count mean the same thing on a loaded machine as an idle one.
  let wallNowMs = Number(scene.lastWallclockTickAt) || Date.now();
  // Real time comes from the scene, which is the clock authority, rather than
  // from `Date.now()` behind its back -- the same reason the loop below borrows
  // it rather than reading around it. A scene that does not implement the clock
  // contract has no debt to settle and keeps the seed above; this driver takes
  // an in-memory scene as readily as the real one.
  if (typeof scene.getCurrentWallclockMs === "function" &&
      typeof scene.advanceClock === "function") {
    wallNowMs = Math.max(wallNowMs, scene.getCurrentWallclockMs());
    scene.advanceClock(wallNowMs);
  }
  const entityIDs = spawnedEntries.map(({ entity }) => entity.itemID);

  function observe() {
    const ships = spawnedEntries.map(({ entity }) => {
      const live = scene.getEntityByID(entity.itemID);
      const controller = npcService.getControllerByEntityID(entity.itemID);
      return {
        entityID: entity.itemID,
        alive: Boolean(live),
        targetID: controller && controller.currentTargetID || 0,
        pendingLocks: [...(entity.pendingTargetLocks || new Map()).keys()],
        locks: [...(entity.lockedTargets || new Set()).keys()],
        cycling: [...(entity.activeModuleEffects || new Map()).keys()],
        condition: { ...entity.conditionState },
      };
    });
    return { nowMs: Number(scene.simTimeMs), ships,
      losses: ships.filter((ship) => !ship.alive).map((ship) => ship.entityID) };
  }

  function step(ticks = 1, stepMs = 100) {
    if (disposed) throw new Error("Scenario has been disposed");
    if (!Number.isSafeInteger(ticks) || ticks < 0 ||
        !Number.isFinite(stepMs) || stepMs <= 0) {
      throw new RangeError("Use a non-negative tick count and a positive step in milliseconds");
    }
    // Own the scene's clock for the length of the loop, so sim time follows the
    // synthetic wallclock below and nothing reads real time behind its back.
    // Restored afterwards because a live `/npctest` scenario shares its scene
    // with the production scheduler, which must keep its own clock.
    const ownedWallclock = Object.prototype.hasOwnProperty.call(scene, "getCurrentWallclockMs");
    const realWallclock = scene.getCurrentWallclockMs;
    scene.getCurrentWallclockMs = () => wallNowMs;
    try {
      for (let index = 0; index < ticks; index += 1) {
        wallNowMs += stepMs;
        scene.tick(wallNowMs);
        // Give every scenario controller a turn, independent of the production
        // scheduler's wall-time budget when other test processes occupy the CPU.
        npcService.tickControllersByEntityID(scene, entityIDs, scene.simTimeMs);
      }
    } finally {
      if (ownedWallclock) scene.getCurrentWallclockMs = realWallclock;
      else delete scene.getCurrentWallclockMs;
    }
    return observe();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entityID of entityIDs) {
      npcService.destroyNpcControllerByEntityID(entityID, { removeContents: true });
    }
  }

  return { observe, step, dispose };
}

module.exports = { createScenarioDriver };
