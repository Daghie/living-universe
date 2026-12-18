"use strict";

function releaseGasNativeWork(flight, d) {
  if (!flight.gasExpedition || !d.scene) return;
  const clouds = new Set((flight.gasExpedition.site?.entityIDs || []).map(Number));
  const quiet = { notifySelf: false, notifyTarget: false, reason: null };
  for (const entity of d.entities) {
    // Mining locks and bursts are work, and must finish before the journey's
    // combat pin can release. Keep every unrelated effect and hostile lock.
    for (const effect of [...(entity.activeModuleEffects?.values() || [])]) {
      if (d.isMiningEffect(effect) && clouds.has(Number(effect.targetID)) || effect.commandBurstEffect === true) {
        d.port.deactivateGenericModule(entity, effect.moduleID, { reason: "gas_departure", deferUntilCycle: false });
      }
    }
    for (const targetID of d.scene.getTargetsForEntity(entity) || []) {
      if (clouds.has(Number(targetID))) d.scene.removeLockedTarget(entity, targetID, quiet);
    }
    for (const lock of d.scene.getSortedPendingTargetLocks(entity) || []) {
      if (clouds.has(Number(lock.targetID))) d.scene.cancelPendingTargetLock(entity, lock.targetID, quiet);
    }
  }
}

module.exports = { releaseGasNativeWork };
