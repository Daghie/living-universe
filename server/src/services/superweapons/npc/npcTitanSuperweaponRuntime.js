"use strict";

const path = require("path");
const { getNpcCombatPort: getCombatPort } = require(path.join(__dirname, "../../../space/npc/npcScenePort"));
const getNpcCombatPort = scene => getCombatPort(scene, "titan");

const {
  cloneVector,
  getCapitalControllerState,
  toFiniteNumber,
  toPositiveInt,
} = require(path.join(__dirname, "../../../space/npc/capitals/capitalNpcState"));
const {
  getCapitalRuntimeConfig,
} = require(path.join(__dirname, "../../../space/npc/capitals/capitalNpcRuntimeConfig"));

function syncNpcTitanSuperweapon(scene, entity, controller, behaviorProfile, targetEntity, options = {}) {
  const moduleTypeID = toPositiveInt(
    behaviorProfile && behaviorProfile.capitalSuperweaponModuleTypeID,
    0,
  );
  if (!scene || !entity || !controller || !targetEntity || moduleTypeID <= 0) {
    return false;
  }

  const capitalState = getCapitalControllerState(controller);
  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const runtimeConfig = getCapitalRuntimeConfig(entity && entity.capitalClassID);
  if (capitalState && nowMs < toFiniteNumber(capitalState.nextSuperweaponAttemptAtMs, 0)) {
    return false;
  }

  const moduleItem = (Array.isArray(entity.fittedItems) ? entity.fittedItems : []).find((entry) => (
    toPositiveInt(entry && entry.typeID, 0) === moduleTypeID
  )) || null;
  if (!moduleItem) {
    return false;
  }

  const activeEffect =
    getNpcCombatPort(scene).effect(entity, moduleItem.itemID);
  if (activeEffect) {
    if (capitalState) {
      capitalState.nextSuperweaponAttemptAtMs = nowMs + Math.max(
        runtimeConfig.superweaponSuccessfulRearmMs,
        toPositiveInt(activeEffect.durationMs, runtimeConfig.superweaponSuccessfulRearmMs),
      );
    }
    return false;
  }

  const targetMode = String(
    behaviorProfile && behaviorProfile.capitalSuperweaponTargetMode || "item",
  ).trim().toLowerCase();
  const activationResult = getNpcCombatPort(scene).activateGenericModule(entity,
    moduleItem,
    null,
    targetMode === "point"
      ? { targetPoint: cloneVector(targetEntity.position) }
      : { targetID: targetEntity.itemID },
  );
  if (!(activationResult && activationResult.success)) {
    if (capitalState) {
      capitalState.nextSuperweaponAttemptAtMs = nowMs + runtimeConfig.superweaponRetryMs;
    }
    return false;
  }

  if (capitalState) {
    const refreshedEffect =
      getNpcCombatPort(scene).effect(entity, moduleItem.itemID);
    capitalState.nextSuperweaponAttemptAtMs = nowMs + Math.max(
      runtimeConfig.superweaponSuccessfulRearmMs,
      toPositiveInt(refreshedEffect && refreshedEffect.durationMs, runtimeConfig.superweaponSuccessfulRearmMs),
    );
  }
  return true;
}

module.exports = {
  syncNpcTitanSuperweapon,
};
