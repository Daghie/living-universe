"use strict";

const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");
const { getNpcCombatPort } = require(path.join(__dirname, "./npcScenePort"));

const nativeNpcStore = require(path.join(__dirname, "./nativeNpcStore"));
const {
  getControllerByEntityID,
  listControllersBySystem,
} = require(path.join(__dirname, "./npcRegistry"));
const {
  tickControllersByEntityID,
} = require(path.join(__dirname, "./npcBehaviorLoop"));
const {
  ENTITY_TYPE,
} = require(path.join(__dirname, "../entityConstants"));
const {
  isWarping,
} = require(path.join(__dirname, "../destiny/simulation/evolve"));

const NPC_COMBAT_DORMANCY_RECENT_AGGRESSION_GRACE_MS = 15_000;
const EXTERNALLY_MANAGED_OPERATOR_KINDS = new Set([
  "industrial_hireling",
  "allianceAi",
  "livingUniverse",
  "player_corp_op",
]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function distance(left, right) {
  const dx = toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0);
  const dy = toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0);
  const dz = toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0);
  return Math.sqrt((dx ** 2) + (dy ** 2) + (dz ** 2));
}

function magnitude(vector) {
  return Math.sqrt(
    (toFiniteNumber(vector && vector.x, 0) ** 2) +
      (toFiniteNumber(vector && vector.y, 0) ** 2) +
      (toFiniteNumber(vector && vector.z, 0) ** 2),
  );
}

function resolveBehaviorProfile(controller) {
  const behaviorProfile =
    controller && controller.behaviorProfile && typeof controller.behaviorProfile === "object"
      ? controller.behaviorProfile
      : {};
  const behaviorOverrides =
    controller && controller.behaviorOverrides && typeof controller.behaviorOverrides === "object"
      ? controller.behaviorOverrides
      : {};
  return {
    ...behaviorProfile,
    ...behaviorOverrides,
  };
}

function isCombatDormancyEnabled() {
  return process.env.EVEJS_DISABLE_NPC_COMBAT_DORMANCY !== "1";
}

function getNativeNpcService() {
  return require(path.join(__dirname, "./nativeNpcService"));
}

function isCombatStartupRuleDormancyEligible(scene, rule) {
  if (!scene || !isCombatDormancyEnabled()) {
    return false;
  }
  if (getNpcCombatPort(scene).sessionCount() > 0) {
    return false;
  }
  if (!rule || typeof rule !== "object") {
    return false;
  }

  const startupRuleID = String(rule.startupRuleID || "").trim();
  const operatorKind = String(rule.operatorKind || "").trim();
  if (EXTERNALLY_MANAGED_OPERATOR_KINDS.has(operatorKind)) {
    return false;
  }
  if (!startupRuleID && !operatorKind) {
    return false;
  }

  const runtimeKind = String(rule.runtimeKind || "").trim();
  if (runtimeKind === "nativeAmbient") {
    return false;
  }

  const entityType = String(rule.entityType || "").trim().toLowerCase();
  return entityType === ENTITY_TYPE.NPC || entityType === ENTITY_TYPE.CONCORD;
}

function isCombatDormantControllerRecord(controllerRecord) {
  if (!controllerRecord || typeof controllerRecord !== "object") {
    return false;
  }

  const runtimeKind = String(controllerRecord.runtimeKind || "").trim();
  const entityType = String(controllerRecord.entityType || "").trim().toLowerCase();
  const startupRuleID = String(controllerRecord.startupRuleID || "").trim();
  const operatorKind = String(controllerRecord.operatorKind || "").trim();
  // LU promotion changes runtimeKind to nativeCombat but retains operatorKind.
  // LU must capture the hull and fit and clear its flight IDs itself; generic
  // removal would be mistaken for a physical casualty by its loss ledger.
  // Industrial hirelings and the alliance AI have their own observer-driven
  // physical/virtual lifecycle. Treating them as generic dormant combat NPCs
  // lets anchor relevance dematerialize a miner as soon as it lands at a belt
  // that is not on the observer's current grid. The owning runtime then
  // mistakes the missing controller for a destroyed hull: the hireling runtime
  // moves the contract to standby, and the alliance AI books the wing's three
  // miners as combat losses within seconds of every spawn, leaving a fleet
  // record that claims to be on a belt while its only tracked hull is the
  // hauler parked 3 AU off-grid.
  if (EXTERNALLY_MANAGED_OPERATOR_KINDS.has(operatorKind)) {
    return false;
  }
  return (
    runtimeKind === "nativeCombat" &&
    (entityType === ENTITY_TYPE.NPC || entityType === ENTITY_TYPE.CONCORD) &&
    (startupRuleID !== "" || operatorKind !== "")
  );
}

function listCombatDormancyControllerRecordsForSystem(systemID) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  if (!normalizedSystemID) {
    return [];
  }
  return nativeNpcStore
    .listNativeControllersForSystem(normalizedSystemID)
    .filter((controllerRecord) => isCombatDormantControllerRecord(controllerRecord));
}

function hasActiveLocks(scene, entity) {
  if (scene) {
    try {
      if (getNpcCombatPort(scene).targets(entity).length > 0) {
        return true;
      }
    } catch (error) {
      // ignored: fall through to direct map checks.
    }
  }
  return Boolean(
    entity &&
      entity.lockedTargets instanceof Map &&
      entity.lockedTargets.size > 0,
  );
}

function hasPendingLocks(scene, entity) {
  if (scene) {
    try {
      if (getNpcCombatPort(scene).pendingLocks(entity).length > 0) {
        return true;
      }
    } catch (error) {
      // ignored: fall through to direct map checks.
    }
  }
  return Boolean(
    entity &&
      entity.pendingTargetLocks instanceof Map &&
      entity.pendingTargetLocks.size > 0,
  );
}

function hasRecentAggression(controller, nowMs) {
  const lastAggressedAtMs = toFiniteNumber(
    controller && controller.lastAggressedAtMs,
    0,
  );
  if (lastAggressedAtMs <= 0) {
    return false;
  }
  return (nowMs - lastAggressedAtMs) < NPC_COMBAT_DORMANCY_RECENT_AGGRESSION_GRACE_MS;
}

function isStableDormancyHomeState(scene, entity, controller) {
  if (!scene || !entity || !controller) {
    return false;
  }

  if (controller.returningHome === true) {
    return false;
  }

  const motion = getNpcCombatPort(scene).movement(entity);
  const behaviorProfile = resolveBehaviorProfile(controller);
  const anchorID = toPositiveInt(controller.anchorID, 0);
  const targetEntityID = toPositiveInt(motion.targetEntityID, 0);
  if (
    behaviorProfile.idleAnchorOrbit === true &&
    anchorID > 0 &&
    motion.mode === "ORBIT" &&
    targetEntityID === anchorID
  ) {
    return true;
  }

  const homePosition = controller.homePosition;
  if (homePosition) {
    const homeArrivalMeters = Math.max(
      250,
      toFiniteNumber(behaviorProfile.homeArrivalMeters, 1_500),
    );
    if (distance(entity.position, homePosition) <= homeArrivalMeters) {
      return true;
    }
  }

  return (
    motion.mode === "STOP" &&
    magnitude(motion.velocity) <= 1
  );
}

function canDematerializeDormantCombatController(scene, controller, entity, options = {}) {
  if (!scene || !controller || !entity) {
    return false;
  }
  if (!isCombatDormantControllerRecord(controller)) {
    return false;
  }
  const port = getNpcCombatPort(scene);
  const ignoreSceneSessionCount = options.ignoreSceneSessionCount === true;
  // `null` is a scene that does not track sessions at all. That is not "nobody
  // is watching": it is a scene this cannot answer for, and dematerializing a
  // hull out from under a pilot is the failure that matters here.
  const sessionCount = port.sessionCount();
  if (
    sessionCount === null ||
    (!ignoreSceneSessionCount && sessionCount > 0)
  ) {
    return false;
  }
  if (controller.manualOrder) {
    return false;
  }
  if (toPositiveInt(controller.currentTargetID, 0) > 0) {
    return false;
  }
  const motion = port.movement(entity);
  if (motion.pendingDock) {
    return false;
  }
  // Not while it warps in: the warp is the Ball's own (EntityWarpIn sets
  // mode WARP and its effectStamp at once).
  if (isWarping(entity)) {
    return false;
  }
  if (port.hasEffects(entity)) {
    return false;
  }
  if (hasActiveLocks(scene, entity) || hasPendingLocks(scene, entity)) {
    return false;
  }

  const nowMs = toFiniteNumber(options.nowMs, port.simTime());
  if (hasRecentAggression(controller, nowMs)) {
    return false;
  }

  return isStableDormancyHomeState(scene, entity, controller);
}

function materializeDormantCombatControllersForScene(scene, options = {}) {
  if (!scene) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }

  const port = getNpcCombatPort(scene);
  const materialized = [];
  for (const controllerRecord of listCombatDormancyControllerRecordsForSystem(port.systemID())) {
    const entityID = toPositiveInt(controllerRecord && controllerRecord.entityID, 0);
    if (!entityID) {
      continue;
    }
    if (port.entity(entityID) || getControllerByEntityID(entityID)) {
      continue;
    }

    const materializeResult = getNativeNpcService().materializeStoredNativeController(
      scene,
      entityID,
      {
        broadcast: options.broadcast === true,
        excludedSession: options.excludedSession || null,
      },
    );
    if (!materializeResult.success || !materializeResult.data) {
      return materializeResult;
    }
    if (materializeResult.data.prunedInvalidStoredController === true) {
      continue;
    }

    materialized.push({
      entityID,
      startupRuleID: String(controllerRecord.startupRuleID || "").trim() || null,
      operatorKind: String(controllerRecord.operatorKind || "").trim() || null,
      anchorID: toPositiveInt(controllerRecord.anchorID, 0),
      entityType: String(controllerRecord.entityType || "").trim().toLowerCase() || null,
    });
  }

  if (materialized.length > 0 && options.catchUpBehavior !== false) {
    const nowMs = toFiniteNumber(options.nowMs, port.simTime());
    tickControllersByEntityID(
      scene,
      materialized.map((entry) => entry.entityID),
      nowMs,
    );
  }

  return {
    success: true,
    data: {
      materialized,
      materializedCount: materialized.length,
    },
  };
}

function dematerializeDormantCombatControllersForScene(scene, options = {}) {
  if (!scene) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }

  const port = getNpcCombatPort(scene);
  const nowMs = toFiniteNumber(options.nowMs, port.simTime());
  const dematerialized = [];
  const skipped = [];

  for (const controller of listControllersBySystem(port.systemID())) {
    const entityID = toPositiveInt(controller && controller.entityID, 0);
    if (!entityID || !isCombatDormantControllerRecord(controller)) {
      continue;
    }
    const entity = port.entity(entityID);
    if (!entity) {
      continue;
    }

    if (!canDematerializeDormantCombatController(scene, controller, entity, { nowMs })) {
      skipped.push({
        entityID,
        startupRuleID: String(controller.startupRuleID || "").trim() || null,
        operatorKind: String(controller.operatorKind || "").trim() || null,
      });
      continue;
    }

    const dematerializeResult = getNativeNpcService().dematerializeNativeController(
      controller,
      {
        broadcast: options.broadcast === true,
        persistState: options.persistState !== false,
        reason: "combat-dormancy",
      },
    );
    if (!dematerializeResult.success) {
      return dematerializeResult;
    }

    dematerialized.push({
      entityID,
      startupRuleID: String(controller.startupRuleID || "").trim() || null,
      operatorKind: String(controller.operatorKind || "").trim() || null,
      anchorID: toPositiveInt(controller.anchorID, 0),
      entityType: String(controller.entityType || "").trim().toLowerCase() || null,
    });
  }

  return {
    success: true,
    data: {
      dematerialized,
      dematerializedCount: dematerialized.length,
      skipped,
      skippedCount: skipped.length,
    },
  };
}

module.exports = {
  NPC_COMBAT_DORMANCY_RECENT_AGGRESSION_GRACE_MS,
  EXTERNALLY_MANAGED_OPERATOR_KINDS,
  isCombatDormancyEnabled,
  isCombatStartupRuleDormancyEligible,
  isCombatDormantControllerRecord,
  listCombatDormancyControllerRecordsForSystem,
  canDematerializeDormantCombatController,
  materializeDormantCombatControllersForScene,
  dematerializeDormantCombatControllersForScene,
};
