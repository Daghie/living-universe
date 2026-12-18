"use strict";

function isMiningReturn(flight) {
  const journey = flight.missionJourney;
  return Boolean(journey && (flight.family === "miner" || journey.kind === "mining_escort") &&
    (journey.status === "returning" || journey.pending?.returning || flight.lowsecExpedition?.status === "returning"));
}

// Departure owns this cleanup, never the one-second travel loop. Leave combat
// effects and hostile locks to the existing combat pin and its release policy.
function createMiningReturnWork(d) {
  function stop(flight) {
    if (flight.family !== "miner" || !flight.materialized) return;
    const scene = d.scene(flight);
    if (!scene) return;
    const port = d.port(scene);
    const quiet = { notifySelf: false, notifyTarget: false, reason: null };
    for (const entity of d.entities(flight)) {
      for (const effect of [...(entity.activeModuleEffects?.values() || [])]) {
        if (d.isMiningEffect(effect) || effect.commandBurstEffect === true || d.isSurveyEffect(effect))
          port.deactivateGenericModule(entity, effect.moduleID,
            { reason: "mining_return", deferUntilCycle: false });
      }
      const nonHostile = id => d.nonHostile(entity, scene.getEntityByID(Number(id)), scene);
      for (const targetID of port.targets(entity) || []) {
        if (nonHostile(targetID)) scene.removeLockedTarget(entity, targetID, quiet);
      }
      for (const lock of port.pendingLocks(entity) || []) {
        if (nonHostile(lock.targetID)) scene.cancelPendingTargetLock(entity, lock.targetID, quiet);
      }
    }
    d.recall(scene, flight);
  }
  return { stop };
}

module.exports = { createMiningReturnWork, isMiningReturn };
