"use strict";

const path = require("path");
const npcThreatMemory = require(path.join(__dirname, "./npcThreatMemory"));
const policy = require(path.join(__dirname, "./npcEngagementPolicy"));
const { getNpcCombatPort } = require(path.join(__dirname, "./npcScenePort"));

// Ownership follows the live controller, never a saved flight or an entity ID
// that could be reused. An explicit override write transfers ownership away.
const claims = new WeakMap();
const AGGRESSION_GRACE_MS = 60_000;

function relinquish(controller) {
  claims.delete(controller);
  controller.livingHostilityPromoted = false;
}

// Mining is work, not a fight (#334): lasers, bursts and survey scans on a rock never count.
let miningWork = null;
function getMiningWork() {
  return miningWork || (miningWork = require("../../_secondary/miningWorkState").createMiningWorkState({
    isMineable: target => require("../../services/mining/miningRuntimeState").isMineableStaticEntity(target),
    isSurveyEffect: effect => require("../../services/inventory/itemTypeRegistry")
      .resolveItemByTypeID(effect.typeID)?.groupName === "Survey Scanner",
  }));
}

function hasHotCombatState(scene, entity) {
  if (!entity) return false;
  const work = getMiningWork();
  if (entity.activeModuleEffects instanceof Map) {
    for (const effect of entity.activeModuleEffects.values()) if (!work.isWorkEffect(effect)) return true;
  }
  if (entity.lockedTargets instanceof Map) {
    for (const targetID of entity.lockedTargets.keys()) if (!work.isWorkTarget(scene, targetID)) return true;
  }
  if (!scene) return false;
  try {
    for (const lock of getNpcCombatPort(scene).pendingLocks(entity)) {
      if (!work.isWorkTarget(scene, lock.targetID)) return true;
    }
  } catch (_) { /* Pending-lock introspection is best-effort. */ }
  return false;
}

function promote({ controller, entity, setBehaviorOverrides, arm = true,
  attackerEntityID = 0, attackerOwnerID = 0, nowMs = 0 }) {
  if (!controller) return false;
  if (String(controller.runtimeKind || "").trim() === "nativeAmbient") {
    const previousOverrides = controller.behaviorOverrides;
    const shouldArm = arm && !controller.manualOrder &&
      !(previousOverrides && previousOverrides.autoActivateWeapons === true);
    if (shouldArm) {
      const result = setBehaviorOverrides(controller.entityID, policy.getPromotionOverrides(entity));
      if (result && result.success === false) return false;
    }
    controller.runtimeKind = "nativeCombat";
    if (!controller.manualOrder) {
      claims.set(controller, {
        previousOverrides,
        armed: shouldArm,
        installedOverrides: controller.behaviorOverrides,
      });
      controller.livingHostilityPromoted = true;
    }
  }
  if (attackerEntityID > 0) {
    npcThreatMemory.noteAggression(controller, attackerEntityID, nowMs, { attackerOwnerID });
    if (!(controller.preferredTargetID > 0)) controller.preferredTargetID = attackerEntityID;
  }
  controller.nextThinkAtMs = 0;
  return true;
}

function release({ controller, entity, scene, nowMs, encounterOwned = false }) {
  if (!controller) return false;
  const claim = claims.get(controller);
  if (!claim) return false;
  if (controller.manualOrder || encounterOwned ||
      controller.behaviorOverrides !== claim.installedOverrides ||
      controller.runtimeKind !== "nativeCombat") {
    relinquish(controller);
    if (entity) entity.c1Fight = false;   // the claim is gone: so is the C1 fight hold (owner F1)
    return false;
  }
  // lastAggressedAtMs is stamped on the scene clock by the engine hit hooks: read the grace on it (nowMs only with no scene).
  const sceneNowMs = Number(scene?.getCurrentSimTimeMs?.()) || nowMs;
  if (hasHotCombatState(scene, entity) ||
      (controller.lastAggressedAtMs > 0 && sceneNowMs - controller.lastAggressedAtMs < AGGRESSION_GRACE_MS)) {
    return false;
  }
  if (claim.armed) controller.behaviorOverrides = claim.previousOverrides;
  controller.runtimeKind = "nativeAmbient";
  controller.preferredTargetID = 0;
  controller.currentTargetID = 0;
  relinquish(controller);
  if (entity) entity.c1Fight = false;   // the fight is over: the loop may warp the hull again (owner F1)
  return true;
}

// combat-w1 (C1 verdicts): a hull the retaliation already promoted changes posture (fight <-> leave): it takes the new
// posture's overrides and keeps its claim, so release() still hands it back to the dormant posture afterwards.
// Not for a hull under a manual order (a help call fights as ordered) nor one that is not awake.
function rearm({ controller, entity, setBehaviorOverrides, overrides = null }) {
  if (!controller || controller.manualOrder || controller.runtimeKind !== "nativeCombat") return false;
  const result = setBehaviorOverrides(controller.entityID, overrides || policy.getPromotionOverrides(entity));
  if (result && result.success === false) return false;
  const claim = claims.get(controller);
  if (claim) { claim.armed = true; claim.installedOverrides = controller.behaviorOverrides; }
  controller.nextThinkAtMs = 0;
  return true;
}

// Damage and offensive activation can both report each shot. Keep the existing
// sliding early-out before the caller looks up the scene or walks flight mates.
function refreshRepeatedAggression(controller, nowMs) {
  if (controller && controller.livingHostilityPromoted === true &&
      controller.runtimeKind === "nativeCombat" &&
      nowMs - Number(controller.lastAggressedAtMs || 0) < 2_000) {
    controller.lastAggressedAtMs = nowMs;
    return true;
  }
  return false;
}

// #83: the early-out above refreshes only the hull that was hit. A sustained fight keeps taking
// it, so the wingmates' stamps would freeze at their first promotion and, past the 15-minute
// hostility window, they would stop admitting an aggressor the tackled ship still counts. The
// whole flight is walked on this slower cadence instead (one walk a minute per flight), which
// keeps the hot path O(1) and the self-defence window the same for every ship in the flight.
const FLIGHT_STAMP_REFRESH_MS = 60_000;
const flightStampRefreshAt = new WeakMap();

function flightStampsDue(controller, nowMs) {
  const now = Math.max(0, Number(nowMs) || 0);
  const last = flightStampRefreshAt.get(controller) || 0;
  return now - last >= FLIGHT_STAMP_REFRESH_MS;
}

// Called by the caller after it really walked the flight (promotion or a due refresh), so the
// first shots after a promotion stay on the O(1) early-out.
function noteFlightStampsRefreshed(controller, nowMs) {
  if (controller) flightStampRefreshAt.set(controller, Math.max(0, Number(nowMs) || 0));
}

module.exports = {
  promote, rearm, release, relinquish, hasHotCombatState, refreshRepeatedAggression,
  flightStampsDue, noteFlightStampsRefreshed, FLIGHT_STAMP_REFRESH_MS, AGGRESSION_GRACE_MS,
};
