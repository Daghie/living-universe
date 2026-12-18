"use strict";

module.exports = {
  applyAssistanceCycleRuntimeSnapshot,
  applyCommandBurstCycleRuntimeSnapshot,
  applyHostileCycleRuntimeSnapshot,
  applyJammerCycleRuntimeSnapshot,
  applySalvagerCycleRuntimeSnapshot,
  refreshEffectRuntimeAttributesForOverloadChange,
  rescheduleActiveModuleEffectAtBoundary,
  resolveAssistanceCycleRuntimeSnapshot,
  resolveCommandBurstCycleRuntimeSnapshot,
  resolveHostileCycleRuntimeSnapshot,
  resolveJammerCycleRuntimeSnapshot,
  resolveSalvagerCycleRuntimeSnapshot,
};

const runtimeEntryDirname = require("path").resolve(__dirname, "..");
const path = require("path");
const {
  getFittedModuleItems,
  listFittedItemsForLocation,
  buildSlimModuleTuples,
  buildCharacterTargetingState,
  buildChargeTupleItemID,
  buildShipResourceState,
  SLOT_FAMILY_FLAGS,
  getAttributeIDByNames,
  getEffectIDByNames,
  getTypeDogmaAttributes,
  getTypeDogmaEffects,
  getTypeEffectRecords,
  getPassiveModifierEffectRecords,
  getTypeAttributeValue,
  getEffectTypeRecord,
  getRequiredSkillRequirements,
  getLoadedChargeByFlag,
  isChargeCompatibleWithModule,
  isModuleOnline,
  isStructureDogmaHost,
  resolveDogmaSkillMapForHost,
  appendDirectModifierEntries,
  buildEffectiveItemAttributeMap,
} = require(path.join(runtimeEntryDirname, "../services/fitting/liveFittingState"));
const commandBurstRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/commandBurstRuntime",
));
const {
  collectNumericModuleAttributeDiffs,
  resolveModuleSnapshotDirectModifierEntries,
} = require(path.join(
  runtimeEntryDirname,
  "./modules/moduleAttributeDiff",
));
const assistanceModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/assistanceModuleRuntime",
));
const hostileModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/hostileModuleRuntime",
));
const jammerModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/jammerModuleRuntime",
));
const salvagerRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/salvagerRuntime",
));
const {
  getEntityRuntimeActiveModuleContexts,
  getEntityRuntimeFittedItems,
  getEntityRuntimeLoadedCharge,
  getEntityRuntimeShipItem,
  getEntityRuntimeSkillMap,
  getShipEntityInventoryCharacterID,
} = require("./entityDogmaView");
const {
  buildAssistanceModuleRuntimeCallbacks,
  buildHostileModuleRuntimeCallbacks,
  buildJammerModuleRuntimeCallbacks,
  buildLocalCycleRuntimeCallbacks,
  buildSalvagerRuntimeCallbacks,
} = require("./moduleRuntimeCallbacks");
const {
  toFiniteNumber,
  toInt,
} = require("../../common/numbers");
const {
  collectEntityWormholeLocationModifierSources,
} = require("./activeShipModifiers");
const {
  isReadyForDestiny,
} = require("./destinyDeliveryEligibility");
const {
  isPropulsionModuleEffectState,
  getPropulsionModuleRuntimeAttributes,
} = require("./propulsionModule");
const {
  getGenericModuleRuntimeAttributes,
} = require("./moduleAttributes");
const {
  resolveActiveModuleEffectRecord,
} = require("./shipCloak");
const {
  isSnapshotWeaponFamily,
} = require("./weaponSnapshot");
const {
  buildWeaponSnapshotForEntity,
} = require("./weaponSnapshot");
const {
  prepareLocalCycleActivation,
} = require(path.join(runtimeEntryDirname, "./modules/localCycleRuntime"));

function resolveAssistanceCycleRuntimeSnapshot(
  scene,
  entity,
  moduleItem,
  effectState,
  nowMs,
) {
  const shipItem = getEntityRuntimeShipItem(entity);
  const effectRecord =
    effectState && effectState.effectRecord
      ? effectState.effectRecord
      : getEffectTypeRecord(effectState && effectState.effectID);
  if (!scene || !entity || !moduleItem || !shipItem || !effectRecord) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  return assistanceModuleRuntime.resolveAssistanceModuleActivation({
    scene,
    entity,
    moduleItem,
    effectRecord,
    chargeItem: getEntityRuntimeLoadedCharge(entity, moduleItem),
    shipItem,
    skillMap: getEntityRuntimeSkillMap(entity),
    fittedItems: getEntityRuntimeFittedItems(entity),
    activeModuleContexts: getEntityRuntimeActiveModuleContexts(entity, {
      excludeModuleID: moduleItem.itemID,
      includeOverloadModuleID: moduleItem.itemID,
    }),
    additionalDirectModifierEntries:
      resolveModuleSnapshotDirectModifierEntries(entity, moduleItem, {
        nowMs,
        collectModifierEntriesForItem:
          commandBurstRuntime.collectModifierEntriesForItem,
      }),
    options: {
      targetID: effectState && effectState.targetID,
    },
    callbacks: buildAssistanceModuleRuntimeCallbacks(scene),
  });
}

function applyAssistanceCycleRuntimeSnapshot(effectState, snapshotData) {
  if (!effectState || !snapshotData) {
    return false;
  }

  const runtimeAttrs = snapshotData.runtimeAttrs || null;
  const statePatch = snapshotData.effectStatePatch || null;
  if (!runtimeAttrs || !statePatch) {
    return false;
  }

  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.genericAttributeOverrides =
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
      ? { ...runtimeAttrs.attributeOverrides }
      : null;

  // Preserve the caller's finite repeat/deactivation lifecycle while replacing
  // all assistance values that should take effect on the next cycle.
  for (const [key, value] of Object.entries(statePatch)) {
    if (key !== "repeat") {
      effectState[key] = value;
    }
  }
  return true;
}

// A burst reads its warfare buff values afresh at each cycle, so a module
// started before an Industrial Core (or any other bonus) pulses at the new
// strength on its next cycle, as on TQ, instead of keeping the activation value.
function resolveCommandBurstCycleRuntimeSnapshot(
  scene,
  entity,
  moduleItem,
  effectState,
  nowMs,
) {
  const shipItem = getEntityRuntimeShipItem(entity);
  const effectRecord =
    effectState && effectState.effectRecord
      ? effectState.effectRecord
      : getEffectTypeRecord(effectState && effectState.effectID);
  if (!scene || !entity || !moduleItem || !shipItem || !effectRecord) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  const carriesOwnBuffs = effectState.commandBurstCarriesOwnBuffs === true;
  const result = commandBurstRuntime.resolveCommandBurstActivation({
    characterID: toInt(
      entity.session && (entity.session.characterID || entity.session.charid),
      toInt(entity.characterID ?? entity.pilotCharacterID, 0),
    ),
    effectRecord,
    moduleItem,
    chargeItem: carriesOwnBuffs
      ? null
      : getEntityRuntimeLoadedCharge(entity, moduleItem),
    shipItem,
    skillMap: getEntityRuntimeSkillMap(entity),
    fittedItems: getEntityRuntimeFittedItems(entity),
    activeModuleContexts: getEntityRuntimeActiveModuleContexts(entity, {
      excludeModuleID: moduleItem.itemID,
      includeOverloadModuleID: moduleItem.itemID,
    }),
  });
  if (result && result.success !== true && result.errorMsg === "NO_AMMO") {
    // The pulse itself reports an empty module as out of ammo.
    return { ...result, stopReason: "ammo" };
  }
  return result;
}

function applyCommandBurstCycleRuntimeSnapshot(effectState, snapshotData) {
  if (!effectState || !snapshotData) {
    return false;
  }

  const runtimeAttrs = snapshotData.runtimeAttrs || null;
  const statePatch = snapshotData.effectStatePatch || null;
  if (!runtimeAttrs || !statePatch) {
    return false;
  }

  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.genericAttributeOverrides =
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
      ? { ...runtimeAttrs.attributeOverrides }
      : null;

  for (const [key, value] of Object.entries(statePatch)) {
    if (key !== "repeat") {
      effectState[key] = value;
    }
  }
  return true;
}

function resolveJammerCycleRuntimeSnapshot(
  scene,
  entity,
  moduleItem,
  effectState,
  nowMs,
) {
  const shipItem = getEntityRuntimeShipItem(entity);
  const effectRecord =
    effectState && effectState.effectRecord
      ? effectState.effectRecord
      : getEffectTypeRecord(effectState && effectState.effectID);
  if (!scene || !entity || !moduleItem || !shipItem || !effectRecord) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  return jammerModuleRuntime.resolveJammerModuleActivation({
    scene,
    entity,
    moduleItem,
    effectRecord,
    chargeItem: getEntityRuntimeLoadedCharge(entity, moduleItem),
    shipItem,
    skillMap: getEntityRuntimeSkillMap(entity),
    fittedItems: getEntityRuntimeFittedItems(entity),
    activeModuleContexts: getEntityRuntimeActiveModuleContexts(entity, {
      excludeModuleID: moduleItem.itemID,
      includeOverloadModuleID: moduleItem.itemID,
    }),
    additionalDirectModifierEntries:
      resolveModuleSnapshotDirectModifierEntries(entity, moduleItem, {
        nowMs,
        collectModifierEntriesForItem:
          commandBurstRuntime.collectModifierEntriesForItem,
      }),
    options: {
      targetID: effectState && effectState.targetID,
    },
    callbacks: buildJammerModuleRuntimeCallbacks(scene),
  });
}

function applyJammerCycleRuntimeSnapshot(effectState, snapshotData) {
  if (!effectState || !snapshotData) {
    return false;
  }

  const runtimeAttrs = snapshotData.runtimeAttrs || null;
  const statePatch = snapshotData.effectStatePatch || null;
  if (!runtimeAttrs || !statePatch) {
    return false;
  }

  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.genericAttributeOverrides =
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
      ? { ...runtimeAttrs.attributeOverrides }
      : null;

  // Keep the caller's finite repeat/deactivation lifecycle while adopting the
  // authoritative ECM envelope and racial strengths at the next cycle.
  for (const [key, value] of Object.entries(statePatch)) {
    if (key !== "repeat") {
      effectState[key] = value;
    }
  }
  return true;
}

function resolveSalvagerCycleRuntimeSnapshot(
  scene,
  entity,
  moduleItem,
  effectState,
  nowMs,
) {
  const shipItem = getEntityRuntimeShipItem(entity);
  const effectRecord =
    effectState && effectState.effectRecord
      ? effectState.effectRecord
      : getEffectTypeRecord(effectState && effectState.effectID);
  if (!scene || !entity || !moduleItem || !shipItem || !effectRecord) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  return salvagerRuntime.resolveSalvagerActivation({
    scene,
    entity,
    moduleItem,
    effectRecord,
    chargeItem: getEntityRuntimeLoadedCharge(entity, moduleItem),
    shipItem,
    skillMap: getEntityRuntimeSkillMap(entity),
    fittedItems: getEntityRuntimeFittedItems(entity),
    activeModuleContexts: getEntityRuntimeActiveModuleContexts(entity, {
      excludeModuleID: moduleItem.itemID,
      includeOverloadModuleID: moduleItem.itemID,
    }),
    additionalDirectModifierEntries:
      resolveModuleSnapshotDirectModifierEntries(entity, moduleItem, {
        nowMs,
        collectModifierEntriesForItem:
          commandBurstRuntime.collectModifierEntriesForItem,
      }),
    options: {
      targetID: effectState && effectState.targetID,
    },
    callbacks: buildSalvagerRuntimeCallbacks(scene),
  });
}

function applySalvagerCycleRuntimeSnapshot(effectState, snapshotData) {
  if (!effectState || !snapshotData) {
    return false;
  }

  const runtimeAttrs = snapshotData.runtimeAttrs || null;
  const statePatch = snapshotData.effectStatePatch || null;
  if (!runtimeAttrs || !statePatch) {
    return false;
  }

  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.genericAttributeOverrides =
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
      ? { ...runtimeAttrs.attributeOverrides }
      : null;

  for (const [key, value] of Object.entries(statePatch)) {
    if (key !== "repeat") {
      effectState[key] = value;
    }
  }
  return true;
}

function resolveHostileCycleRuntimeSnapshot(
  scene,
  entity,
  moduleItem,
  effectState,
  nowMs,
) {
  const shipItem = getEntityRuntimeShipItem(entity);
  const effectRecord =
    effectState && effectState.effectRecord
      ? effectState.effectRecord
      : getEffectTypeRecord(effectState && effectState.effectID);
  if (!scene || !entity || !moduleItem || !shipItem || !effectRecord) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  return hostileModuleRuntime.resolveHostileModuleActivation({
    scene,
    entity,
    moduleItem,
    effectRecord,
    chargeItem: getEntityRuntimeLoadedCharge(entity, moduleItem),
    shipItem,
    skillMap: getEntityRuntimeSkillMap(entity),
    fittedItems: getEntityRuntimeFittedItems(entity),
    activeModuleContexts: getEntityRuntimeActiveModuleContexts(entity, {
      excludeModuleID: moduleItem.itemID,
      includeOverloadModuleID: moduleItem.itemID,
    }),
    additionalDirectModifierEntries:
      resolveModuleSnapshotDirectModifierEntries(entity, moduleItem, {
        nowMs,
        collectModifierEntriesForItem:
          commandBurstRuntime.collectModifierEntriesForItem,
      }),
    options: {
      targetID: effectState && effectState.targetID,
    },
    callbacks: buildHostileModuleRuntimeCallbacks(scene),
  });
}

function applyHostileCycleRuntimeSnapshot(effectState, snapshotData) {
  if (!effectState || !snapshotData) {
    return false;
  }

  const runtimeAttrs = snapshotData.runtimeAttrs || null;
  const statePatch = snapshotData.effectStatePatch || null;
  if (!runtimeAttrs || !statePatch) {
    return false;
  }

  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.genericAttributeOverrides =
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
      ? { ...runtimeAttrs.attributeOverrides }
      : null;

  // Keep the existing lifecycle/deactivation request while adopting the
  // authoritative range, strength, falloff, and target modifiers for the next
  // hostile cycle.
  for (const [key, value] of Object.entries(statePatch)) {
    if (key !== "repeat") {
      effectState[key] = value;
    }
  }
  return true;
}

function applyRefreshedRuntimeAttributes(effectState, runtimeAttrs) {
  if (!effectState || !runtimeAttrs) {
    return false;
  }
  effectState.durationMs = Math.max(
    1,
    toFiniteNumber(runtimeAttrs.durationMs, effectState.durationMs),
  );
  effectState.durationAttributeID = Math.max(
    0,
    toInt(runtimeAttrs.durationAttributeID, effectState.durationAttributeID),
  );
  effectState.capNeed = Math.max(
    0,
    toFiniteNumber(runtimeAttrs.capNeed, effectState.capNeed),
  );
  effectState.reactivationDelayMs = Math.max(
    0,
    toFiniteNumber(
      runtimeAttrs.reactivationDelayMs,
      effectState.reactivationDelayMs,
    ),
  );
  if (
    runtimeAttrs.attributeOverrides &&
    typeof runtimeAttrs.attributeOverrides === "object"
  ) {
    effectState.genericAttributeOverrides = {
      ...runtimeAttrs.attributeOverrides,
    };
  }
  return true;
}

function rescheduleActiveModuleEffectAtBoundary(effectState, cycleBoundaryMs) {
  if (!effectState) {
    return false;
  }
  effectState.startedAtMs = cycleBoundaryMs;
  effectState.nextCycleAtMs =
    cycleBoundaryMs + Math.max(1, toFiniteNumber(effectState.durationMs, 1000));
  return true;
}

// Active effects snapshot their cycle attributes. Apply an overload toggle at
// the next completed-cycle boundary, then let the shared scheduler reschedule
// from the refreshed duration.
function refreshEffectRuntimeAttributesForOverloadChange(
  scene,
  entity,
  moduleItem,
  effectState,
  ownerSession = null,
) {
  const moduleID = toInt(effectState && effectState.moduleID, 0);
  if (!scene || !entity || !effectState || !moduleItem || moduleID <= 0) {
    return false;
  }

  const overloadActive =
    entity.overloadModuleEffects instanceof Map &&
    entity.overloadModuleEffects.has(moduleID);
  if ((effectState.overloadAppliedToAttrs === true) === overloadActive) {
    return false;
  }

  // These families own dedicated runtime state which is not safe to rebuild
  // through the generic activation resolvers while already cycling. Heat still
  // applies; only their activation-time attributes remain snapshotted.
  if (
    effectState.microJumpDriveEffect === true ||
    effectState.tractorBeamEffect === true ||
    effectState.salvagerEffect === true ||
    effectState.commandBurstEffect === true ||
    effectState.miningEffect === true ||
    effectState.cynosuralGeneration === true ||
    effectState.cloakModuleEffect === true ||
    effectState.smartbombEffect === true ||
    effectState.pointDefenseEffect === true ||
    effectState.assistanceModuleEffect === true ||
    effectState.superweaponEffect === true
  ) {
    effectState.overloadAppliedToAttrs = overloadActive;
    return false;
  }

  const characterID = getShipEntityInventoryCharacterID(
    entity,
    toInt(ownerSession && ownerSession.characterID, 0),
  );
  const skillMap = getEntityRuntimeSkillMap(entity);
  const activeModuleContexts = getEntityRuntimeActiveModuleContexts(entity, {
    excludeModuleID: moduleID,
    includeOverloadModuleID: moduleID,
  });

  if (isPropulsionModuleEffectState(effectState)) {
    const runtimeAttrs = getPropulsionModuleRuntimeAttributes(
      characterID,
      moduleItem,
      {
        skillMap,
        activeModuleContexts,
      },
    );
    if (!runtimeAttrs) {
      return false;
    }
    effectState.durationMs = runtimeAttrs.durationMs;
    effectState.capNeed = runtimeAttrs.capNeed;
    effectState.speedFactor = runtimeAttrs.speedFactor;
    effectState.speedBoostFactor = runtimeAttrs.speedBoostFactor;
    effectState.massAddition = runtimeAttrs.massAddition;
    effectState.signatureRadiusBonus = runtimeAttrs.signatureRadiusBonus;
    effectState.reactivationDelayMs = runtimeAttrs.reactivationDelayMs;
    effectState.overloadAppliedToAttrs = overloadActive;
    if (
      ownerSession &&
      isReadyForDestiny(ownerSession) &&
      typeof scene.refreshSessionShipDerivedState === "function"
    ) {
      scene.refreshSessionShipDerivedState(ownerSession, {
        broadcast: true,
      });
    } else if (typeof scene.refreshShipEntityDerivedState === "function") {
      scene.refreshShipEntityDerivedState(entity, {
        session: ownerSession || entity.session || null,
      });
    }
    return true;
  }

  const shipItem = getEntityRuntimeShipItem(entity);
  if (!shipItem) {
    return false;
  }
  const fittedItems = getEntityRuntimeFittedItems(entity);
  const chargeItem = getEntityRuntimeLoadedCharge(entity, moduleItem);
  const effectRecord = resolveActiveModuleEffectRecord(effectState);
  let weaponSnapshot = null;
  if (isSnapshotWeaponFamily(effectState.weaponFamily)) {
    weaponSnapshot = buildWeaponSnapshotForEntity(
      entity,
      moduleItem,
      chargeItem,
      {
        shipItem,
        skillMap,
        fittedItems,
        activeModuleContexts,
      },
    );
    if (!weaponSnapshot) {
      return false;
    }
  }

  let runtimeAttrs = getGenericModuleRuntimeAttributes(
    characterID,
    shipItem,
    moduleItem,
    chargeItem,
    weaponSnapshot,
    {
      skillMap,
      fittedItems,
      activeModuleContexts,
      additionalLocationModifierSources: isStructureDogmaHost(shipItem)
        ? []
        : collectEntityWormholeLocationModifierSources(entity),
    },
  );
  if (!runtimeAttrs) {
    return false;
  }

  if (effectState.localCycleEffect === true && effectRecord) {
    const localCycleActivation = prepareLocalCycleActivation({
      entity,
      shipItem,
      moduleItem,
      effectRecord,
      chargeItem,
      callbacks: buildLocalCycleRuntimeCallbacks(
        toInt(ownerSession && ownerSession.characterID, 0),
      ),
      baseRuntimeAttributes: runtimeAttrs,
    });
    if (
      localCycleActivation.matched === true &&
      localCycleActivation.success === true
    ) {
      if (localCycleActivation.runtimeAttributes) {
        runtimeAttrs = {
          ...runtimeAttrs,
          ...localCycleActivation.runtimeAttributes,
          attributeOverrides: runtimeAttrs.attributeOverrides || null,
        };
      }
      if (
        localCycleActivation.effectStatePatch &&
        typeof localCycleActivation.effectStatePatch === "object"
      ) {
        Object.assign(effectState, localCycleActivation.effectStatePatch);
      }
    }
  }

  if (effectState.hostileModuleEffect === true && effectRecord) {
    const hostileActivation = hostileModuleRuntime.resolveHostileModuleActivation({
      scene,
      entity,
      moduleItem,
      effectRecord,
      chargeItem,
      shipItem,
      skillMap,
      fittedItems,
      activeModuleContexts,
      options: {
        targetID: toInt(effectState.targetID, 0),
      },
      callbacks: buildHostileModuleRuntimeCallbacks(scene),
    });
    if (
      hostileActivation &&
      hostileActivation.matched === true &&
      hostileActivation.success === true &&
      hostileActivation.data
    ) {
      runtimeAttrs = hostileActivation.data.runtimeAttrs || runtimeAttrs;
      if (
        hostileActivation.data.effectStatePatch &&
        typeof hostileActivation.data.effectStatePatch === "object"
      ) {
        Object.assign(effectState, hostileActivation.data.effectStatePatch);
      }
    }
  }

  if (
    (
      effectState.jammerModuleEffect === true ||
      effectState.jammerBurstEffect === true
    ) &&
    effectRecord
  ) {
    const jammerActivation = jammerModuleRuntime.resolveJammerModuleActivation({
      scene,
      entity,
      moduleItem,
      effectRecord,
      chargeItem,
      shipItem,
      skillMap,
      fittedItems,
      activeModuleContexts,
      options: {
        targetID: toInt(effectState.targetID, 0),
      },
      callbacks: buildJammerModuleRuntimeCallbacks(scene),
    });
    if (
      jammerActivation &&
      jammerActivation.matched === true &&
      jammerActivation.success === true &&
      jammerActivation.data
    ) {
      runtimeAttrs = jammerActivation.data.runtimeAttrs || runtimeAttrs;
      if (
        jammerActivation.data.effectStatePatch &&
        typeof jammerActivation.data.effectStatePatch === "object"
      ) {
        Object.assign(effectState, jammerActivation.data.effectStatePatch);
      }
    }
  }

  applyRefreshedRuntimeAttributes(effectState, runtimeAttrs);
  effectState.overloadAppliedToAttrs = overloadActive;

  if (effectState.affectsShipDerivedState === true) {
    if (
      ownerSession &&
      isReadyForDestiny(ownerSession) &&
      typeof scene.refreshSessionShipDerivedState === "function"
    ) {
      scene.refreshSessionShipDerivedState(ownerSession, {
        broadcast: true,
        notifyGenericModuleAttributes: true,
      });
    } else if (typeof scene.refreshShipEntityDerivedState === "function") {
      scene.refreshShipEntityDerivedState(entity, {
        session: ownerSession || entity.session || null,
      });
    }
  }
  return true;
}
