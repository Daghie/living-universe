"use strict";

const { cloneValue: walkCloneValue } = require("../../common/clone");
const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
const spaceRuntime = require(path.join(__dirname, "../runtime"));
const worldData = require(path.join(__dirname, "../worldData"));
const spatialTrace = require(path.join(__dirname, "../../network/spatialTrace"));
const {
  ITEM_FLAGS,
  createSpaceItemForOwner,
  getItemMetadata,
  removeInventoryItem,
} = require(path.join(__dirname, "../../services/inventory/itemStore"));
const itemCustody = require(path.join(
  __dirname,
  "../../services/inventory/itemCustody",
));
const {
  getSpaceDebrisLifetimeMs,
} = require(path.join(__dirname, "../../services/inventory/spaceDebrisState"));
const {
  resolveItemByName,
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../services/inventory/itemTypeRegistry"));
const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  getNpcLootTable,
} = require(path.join(__dirname, "./npcData"));
const {
  rollNpcLootEntries,
} = require(path.join(__dirname, "./npcLoot"));
const {
  getControllerByEntityID,
  unregisterController,
} = require(path.join(__dirname, "./npcRegistry"));
const nativeNpcStore = require(path.join(__dirname, "./nativeNpcStore"));
const {
  buildDunRotationFromDirection,
  resolveEntityWreckType,
} = require(path.join(__dirname, "../wreckUtils"));
const {
  buildChildEntityScopeMetadata,
  canEntitiesInteractLocally,
  resolveEntityInteractionScope,
} = require(path.join(__dirname, "../destiny/identity/interactionScope"));
const {
  LOOT_CUSTOM_INFO_KEY,
  LOOT_RIGHTS_SNAPSHOT_VERSION,
  buildSpaceLootRightsSnapshot,
} = require(path.join(
  __dirname,
  "../../services/_shared/spaceLootEntitlement",
));
const {
  getNpcEntityMissileWeaponSource,
} = require(path.join(__dirname, "./npcEquipment"));
const {
  isDestructibleNpcSentry,
  resolveNpcSentryAmmoNames,
  rollNpcSentryAmmoDrop,
} = require(path.join(__dirname, "./npcSentryPolicy"));
const DESTRUCTION_EFFECT_EXPLOSION = 3;
const NPC_SENTRY_AMMO_CONTAINER_TYPE_NAME = "Cargo Container";

// CCP's rule, and the number every killboard is calibrated against: each fitted
// module either survives into the wreck or burns with the hull, on an even coin.
const FITTED_MODULE_DROP_CHANCE = 0.5;
const { resolveRatLootChanceMultiplier, scaleChance } = require("./ratLootChance");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function cloneVector(vector, fallback = { x: 0, y: 0, z: 0 }) {
  return {
    x: toFiniteNumber(vector && vector.x, fallback.x),
    y: toFiniteNumber(vector && vector.y, fallback.y),
    z: toFiniteNumber(vector && vector.z, fallback.z),
  };
}

function hasExplicitOption(options, key) {
  return Boolean(
    options && Object.prototype.hasOwnProperty.call(options, key)
  );
}

function buildNativeRecordSceneDescriptor(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const sceneKey = String(record.sceneKey || "").trim();
  const sceneKind = String(record.sceneKind || "").trim().toLowerCase();
  const hasAbyssalSceneSignal = Boolean(
    sceneKind === "abyssal" || sceneKey.startsWith("abyssal-run:")
  );
  if (hasAbyssalSceneSignal) {
    return spaceRuntime.normalizeSceneDescriptor({
      sceneKind: "abyssal",
      sceneKey: sceneKey || undefined,
      instanceID: toPositiveInt(
        record.instanceID,
        toPositiveInt(
          record.abyssalRunID,
          toPositiveInt(
            record.evejsAbyssalInstanceID,
            toPositiveInt(record.evejsAbyssalPocketInstanceID, 0),
          ),
        ),
      ),
      locationID: toPositiveInt(
        record.locationID,
        toPositiveInt(record.systemID, 0),
      ),
      sourceSolarSystemID: toPositiveInt(record.sourceSolarSystemID, 0),
    });
  }

  const systemID = toPositiveInt(
    record.systemID,
    toPositiveInt(record.locationID, 0),
  );
  if (systemID <= 0) {
    return null;
  }
  return spaceRuntime.normalizeSceneDescriptor({
    sceneKind: "solarSystem",
    sceneKey: sceneKey || undefined,
    solarSystemID: systemID,
    locationID: systemID,
  });
}

function resolveNativeWreckScene(wreckRecord, options = {}) {
  const recordDescriptor = buildNativeRecordSceneDescriptor(wreckRecord);
  const resolveDescriptorScene = (rawDescriptor) => {
    const descriptor = spaceRuntime.normalizeSceneDescriptor(rawDescriptor);
    if (!descriptor) {
      return null;
    }
    if (
      recordDescriptor &&
      descriptor.sceneKey !== recordDescriptor.sceneKey
    ) {
      return null;
    }
    const existing = spaceRuntime.getSceneByDescriptor(descriptor);
    if (existing) {
      return existing;
    }
    // Private scenes are lifecycle-owned by the active Abyssal run. A wreck
    // record must never recreate an orphaned run scene on its own.
    return descriptor.sceneKind === "abyssal"
      ? null
      : spaceRuntime.ensureScene(descriptor);
  };

  if (hasExplicitOption(options, "scene")) {
    const scene = options.scene;
    if (!scene || !scene.sceneDescriptor) {
      return null;
    }
    return resolveDescriptorScene(scene.sceneDescriptor) === scene
      ? scene
      : null;
  }
  if (hasExplicitOption(options, "sceneDescriptor")) {
    return resolveDescriptorScene(options.sceneDescriptor);
  }
  if (recordDescriptor) {
    return resolveDescriptorScene(recordDescriptor);
  }
  return null;
}

function resolveNativeNpcDestructionScene(systemID, shipEntity, options = {}) {
  const entityID = toPositiveInt(shipEntity && shipEntity.itemID, 0);
  const containsExactEntity = (scene) => Boolean(
    scene &&
    entityID > 0 &&
    typeof scene.getEntityByID === "function" &&
    scene.getEntityByID(entityID) === shipEntity
  );

  if (hasExplicitOption(options, "scene")) {
    return containsExactEntity(options.scene) ? options.scene : null;
  }
  if (hasExplicitOption(options, "sceneDescriptor")) {
    const scene = options.sceneDescriptor
      ? spaceRuntime.getSceneByDescriptor(options.sceneDescriptor)
      : null;
    return containsExactEntity(scene) ? scene : null;
  }

  const entityDescriptor = buildNativeRecordSceneDescriptor(shipEntity);
  if (entityDescriptor) {
    const scene = spaceRuntime.getSceneByDescriptor(entityDescriptor);
    if (containsExactEntity(scene)) {
      return scene;
    }
    if (entityDescriptor.sceneKind === "abyssal") {
      return null;
    }
  }
  const discoveredScene = typeof spaceRuntime.findSceneContainingDynamicEntity === "function"
    ? spaceRuntime.findSceneContainingDynamicEntity(entityID)
    : null;
  if (containsExactEntity(discoveredScene)) {
    return discoveredScene;
  }
  const numericScene = spaceRuntime.ensureScene(toPositiveInt(systemID, 0));
  return containsExactEntity(numericScene) ? numericScene : null;
}

function resolveNativeWreckScopeMetadata(wreckRecord, runtimeEntity = null) {
  const nativeScopeResolution = nativeNpcStore.resolveStoredEntityScopeMetadata(
    runtimeEntity ? [wreckRecord, runtimeEntity] : [wreckRecord],
    { projectAirInstanceToDungeonSite: true },
  );
  if (!nativeScopeResolution.success) {
    return nativeScopeResolution;
  }
  const recordInteractionScope = resolveEntityInteractionScope(wreckRecord);
  const runtimeInteractionScope = runtimeEntity
    ? resolveEntityInteractionScope(runtimeEntity)
    : null;
  if (
    !recordInteractionScope.valid ||
    runtimeInteractionScope && !runtimeInteractionScope.valid ||
    runtimeEntity && !canEntitiesInteractLocally(wreckRecord, runtimeEntity)
  ) {
    return {
      success: false,
      errorMsg: "NPC_PRIVATE_SCOPE_INVALID",
    };
  }
  return {
    success: true,
    errorMsg: null,
    data: {
      metadata: {
        ...nativeScopeResolution.data.metadata,
        ...buildChildEntityScopeMetadata(wreckRecord),
      },
    },
  };
}

function normalizeWreckSingleton(value) {
  if (Number(value) === 2) return 2;
  return value === true || Number(value) === 1;
}

function buildNativeWreckRuntimeEntity(wreckRecord, options = {}) {
  const scopeResolution = resolveNativeWreckScopeMetadata(wreckRecord);
  if (!scopeResolution.success) {
    return null;
  }
  const entityScopeMetadata = scopeResolution.data.metadata;
  const wreckItemRecord = nativeNpcStore.buildNativeWreckInventoryItem(
    wreckRecord && wreckRecord.wreckID,
    { wreckRecord },
  );
  if (!wreckItemRecord) {
    return null;
  }

  const entity = spaceRuntime.buildRuntimeSpaceEntityFromItemRecord(
    wreckItemRecord,
    toPositiveInt(wreckRecord && wreckRecord.systemID, 0),
    toFiniteNumber(options.nowMs, Date.now()),
    { entityScopeMetadata },
  );
  if (!entity) {
    return null;
  }

  entity.persistSpaceState = false;
  entity.lastPersistAt = 0;
  entity.spaceState = cloneValue(wreckItemRecord.spaceState || entity.spaceState || null);
  entity.conditionState = cloneValue(
    wreckItemRecord.conditionState || entity.conditionState || null,
  );
  entity.createdAtMs = toFiniteNumber(wreckRecord && wreckRecord.createdAtMs, 0) || null;
  entity.expiresAtMs = toFiniteNumber(wreckRecord && wreckRecord.expiresAtMs, 0) || null;
  entity.isEmpty =
    nativeNpcStore.listNativeWreckItemsForWreck(
      toPositiveInt(wreckRecord && wreckRecord.wreckID, 0),
    ).length === 0;
  entity.launcherID = toPositiveInt(wreckRecord && wreckRecord.launcherID, 0) || null;
  const sourceTypeID = toPositiveInt(wreckRecord && wreckRecord.sourceTypeID, 0);
  if (sourceTypeID > 0) {
    entity.nameID = [
      "UI/Inflight/WreckNameTypeID",
      {
        WreckTypeID: sourceTypeID,
      },
    ];
  }
  entity.corporationID = toPositiveInt(wreckRecord && wreckRecord.corporationID, 0);
  entity.allianceID = toPositiveInt(wreckRecord && wreckRecord.allianceID, 0);
  entity.warFactionID = toPositiveInt(wreckRecord && wreckRecord.warFactionID, 0);
  entity.securityStatus = toFiniteNumber(wreckRecord && wreckRecord.securityStatus, 0);
  entity.lootRightCorpID = toPositiveInt(
    wreckRecord && wreckRecord.lootRightCorpID,
    toPositiveInt(wreckRecord && wreckRecord.corporationID, 0),
  );
  entity.lootRightsSnapshotVersion = toPositiveInt(
    wreckRecord && wreckRecord.lootRightsSnapshotVersion,
    0,
  );
  entity.lootRightFleetID = toPositiveInt(
    wreckRecord && wreckRecord.lootRightFleetID,
    0,
  ) || null;
  entity.lootAbandoned = Boolean(
    wreckRecord && wreckRecord.lootAbandoned === true,
  );
  entity.dunRotation =
    Array.isArray(wreckRecord && wreckRecord.dunRotation)
      ? cloneValue(wreckRecord.dunRotation)
      : null;
  entity.nativeNpcWreck = true;
  if (typeof spaceRuntime.applyRuntimeEntityScopeMetadata === "function") {
    spaceRuntime.applyRuntimeEntityScopeMetadata(entity, entityScopeMetadata);
  }
  entity.transient = wreckRecord && wreckRecord.transient === true;
  if (wreckRecord && wreckRecord.salvaged === true) {
    entity.kind = "container";
    entity.salvaged = true;
    entity.salvageComplete = true;
  }
  return entity;
}

function buildNativeWreckItemRecord(wreckRecord, itemType, options = {}) {
  const singleton = normalizeWreckSingleton(options.singleton);
  const quantity = singleton ? 1 : Math.max(1, toPositiveInt(options.quantity, 1));
  const metadata = getItemMetadata(itemType && itemType.typeID, itemType && itemType.name);
  const wreckItemIDResult = nativeNpcStore.allocateWreckItemID({
    transient: wreckRecord.transient === true,
  });
  if (!wreckItemIDResult.success || !wreckItemIDResult.data) {
    return wreckItemIDResult;
  }

  return {
    success: true,
    data: {
      wreckItemID: wreckItemIDResult.data,
      wreckID: wreckRecord.wreckID,
      ownerID: wreckRecord.ownerID,
      locationID: wreckRecord.wreckID,
      flagID: ITEM_FLAGS.HANGAR,
      typeID: toPositiveInt(itemType && itemType.typeID, 0),
      groupID: toPositiveInt(metadata && metadata.groupID, 0),
      categoryID: toPositiveInt(metadata && metadata.categoryID, 0),
      itemName: String(itemType && itemType.name || metadata && metadata.name || "Item"),
      quantity,
      singleton,
      customInfo: "",
      moduleState: options.moduleState ? cloneValue(options.moduleState) : null,
      ...(options.blueprintState ? { blueprintState: cloneValue(options.blueprintState) } : {}),
      sourceKind: String(options.sourceKind || "loot"),
      moduleID: toPositiveInt(options.moduleID, 0),
      volume: toFiniteNumber(metadata && metadata.volume, 0),
      transient: wreckRecord.transient === true,
    },
  };
}

function buildNativeLootWreckItems(wreckRecord, lootEntries) {
  const items = [];
  for (const lootEntry of lootEntries) {
    const copyCount = lootEntry.singleton === 2 ? lootEntry.quantity : 1;
    for (let index = 0; index < copyCount; index += 1) {
      const result = buildNativeWreckItemRecord(wreckRecord, lootEntry.itemType, {
        quantity: lootEntry.quantity,
        singleton: lootEntry.singleton,
        blueprintState: lootEntry.blueprintStates && lootEntry.blueprintStates[index] || lootEntry.blueprintState,
        sourceKind: "loot",
      });
      if (!result.success || !result.data) return result;
      items.push(result.data);
    }
  }
  return { success: true, data: items };
}

function refreshNativeWreckRuntimeEntity(systemID, wreckID, options = {}) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  const normalizedWreckID = toPositiveInt(wreckID, 0);
  if (!normalizedSystemID || !normalizedWreckID) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }

  const wreckRecord = nativeNpcStore.getNativeWreck(normalizedWreckID);
  if (!wreckRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }
  const scopeResolution = resolveNativeWreckScopeMetadata(wreckRecord);
  if (!scopeResolution.success) {
    return {
      success: false,
      errorMsg: scopeResolution.errorMsg,
    };
  }

  const scene = resolveNativeWreckScene(wreckRecord, options);
  const entity = scene ? scene.getEntityByID(normalizedWreckID) : null;
  if (!scene || !entity) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }
  const runtimeScopeResolution = resolveNativeWreckScopeMetadata(
    wreckRecord,
    entity,
  );
  if (!runtimeScopeResolution.success) {
    return {
      success: false,
      errorMsg: runtimeScopeResolution.errorMsg,
    };
  }
  const entityScopeMetadata = runtimeScopeResolution.data.metadata;

  entity.itemName = String(wreckRecord.itemName || entity.itemName || "Wreck");
  for (const key of ["ownerID", "corporationID", "allianceID", "warFactionID", "lootRightsSnapshotVersion"]) {
    entity[key] = toPositiveInt(wreckRecord[key], 0);
  }
  entity.securityStatus = toFiniteNumber(wreckRecord.securityStatus, 0);
  entity.lootRightCorpID = toPositiveInt(wreckRecord.lootRightCorpID, entity.corporationID);
  entity.lootRightFleetID = toPositiveInt(wreckRecord.lootRightFleetID, 0) || null;
  entity.isEmpty = nativeNpcStore.listNativeWreckItemsForWreck(normalizedWreckID).length === 0;
  entity.lootAbandoned = wreckRecord.lootAbandoned === true;
  if (typeof spaceRuntime.applyRuntimeEntityScopeMetadata === "function") {
    spaceRuntime.applyRuntimeEntityScopeMetadata(entity, entityScopeMetadata);
  }
  if (options.broadcast === true) {
    scene.broadcastSlimItemChanges([entity]);
  }

  return {
    success: true,
    data: {
      scene,
      entity,
      wreckRecord,
    },
  };
}

function spawnNativeWreck(systemID, wreckID, options = {}) {
  const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
  if (!wreckRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }
  const scopeResolution = resolveNativeWreckScopeMetadata(wreckRecord);
  if (!scopeResolution.success) {
    return {
      success: false,
      errorMsg: scopeResolution.errorMsg,
    };
  }

  const scene = resolveNativeWreckScene(wreckRecord, options);
  if (!scene) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }

  const existingEntity = scene.getEntityByID(wreckRecord.wreckID);
  if (existingEntity && existingEntity.nativeNpcWreck === true) {
    return refreshNativeWreckRuntimeEntity(scene.systemID, wreckRecord.wreckID, {
      ...options,
      scene,
    });
  }

  const entity = buildNativeWreckRuntimeEntity(wreckRecord, {
    nowMs:
      typeof scene.getCurrentSimTimeMs === "function"
        ? scene.getCurrentSimTimeMs()
        : Date.now(),
  });
  if (!entity) {
    return {
      success: false,
      errorMsg: "WRECK_BUILD_FAILED",
    };
  }
  const spawnOptions = {
    ...options,
  };
  const broadcastOptions =
    options.broadcastOptions && typeof options.broadcastOptions === "object"
      ? { ...options.broadcastOptions }
      : {};
  if (broadcastOptions.freshAcquire === undefined) {
    // Native NPC wrecks are the follow-on to an already visible explosion /
    // RemoveBalls handoff, just like the player-ship /deathtest path. Using the
    // lighter immediate lane avoids bootstrap-acquire backsteps that make the
    // wreck disappear until the next full scene refresh.
    broadcastOptions.freshAcquire = false;
  }
  if (Object.keys(broadcastOptions).length > 0) {
    spawnOptions.broadcastOptions = broadcastOptions;
  }
  return scene.spawnDynamicEntity(entity, spawnOptions);
}

// Both durable birth owners retain their original expiry and scope on login.
function restoreMiningCargoWrecksForScene(scene) {
  require("./nativeNpcDeathWrecks").recoverScene(scene);
  let restored = 0;
  for (const record of nativeNpcStore.listNativeWrecks()) {
    if (!(record.miningCargoTransferKey || record.incursionDeathEventID || record.nativeDeathEntityID) || Number(record.systemID) !== Number(scene?.systemID)) continue;
    const wallTime = record.incursionDeathEventID ? require("../runtime/runtimeClock").getWallclockNowMs() : Date.now();
    const nowMs = Math.max(wallTime, Number(scene?.getCurrentSimTimeMs?.() || 0));
    const descriptor = buildNativeRecordSceneDescriptor(record);
    if (!descriptor || descriptor.sceneKey !== scene.sceneKey) continue;
    if (Number(record.expiresAtMs) <= nowMs) {
      const removed = destroyNativeWreck(record.wreckID, { scene, nowMs, broadcast: false });
      if (!removed.success) return removed;
      continue;
    }
    const result = spawnNativeWreck(scene.systemID, record.wreckID, { scene, broadcast: false });
    if (!result.success) return result;
    restored++;
  }
  return { success: true, restored };
}

function destroyNativeWreck(wreckID, options = {}) {
  const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
  if (!wreckRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }

  const ready = nativeNpcStore.prepareNativeWreckRemoval(wreckRecord.wreckID);
  if (!ready.success) return ready;
  const scene = resolveNativeWreckScene(wreckRecord, options);
  const runtimeEntity = scene ? scene.getEntityByID(wreckRecord.wreckID) : null;
  if (scene && runtimeEntity) {
    const removeResult = spaceRuntime.removeDynamicEntity(
      scene.sceneDescriptor || scene.systemID,
      wreckRecord.wreckID,
      {
        sceneDescriptor: scene.sceneDescriptor || undefined,
        allowSessionOwned: true,
        broadcast: options.broadcast === true,
        excludedSession: options.excludedSession || null,
        nowMs: options.nowMs,
      },
    );
    if (!removeResult.success) {
      return removeResult;
    }
  } else if (
    (hasExplicitOption(options, "scene") || hasExplicitOption(options, "sceneDescriptor")) &&
    !scene
  ) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }
  const removed = nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
  if (!removed.success) return removed;
  return {
    success: true,
    data: {
      wreckID: wreckRecord.wreckID,
    },
  };
}

function transferNativeWreckItemToCharacterLocation(options = {}) {
  const characterID = toPositiveInt(options.characterID, 0);
  const wreckID = toPositiveInt(options.wreckID, 0);
  const wreckItemID = toPositiveInt(options.wreckItemID, 0);
  const destinationLocationID = toPositiveInt(options.destinationLocationID, 0);
  const destinationFlagID = toPositiveInt(options.destinationFlagID, ITEM_FLAGS.HANGAR);
  if (!characterID || !wreckID || !wreckItemID || !destinationLocationID) {
    return {
      success: false,
      errorMsg: "ITEM_NOT_FOUND",
    };
  }

  // LU b23 M-1: a mission objective row reports its loot to the mission (see addNativeWreckItem).
  const missionObjectiveRow = nativeNpcStore.getNativeWreckItem(wreckItemID);
  const transferResult = itemCustody.transfer({
    items: {
      itemID: wreckItemID,
      quantity: options.quantity,
    },
    from: itemCustody.custodyRef.nativeWreck(wreckID),
    to: itemCustody.custodyRef.ownerLocation(
      characterID,
      destinationLocationID,
      destinationFlagID,
    ),
    reason: itemCustody.CUSTODY_REASON.NATIVE_WRECK_LOOT,
    actor: characterID,
    idempotencyKey: options.idempotencyKey,
  });
  if (!transferResult.success) {
    return transferResult;
  }
  if (missionObjectiveRow && missionObjectiveRow.missionObjective) {
    try {
      require("../../services/agent/agentMissionRuntime")
        .noteMissionObjectiveLootedFromWreck(missionObjectiveRow.missionObjective, wreckItemID);
    } catch (error) {
      log.warn(`[NativeWreck] Mission objective loot note failed wreckItem=${wreckItemID}: ${error.message}`);
    }
  }

  const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
  if (wreckRecord) {
    refreshNativeWreckRuntimeEntity(wreckRecord.systemID, wreckRecord.wreckID);
  }
  return transferResult;
}

// LU b23 M-1: adds one item row to an existing native wreck, built like its rolled loot (same
// owner, persistence and row shape), and refreshes the live wreck's empty flag. `fields` are
// extra row fields; agentMissionRuntime tags a kill mission's objective item with
// `missionObjective` so the loot path above can report it.
function addNativeWreckItem(wreckID, typeID, quantity, fields = {}) {
  const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
  const itemType = resolveItemByTypeID(typeID);
  if (!wreckRecord || !itemType) {
    return { success: false, errorMsg: wreckRecord ? "ITEM_TYPE_NOT_FOUND" : "WRECK_NOT_FOUND" };
  }
  const built = buildNativeWreckItemRecord(wreckRecord, itemType, { quantity, sourceKind: "loot" });
  if (!built.success || !built.data) return built;
  const row = { ...built.data, ...fields };
  const written = nativeNpcStore.upsertNativeWreckItem(row);
  if (!written.success) return written;
  try {
    refreshNativeWreckRuntimeEntity(wreckRecord.systemID, wreckRecord.wreckID, { broadcast: true });
  } catch (error) {
    log.warn(`[NativeWreck] Wreck refresh after item add failed wreck=${wreckID}: ${error.message}`);
  }
  return { success: true, data: row };
}

function transferNativeWreckOwnership(wreckID, owner, options = {}) {
  const previous = nativeNpcStore.getNativeWreck(wreckID);
  const scene = previous && resolveNativeWreckScene(previous, options);
  const entity = scene && scene.getEntityByID(wreckID);
  if (!entity || entity.nativeNpcWreck !== true || !resolveNativeWreckScopeMetadata(previous, entity).success) {
    return { success: false, errorMsg: "WRECK_NOT_FOUND" };
  }
  const before = [nativeNpcStore.buildNativeWreckInventoryItem(wreckID), ...nativeNpcStore.buildNativeWreckContents(wreckID)];
  const result = nativeNpcStore.setNativeWreckOwner(wreckID, owner, options);
  if (!result.success) return result;
  const after = [nativeNpcStore.buildNativeWreckInventoryItem(wreckID), ...nativeNpcStore.buildNativeWreckContents(wreckID)];
  const changes = after.map((item, index) => ({ item, previousData: before[index] }));
  // The primary record and projected contents already agree. Publication cannot
  // roll that accepted owner transition back if a transport fails.
  try { refreshNativeWreckRuntimeEntity(previous.systemID, wreckID, { ...options, scene, broadcast: true }); }
  catch (error) { log.warn(`[NativeWreck] Owner publication failed wreck=${wreckID}: ${error.message}`); }
  return { ...result, data: { ...result.data, changes } };
}

function resolveNpcSentryAmmoCandidates(shipEntity) {
  const missileSource = getNpcEntityMissileWeaponSource(shipEntity);
  const missileType = missileSource
    ? resolveItemByTypeID(missileSource.chargeTypeID)
    : null;
  const candidateNames = resolveNpcSentryAmmoNames(shipEntity, {
    missileGroupName: missileType && missileType.groupName,
    optimalSigRadius: getTypeAttributeValue(
      shipEntity && shipEntity.typeID,
      "optimalSigRadius",
    ),
  });
  const candidates = candidateNames
    .map((itemName) => resolveItemByName(itemName))
    .filter((resolution) => resolution && resolution.success && resolution.match)
    .map((resolution) => resolution.match);
  if (candidates.length > 0 || !missileType) {
    return candidates;
  }
  // Event and advanced launchers do not always have four standard damage-name
  // siblings. Their loaded SDE charge remains authoritative and compatible.
  return [missileType];
}

function buildNpcSentryAmmoContainerCustomInfo(shipEntity, options = {}) {
  return JSON.stringify({
    [LOOT_CUSTOM_INFO_KEY]: buildSpaceLootRightsSnapshot({
      corporationID: toPositiveInt(
        options.corporationID,
        toPositiveInt(shipEntity && shipEntity.corporationID, 0),
      ),
      lootRightCorpID: toPositiveInt(
        options.corporationID,
        toPositiveInt(shipEntity && shipEntity.corporationID, 0),
      ),
      allianceID: toPositiveInt(
        options.allianceID,
        toPositiveInt(shipEntity && shipEntity.allianceID, 0),
      ),
      warFactionID: toPositiveInt(
        options.warFactionID,
        toPositiveInt(shipEntity && shipEntity.warFactionID, 0),
      ),
      fleetID: toPositiveInt(options.fleetID, 0),
    }),
  });
}

function createNpcSentryAmmoContainer(scene, shipEntity, ammoType, options = {}) {
  const containerResolution = resolveItemByName(NPC_SENTRY_AMMO_CONTAINER_TYPE_NAME);
  const containerType = containerResolution && containerResolution.success
    ? containerResolution.match
    : null;
  const ownerID = toPositiveInt(
    options.ownerCharacterID || options.characterID || options.killerCharacterID,
    toPositiveInt(shipEntity && shipEntity.ownerID, 0),
  );
  if (!scene || !shipEntity || !ammoType || !containerType || ownerID <= 0) {
    return null;
  }

  const nowMs = scene.getCurrentSimTimeMs();
  const createResult = createSpaceItemForOwner(
    ownerID,
    scene.systemID,
    containerType,
    {
      itemName: NPC_SENTRY_AMMO_CONTAINER_TYPE_NAME,
      customInfo: buildNpcSentryAmmoContainerCustomInfo(shipEntity, options),
      position: cloneVector(shipEntity.position),
      velocity: { x: 0, y: 0, z: 0 },
      direction: cloneVector(shipEntity.direction, { x: 1, y: 0, z: 0 }),
      targetPoint: cloneVector(shipEntity.position),
      mode: "STOP",
      speedFraction: 0,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + getSpaceDebrisLifetimeMs(),
      transient: shipEntity.transient === true,
    },
  );
  const container = createResult && createResult.success ? createResult.data : null;
  if (!container) {
    return null;
  }

  // Minted through item custody like every other owner-changing move in this
  // file. The reason is not durable, so this is the same owner grant as before.
  const ammoResult = itemCustody.transfer({
    items: {
      itemType: ammoType,
      quantity: 100,
      options: {
        singleton: false,
        transient: shipEntity.transient === true,
      },
    },
    to: itemCustody.custodyRef.ownerLocation(ownerID, container.itemID, 0),
    reason: itemCustody.CUSTODY_REASON.NPC_SENTRY_AMMO_DROP,
    actor: ownerID,
    idempotencyKey: `npc-sentry-ammo:${container.itemID}`,
  });
  if (!ammoResult || ammoResult.success !== true) {
    removeInventoryItem(container.itemID, { removeContents: true });
    return null;
  }

  const spawnResult = spaceRuntime.spawnDynamicInventoryEntity(
    scene.sceneDescriptor || scene.systemID,
    container.itemID,
    {
      sceneDescriptor: scene.sceneDescriptor || undefined,
      broadcast: false,
    },
  );
  const entity = spawnResult && spawnResult.success && spawnResult.data
    ? spawnResult.data.entity
    : null;
  if (!entity) {
    removeInventoryItem(container.itemID, { removeContents: true });
    return null;
  }
  if (typeof spaceRuntime.applyRuntimeEntityScopeMetadata === "function") {
    spaceRuntime.applyRuntimeEntityScopeMetadata(
      entity,
      buildChildEntityScopeMetadata(shipEntity),
    );
  }
  entity.lootRightCorpID = toPositiveInt(
    options.corporationID,
    toPositiveInt(shipEntity.corporationID, 0),
  );
  entity.lootRightFleetID = toPositiveInt(options.fleetID, 0) || null;
  entity.lootRightsSnapshotVersion = LOOT_RIGHTS_SNAPSHOT_VERSION;
  entity.lootAbandoned = false;
  scene.broadcastAddBalls([entity], null, { freshAcquire: true });
  return {
    container,
    entity,
    ammoType,
    quantity: 100,
  };
}

function notifyDungeonEncounterEntityDestroyed(scene, shipEntity, nowMs) {
  try {
    const dungeonUniverseSiteService = require(path.join(
      __dirname,
      "../../services/dungeon/dungeonUniverseSiteService",
    ));
    if (
      dungeonUniverseSiteService &&
      typeof dungeonUniverseSiteService.handleEncounterEntityDestroyed === "function"
    ) {
      dungeonUniverseSiteService.handleEncounterEntityDestroyed(scene, shipEntity, {
        nowMs,
      });
    }
  } catch (error) {
    // Dungeon progression is best-effort; destruction must still complete.
    log.debug(`[NativeNpcWreck] dungeon progression for destroyed entity ${shipEntity && shipEntity.itemID} failed: ${error && error.message}`);
  }
}

function destroyNativeNpcSentryEntity(systemID, shipEntity, options = {}) {
  const scene = resolveNativeNpcDestructionScene(systemID, shipEntity, options);
  if (!scene) {
    return {
      success: false,
      errorMsg: "SHIP_SCENE_NOT_FOUND",
    };
  }
  const nowMs = scene.getCurrentSimTimeMs();
  const ammoCandidates = resolveNpcSentryAmmoCandidates(shipEntity);
  const drop = rollNpcSentryAmmoDrop(shipEntity, {
    ammoNames: ammoCandidates.map((entry) => entry.name),
    random: options.random,
    chance: options.sentryAmmoDropChance,
  });
  const ammoType = drop
    ? ammoCandidates.find((entry) => entry.name === drop.itemName) || null
    : null;
  const nativeNpcService = require(path.join(__dirname, "./nativeNpcService"));
  const destroyResult = nativeNpcService.destroyNativeNpcController({
    entityID: shipEntity.itemID,
    itemID: shipEntity.itemID,
    systemID,
  }, {
    ...options,
    scene,
    sceneDescriptor: scene.sceneDescriptor || options.sceneDescriptor,
    broadcast: true,
    suppressWreck: true,
  });
  if (!destroyResult || destroyResult.success !== true) {
    return destroyResult || {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }

  const ammoDrop = ammoType
    ? createNpcSentryAmmoContainer(scene, shipEntity, ammoType, options)
    : null;
  notifyDungeonEncounterEntityDestroyed(scene, shipEntity, nowMs);
  return {
    success: true,
    data: {
      ...(destroyResult.data || {}),
      shipID: toPositiveInt(shipEntity.itemID, 0),
      wreck: null,
      wreckSuppressed: true,
      nativeNpc: true,
      sentry: true,
      ammoDrop: ammoDrop
        ? {
            containerID: ammoDrop.container.itemID,
            typeID: ammoDrop.ammoType.typeID,
            itemName: ammoDrop.ammoType.name,
            quantity: ammoDrop.quantity,
          }
        : null,
      lootOutcome: {
        items: ammoDrop
          ? [{
              typeID: ammoDrop.ammoType.typeID,
              itemName: ammoDrop.ammoType.name,
              quantity: ammoDrop.quantity,
            }]
          : [],
      },
      changes: [],
    },
  };
}

// The context a native NPC's wreck type is resolved from. It lives in one place
// because the spawn-time warm below and the death-time resolve must produce the
// *same* memo key -- one field's difference and the warm silently buys nothing,
// with no symptom other than the stall it was supposed to remove.
function buildNativeNpcWreckContext(nativeEntityRecord, shipEntity) {
  return {
    nativeNpc: true,
    profileID: nativeEntityRecord && nativeEntityRecord.profileID,
    shipTypeID: shipEntity && shipEntity.typeID,
    itemName: shipEntity && shipEntity.itemName,
    groupName: nativeEntityRecord && nativeEntityRecord.slimGroupName,
    classID:
      (nativeEntityRecord && nativeEntityRecord.capitalClassID) ||
      (shipEntity && shipEntity.capitalClassID),
    factionName: nativeEntityRecord && nativeEntityRecord.factionName,
    npcEntityType: nativeEntityRecord && nativeEntityRecord.npcEntityType,
    capitalNpc:
      (nativeEntityRecord && nativeEntityRecord.capitalNpc === true) ||
      (shipEntity && shipEntity.capitalNpc === true),
  };
}

// Resolve a ship's wreck type while it is spawning instead of when it dies.
// Same call, same key, same memo -- the only thing that moves is when the cost
// lands. A hull whose wreck cannot be named from an early candidate takes
// 0.5-1.3 s to resolve the first time, and spawning happens outside the 100 ms
// space tick while dying happens inside it.
function warmNativeNpcWreckType(nativeEntityRecord, shipEntity) {
  try {
    resolveEntityWreckType(
      buildNativeNpcWreckContext(nativeEntityRecord, shipEntity),
    );
  } catch (error) {
    // Warming produces no result anyone reads, so a failure here must not stop
    // a ship spawning. The death path resolves the same context itself and
    // reports properly if it genuinely cannot name a wreck.
  }
}

// THE KILLMAIL'S ITEMS FOR A NATIVE NPC COME FROM HERE, AND ONLY FROM HERE.
//
// killmailTracker.resolveKillmailItems reads `destroyResult.data.lootOutcome`
// and falls back to scanning the wreck through the inventory item store. Both
// halves of that fallback are wrong for a native NPC: resolveLootLocationIDs
// reads `wreck.itemID`, and a native wreck record carries `wreckID`, so the
// list is empty before the scan even starts -- and native wreck contents live
// in nativeNpcStore rather than the item store, so the scan would find nothing
// either. That is why every NPC kill report said "No items found".
//
// The flag matters as much as the type. A module recorded at the hangar flag is
// cargo as far as the client's loss report is concerned, and "simulate fit"
// draws an empty hull; recorded at its own slot flag it draws the fit that died.
function buildNativeKillmailItem(typeID, flagID, quantity, dropped, singleton) {
  const resolvedQuantity = Math.max(1, toPositiveInt(quantity, 1));
  return {
    typeID: toPositiveInt(typeID, 0) || null,
    flag: toPositiveInt(flagID, 0),
    singleton: singleton === true ? 1 : 0,
    qtyDropped: dropped ? resolvedQuantity : 0,
    qtyDestroyed: dropped ? 0 : resolvedQuantity,
    contents: [],
  };
}

// The populate* helpers below only build the wreck's items; the caller writes
// them (or hands them to a mining-cargo transfer) once all three are built.
function populateNativeFittedDrops(wreckRecord, fittedModules, killmailItems, manifestItems, chanceMultiplier = 1) {
  for (const fittedModule of fittedModules) {
    const moduleTypeID = toPositiveInt(fittedModule && fittedModule.typeID, 0);
    if (!moduleTypeID) {
      continue;
    }
    const dropped = Math.random() < scaleChance(FITTED_MODULE_DROP_CHANCE, chanceMultiplier);
    killmailItems.push(buildNativeKillmailItem(
      moduleTypeID,
      fittedModule.flagID,
      1,
      dropped,
      true,
    ));
    if (!dropped) {
      continue;
    }
    const itemType = resolveItemByTypeID(moduleTypeID) || {
      typeID: moduleTypeID,
      name: fittedModule.itemName,
    };
    const wreckItemResult = buildNativeWreckItemRecord(wreckRecord, itemType, {
      quantity: 1,
      singleton: true,
      moduleState: fittedModule.moduleState,
      moduleID: fittedModule.itemID,
      sourceKind: "module",
    });
    if (!wreckItemResult.success || !wreckItemResult.data) {
      nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
      return wreckItemResult;
    }
    manifestItems.push(wreckItemResult.data);
  }

}

function populateNativeCargoDrops(wreckRecord, cargoDrops, killmailItems, manifestItems) {
  for (const cargoEntry of cargoDrops) {
    killmailItems.push(buildNativeKillmailItem(
      cargoEntry.typeID,
      cargoEntry.flagID,
      cargoEntry.quantity,
      true,
      cargoEntry.singleton === true,
    ));
    const itemType = resolveItemByTypeID(cargoEntry.typeID) || {
      typeID: cargoEntry.typeID,
      name: cargoEntry.itemName,
    };
    const wreckItemResult = buildNativeWreckItemRecord(wreckRecord, itemType, {
      quantity: cargoEntry.quantity,
      singleton: cargoEntry.singleton,
      moduleState: cargoEntry.moduleState,
      blueprintState: cargoEntry.blueprintState,
      moduleID: cargoEntry.moduleID,
      sourceKind: "cargo",
    });
    if (!wreckItemResult.success || !wreckItemResult.data) {
      nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
      return wreckItemResult;
    }
    manifestItems.push(wreckItemResult.data);
  }

}

function populateNativeRolledLoot(wreckRecord, rolledLootEntries, killmailItems, manifestItems) {
  for (const lootEntry of rolledLootEntries) {
    killmailItems.push(buildNativeKillmailItem(
      lootEntry.typeID,
      ITEM_FLAGS.CARGO_HOLD,
      lootEntry.quantity,
      true,
      lootEntry.singleton === true,
    ));
  }
  const lootItemsResult = buildNativeLootWreckItems(wreckRecord, rolledLootEntries);
  if (!lootItemsResult.success) {
    nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
    return lootItemsResult;
  }
  manifestItems.push(...lootItemsResult.data);

}

function buildNativeNpcWreckRecord({ wreckID, entityID, normalizedSystemID, sceneIdentity,
  shipEntity, nativeEntityRecord, wreckType, options, nowMs, hasMiningCargo, entityScopeMetadata }) {
  const ownerID = toPositiveInt(
    options.ownerCharacterID || options.characterID || options.killerCharacterID,
    toPositiveInt(shipEntity.ownerID, 0),
  );
  // Loot permissions use the owner's security, rather than the dead NPC's.
  // Resolve lazily because character setup also reaches the space runtime.
  const ownerCharacter = require("../../services/character/characterState").getCharacterRecord(ownerID);
  const securityStatus = ownerCharacter
    ? toFiniteNumber(ownerCharacter.securityStatus ?? ownerCharacter.securityRating, 0)
    : ownerID === toPositiveInt(shipEntity.ownerID, 0)
      ? toFiniteNumber(shipEntity.securityStatus ?? shipEntity.securityRating, 0)
      : 0;
  return {
    wreckID,
    sourceEntityID: entityID,
    systemID: normalizedSystemID,
    sceneKey: String(sceneIdentity.sceneKey || ""),
    sceneKind: String(sceneIdentity.sceneKind || ""),
    instanceID: toPositiveInt(sceneIdentity.instanceID, 0),
    locationID: toPositiveInt(sceneIdentity.locationID, normalizedSystemID),
    sourceSolarSystemID: toPositiveInt(sceneIdentity.sourceSolarSystemID, 0),
    instanceScope: sceneIdentity.sceneKind === "abyssal" ? "abyssal" : undefined,
    profileID: nativeEntityRecord && nativeEntityRecord.profileID || null,
    loadoutID: nativeEntityRecord && nativeEntityRecord.loadoutID || null,
    lootTableID: nativeEntityRecord && nativeEntityRecord.lootTableID || null,
    npcEntityType: nativeEntityRecord && nativeEntityRecord.npcEntityType || null,
    typeID: toPositiveInt(wreckType.typeID, 0),
    groupID: toPositiveInt(wreckType.groupID, 0),
    categoryID: toPositiveInt(wreckType.categoryID, 0),
    itemName: String(wreckType.name || "Wreck"),
    sourceTypeID: toPositiveInt(
      shipEntity && shipEntity.slimTypeID,
      toPositiveInt(shipEntity && shipEntity.typeID, 0),
    ),
    ownerID,
    corporationID: toPositiveInt(
      options.corporationID,
      toPositiveInt(shipEntity.corporationID, 0),
    ),
    allianceID: toPositiveInt(
      options.allianceID,
      toPositiveInt(shipEntity.allianceID, 0),
    ),
    warFactionID: toPositiveInt(
      options.warFactionID,
      toPositiveInt(shipEntity.warFactionID, 0),
    ),
    securityStatus,
    lootRightCorpID: toPositiveInt(
      options.corporationID,
      toPositiveInt(shipEntity.corporationID, 0),
    ),
    lootRightsSnapshotVersion: LOOT_RIGHTS_SNAPSHOT_VERSION,
    lootRightFleetID: toPositiveInt(options.fleetID, 0) || null,
    lootAbandoned: false,
    position: cloneVector(shipEntity.position),
    velocity: { x: 0, y: 0, z: 0 },
    direction: cloneVector(shipEntity.direction, { x: 1, y: 0, z: 0 }),
    targetPoint: cloneVector(shipEntity.position),
    mode: "STOP",
    speedFraction: 0,
    radius: Math.max(0, toFiniteNumber(shipEntity.radius, 0)),
    createdAtMs: nowMs,
    expiresAtMs: nowMs + getSpaceDebrisLifetimeMs(),
    launcherID: entityID,
    dunRotation: buildDunRotationFromDirection(shipEntity.direction),
    transient: shipEntity.transient === true && !hasMiningCargo,
    ...entityScopeMetadata,
    conditionState: {
      damage: 0,
      charge: 1,
      armorDamage: 0,
      shieldCharge: 0,
      incapacitated: false,
    },
  };
}

// 261108.1 builds the wreck's items in one place for the normal death, the crab death plan and
// incursion death wrecks. LU's populate* helpers above also drop fitted modules and build the
// killmail's item list, so every path gets both.
function prepareNativeNpcWreckItems({ wreckRecord, nativeEntityRecord, shipEntity, options, entityID, normalizedSystemID }) {
  const manifestItems = [];
  const killmailItems = [];
  const fittedModules = nativeNpcStore.buildNativeFittedItems(entityID);
  const lootChanceMultiplier = resolveRatLootChanceMultiplier(nativeEntityRecord, shipEntity);
  const fittedFailure = populateNativeFittedDrops(wreckRecord, fittedModules, killmailItems, manifestItems, lootChanceMultiplier);
  if (fittedFailure) return fittedFailure;
  const cargoDrops = nativeNpcStore.buildNativeCargoItems(entityID);
  const cargoFailure = populateNativeCargoDrops(wreckRecord, cargoDrops, killmailItems, manifestItems);
  if (cargoFailure) return cargoFailure;

  const lootTable = nativeEntityRecord && nativeEntityRecord.lootTableID
    ? getNpcLootTable(nativeEntityRecord.lootTableID)
    : null;
  const system = worldData.getSolarSystemByID(normalizedSystemID);
  const security = Number(system && (system.securityStatus ?? system.security));
  const rolledLootEntries = rollNpcLootEntries(lootTable, {
    random: options.random,
    source: {
      lootChanceMultiplier,
      npcTypeID: wreckRecord.sourceTypeID,
      npcTypeName: nativeEntityRecord && nativeEntityRecord.itemName || shipEntity.itemName,
      profileID: nativeEntityRecord && nativeEntityRecord.profileID,
      lootTableID: nativeEntityRecord && nativeEntityRecord.lootTableID,
      factionName: nativeEntityRecord && nativeEntityRecord.factionName,
      siteID: nativeEntityRecord && nativeEntityRecord.dungeonSiteID || shipEntity.dungeonSiteID ||
        nativeEntityRecord && nativeEntityRecord.operatorKind !== "asteroidBeltRat" && nativeEntityRecord.spawnSiteID,
      securityClass: normalizedSystemID >= 31_000_000 && normalizedSystemID <= 31_999_999
        ? "wormhole" : !system || !Number.isFinite(security)
          ? null : security <= 0 ? "nullsec" : security < 0.45 ? "lowsec" : "highsec",
    },
  });
  const lootFailure = populateNativeRolledLoot(wreckRecord, rolledLootEntries, killmailItems, manifestItems);
  if (lootFailure) return lootFailure;

  return { success: true, data: { manifestItems, rolledLootEntries, killmailItems, cargoDrops, fittedModules } };
}

function prepareIncursionDeathWreck({ scene, entity, stored, event, owner }) {
  try {
    if (nativeNpcStore.listNativeCargoForEntity(entity.itemID).some(row => row.miningRevision > 0))
      throw new Error("INCURSION_WRECK_MINING_CARGO_UNSUPPORTED");
    const controller = getControllerByEntityID(entity.itemID);
    if (controller?.behaviorProfile?.capitalFighterWingTypeIDs?.length)
      throw new Error("INCURSION_WRECK_FIGHTER_PROFILE_UNSUPPORTED");
    const wreckType = resolveEntityWreckType({ nativeNpc: true, profileID: stored.profileID, shipTypeID: entity.typeID,
      itemName: entity.itemName, groupName: stored.slimGroupName, classID: stored.capitalClassID || entity.capitalClassID,
      factionName: stored.factionName, npcEntityType: stored.npcEntityType, capitalNpc: stored.capitalNpc === true || entity.capitalNpc === true });
    if (!wreckType) throw new Error("WRECK_TYPE_NOT_FOUND");
    const scope = nativeNpcStore.resolveStoredEntityScopeMetadata([stored, entity], { projectAirInstanceToDungeonSite: true });
    if (!scope.success) return scope;
    const allocated = nativeNpcStore.allocateWreckID({ transient: false });
    if (!allocated.success) return allocated;
    const shipEntity = { ...entity, position: stored.position, direction: stored.direction };
    const wreck = buildNativeNpcWreckRecord({ wreckID: allocated.data, entityID: entity.itemID, normalizedSystemID: stored.systemID,
      sceneIdentity: scene, shipEntity, nativeEntityRecord: stored, wreckType, options: owner, nowMs: scene.getCurrentSimTimeMs?.() || event.atMs,
      hasMiningCargo: false, entityScopeMetadata: { ...scope.data.metadata, ...buildChildEntityScopeMetadata(entity) } });
    wreck.incursionDeathEventID = event.eventID;
    const manifest = prepareNativeNpcWreckItems({ wreckRecord: wreck, nativeEntityRecord: stored, shipEntity,
      options: owner, entityID: entity.itemID, normalizedSystemID: stored.systemID });
    if (!manifest.success) return manifest;
    return { success: true, data: { wreck,
      items: manifest.data.manifestItems.map(item => ({ ...item, incursionDeathEventID: event.eventID })),
      rolledLootEntries: manifest.data.rolledLootEntries.map(entry => ({ typeID: entry.typeID, name: entry.name, quantity: entry.quantity })) } };
  } catch (error) { return { success: false, errorMsg: error.message }; }
}
function destroyPlannedIncursionNpc(scene, entity, record) {
  const publication = require("./incursionDeathWrecks").publish(record);
  if (!publication.success) return publication;
  const { plan, wreck } = publication.data;
  const removed = spaceRuntime.removeDynamicEntity(scene.sceneDescriptor || scene.systemID, entity.itemID,
    { allowSessionOwned: false, terminalDestructionEffectID: DESTRUCTION_EFFECT_EXPLOSION });
  if (!removed.success) return removed;
  unregisterController(entity.itemID);
  const retired = nativeNpcStore.removeNativeEntityCascade(entity.itemID);
  if (!retired.success) return retired;
  const projected = projectIncursionDeathWreck(scene, publication);
  if (!projected.success) return projected;
  notifyDungeonEncounterEntityDestroyed(scene, entity, scene.getCurrentSimTimeMs());
  return { success: true, data: { wreck: wreck || plan.wreck, shipID: entity.itemID, destroyedFighterCount: 0,
    wreckItems: nativeNpcStore.listNativeWreckItemsForWreck(plan.wreck.wreckID), rolledLootEntries: plan.rolledLootEntries } };
}

function projectIncursionDeathWreck(scene, publication) {
  const wreck = publication.data?.wreck;
  if (!scene || !wreck) return { success: true, handled: false };
  if (!publication.duplicate) spatialTrace.recordWreckRecordCreated(scene, wreck, { persistenceKind: "native-persisted-record" });
  const nowMs = Math.max(require("../runtime/runtimeClock").getWallclockNowMs(), Number(scene.getCurrentSimTimeMs?.() || 0));
  if (wreck.expiresAtMs <= nowMs) return destroyNativeWreck(wreck.wreckID, { scene, nowMs, broadcast: false });
  return scene.getEntityByID(wreck.wreckID) ? { success: true, handled: true }
    : spawnNativeWreck(scene.systemID, wreck.wreckID, { scene });
}

function destroyNativeNpcEntityWithWreck(systemID, shipEntity, options = {}) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  const entityID = toPositiveInt(shipEntity && shipEntity.itemID, 0);
  if (!normalizedSystemID || !entityID || !shipEntity || shipEntity.kind !== "ship") {
    return {
      success: false,
      errorMsg: "SHIP_NOT_FOUND",
    };
  }
  if (isDestructibleNpcSentry(shipEntity)) {
    return destroyNativeNpcSentryEntity(normalizedSystemID, shipEntity, options);
  }

  const requiredRecord = nativeNpcStore.getNativeEntity(entityID);
  if (requiredRecord?.nativeDeathWreck) {
    const pendingScene = resolveNativeNpcDestructionScene(normalizedSystemID, shipEntity, options);
    return require("./nativeNpcDeathWrecks").settle(pendingScene, requiredRecord);
  }
  const requiredRoles = ["required_actor_preparing", "required_actor"];
  if (requiredRoles.includes(requiredRecord?.dungeonSiteContentRole) || requiredRoles.includes(shipEntity.dungeonSiteContentRole)) {
    // The durable terminal receipt must precede wreck publication, mining-cargo
    // settlement and either native/runtime deletion. Bind it to the actual live
    // owner first: an unbound object with a reused itemID cannot earn a death.
    const requiredScene = resolveNativeNpcDestructionScene(normalizedSystemID, shipEntity, options);
    const storedController = nativeNpcStore.getNativeController(entityID);
    const scope = nativeNpcStore.resolveStoredEntityScopeMetadata([requiredRecord, shipEntity]);
    if (!requiredScene || Number(requiredScene.systemID) !== normalizedSystemID ||
        requiredScene.getEntityByID(entityID) !== shipEntity || shipEntity.nativeNpc !== true ||
        requiredRecord?.transient !== false || requiredRecord.dungeonMaterializedSiteContent !== true ||
        requiredRecord.dungeonSiteContentRole !== "required_actor" || shipEntity.dungeonSiteContentRole !== "required_actor" ||
        Number(requiredRecord.entityID) !== entityID || Number(requiredRecord.systemID) !== normalizedSystemID ||
        Number(requiredRecord.typeID) !== Number(shipEntity.typeID) || Number(requiredRecord.ownerID) !== Number(shipEntity.ownerID) ||
        Number(requiredRecord.dungeonSiteID) !== Number(shipEntity.dungeonSiteID) ||
        Number(requiredRecord.dungeonSiteInstanceID) !== Number(shipEntity.dungeonSiteInstanceID) ||
        requiredRecord.dungeonSiteContentKey !== shipEntity.dungeonSiteContentKey ||
        requiredRecord.dungeonEncounterKey !== shipEntity.dungeonEncounterKey ||
        !storedController || Number(storedController.entityID) !== entityID || Number(storedController.systemID) !== normalizedSystemID ||
        !scope.success || !resolveEntityInteractionScope(shipEntity).valid) {
      return { success: false, errorMsg: "REQUIRED_ACTOR_DESTRUCTION_OWNER_MISMATCH" };
    }
    if (!options.issuedVictory?.retainedActor) {
      const retirement = require("./nativeNpcService").retireRequiredDungeonActor(shipEntity, "destroyed", requiredScene.getCurrentSimTimeMs());
      if (!retirement.success) return retirement;
    }
  }

  if (requiredRecord?.incursionDeathEventID) {
    const scene = resolveNativeNpcDestructionScene(normalizedSystemID, shipEntity, options);
    if (!scene) return { success: false, errorMsg: "SHIP_SCENE_NOT_FOUND" };
    return destroyPlannedIncursionNpc(scene, shipEntity, requiredRecord);
  }

  let capsuleerIntake = null;
  if (shipEntity.livingUniverseActorID) {
    try {
      capsuleerIntake = require("../../_secondary/capsuleerRecovery/nativeOwners").get(shipEntity) ||
        require("./ambientTraffic/livingUniverseRuntime").capsuleerOutcomes;
      if (capsuleerIntake?.safeReturnPending?.(shipEntity)) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_PENDING" };
      const intent = capsuleerIntake?.resume?.(shipEntity);
      if (intent) return require("../../_secondary/capsuleerRecovery/nativeReplay").replayNativeDestruction({
        store: nativeNpcStore, spawn: spawnNativeWreck,
        recordIce(entity, row, nowMs) {
          if (!entity.livingUniverseFlightID) return;
          require("./ambientTraffic/livingUniverseRuntime").missions.recordKnownSpaceIceDestruction(entity,
            { ...row.evidence, kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: row.sourceEntityID }, nowMs);
        },
      }, capsuleerIntake, intent, shipEntity, options);
    } catch (error) {
      return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_PREPARE:${error.message}` };
    }
  }

  const recoveredMining = require("../../services/mining/miningCargoCommits").reconcileActor(entityID);
  if (!recoveredMining.success) return recoveredMining;
  const previousMiningTransfer = nativeNpcStore.getMiningCargoWreckTransfer(entityID, shipEntity.transient === true);
  if (previousMiningTransfer) {
    const recovered = nativeNpcStore.commitMiningCargoWreckTransfer({ entityID, transient: shipEntity.transient === true });
    if (!recovered.success) return recovered;
    const scene = resolveNativeNpcDestructionScene(normalizedSystemID, shipEntity, options);
    if (!scene) return { success: false, errorMsg: "SHIP_SCENE_NOT_FOUND" };
    if (scene.getEntityByID(entityID)) spaceRuntime.removeDynamicEntity(scene.sceneDescriptor || normalizedSystemID, entityID, { allowSessionOwned: false });
    unregisterController(entityID);
    if (!scene.getEntityByID(recovered.data.wreck.wreckID)) {
      const spawned = spawnNativeWreck(normalizedSystemID, recovered.data.wreck.wreckID, { scene });
      if (!spawned.success) return spawned;
    }
    return { success: true, duplicate: true, data: { wreck: recovered.data.wreck, shipID: entityID,
      wreckItems: nativeNpcStore.listNativeWreckItemsForWreck(recovered.data.wreck.wreckID) } };
  }
  const miningCargoRows = nativeNpcStore.listNativeCargoForEntity(entityID).filter(row => row.miningRevision > 0);
  const hasMiningCargo = miningCargoRows.length > 0;

  const nativeEntityRecord = nativeNpcStore.getNativeEntity(entityID);
  const wreckType = resolveEntityWreckType(
    buildNativeNpcWreckContext(nativeEntityRecord, shipEntity),
  );
  if (!wreckType) {
    return {
      success: false,
      errorMsg: "WRECK_TYPE_NOT_FOUND",
    };
  }
  const scopeResolution = nativeNpcStore.resolveStoredEntityScopeMetadata(
    [nativeEntityRecord, shipEntity],
    { projectAirInstanceToDungeonSite: true },
  );
  if (!scopeResolution.success) {
    return {
      success: false,
      errorMsg: scopeResolution.errorMsg,
    };
  }

  const interactionScope = resolveEntityInteractionScope(shipEntity);
  if (!interactionScope.valid) {
    return {
      success: false,
      errorMsg: "NPC_PRIVATE_SCOPE_INVALID",
    };
  }

  const scene = resolveNativeNpcDestructionScene(
    normalizedSystemID,
    shipEntity,
    options,
  );
  if (!scene) {
    return {
      success: false,
      errorMsg: "SHIP_SCENE_NOT_FOUND",
    };
  }

  const nowMs = scene.getCurrentSimTimeMs();
  const controller = getControllerByEntityID(entityID);
  let destroyedFighterCount = 0;
  if (
    scene &&
    controller &&
    Array.isArray(
      controller.behaviorProfile &&
      controller.behaviorProfile.capitalFighterWingTypeIDs,
    )
  ) {
    const {
      resetNpcSupercarrierWing,
    } = require(path.join(
      __dirname,
      "../../services/fighter/npc/npcSupercarrierDirector",
    ));
    const cleanupResult = resetNpcSupercarrierWing(
      scene,
      shipEntity,
      controller,
      {
        removeContents: options.removeContents !== false,
      },
    );
    destroyedFighterCount = Number(
      cleanupResult &&
      cleanupResult.success &&
      cleanupResult.data &&
      cleanupResult.data.destroyedCount,
    ) || 0;
  }
  const wreckIDResult = nativeNpcStore.allocateWreckID({
    transient: shipEntity.transient === true && !hasMiningCargo && !options.issuedVictory?.authored,
  });
  if (!wreckIDResult.success || !wreckIDResult.data) {
    return wreckIDResult;
  }
  const entityScopeMetadata = {
    ...scopeResolution.data.metadata,
    ...buildChildEntityScopeMetadata(shipEntity),
  };
  const sceneDescriptor = scene.sceneDescriptor || null;

  let wreckRecord = buildNativeNpcWreckRecord({ wreckID: wreckIDResult.data, entityID, normalizedSystemID,
    sceneIdentity: scene, shipEntity, nativeEntityRecord, wreckType, options, nowMs, hasMiningCargo, entityScopeMetadata });
  if (options.issuedVictory?.authored) wreckRecord = { ...wreckRecord, transient: false };
  const manifest = prepareNativeNpcWreckItems({ wreckRecord, nativeEntityRecord, shipEntity, options, entityID, normalizedSystemID });
  if (!manifest.success) return manifest;
  // LU: the manifest also carries the killmail items and the fitted/cargo lists the capsuleer
  // intake and the living ice receipt read below.
  const { manifestItems, rolledLootEntries, killmailItems, cargoDrops, fittedModules } = manifest.data;

  const victory = options.issuedVictory;
  if (victory) {
    const source = options.attackerEntity || options.detachedIssuedSource;
    const hull = source?.issuedCombatHullItemID && require("../../services/inventory/itemStore").findItemById(source.issuedCombatHullItemID);
    const latest = hull?.issuedCombatAmmo;
    const older = latest?.unresolvedFlights?.[victory.token];
    const marker = latest?.token === victory.token ? latest
      : older ? { ...latest, token: victory.token, dispatch: older } : null;
    if (hasMiningCargo || nativeEntityRecord?.transient !== Boolean(victory.authored) ||
        nativeEntityRecord.createdAtMs !== victory.birth || marker?.token !== victory.token ||
        marker.opID !== victory.opID || marker.corporationID !== victory.corporationID ||
        marker.characterID !== victory.characterID || hull.itemID !== victory.hullItemID ||
        marker.dispatch?.scope?.targetID !== entityID || marker.dispatch.scope.nativeBirth !== victory.birth ||
        !options.detachedIssuedSource && scene.getEntityByID(source.itemID) !== source || scene.getEntityByID(entityID) !== shipEntity) {
      return { success: false, errorMsg: "ISSUED_WRECK_OWNER_MISMATCH" };
    }
    if (victory.authored) {
      const accepted = require("./nativeNpcDeathWrecks").commitAuthored(scene, shipEntity, {
        wreck: { ...wreckRecord, issuedVictory: victory }, items: manifestItems, rolledLootEntries,
        destroyedFighterCount, scope: marker.dispatch.scope,
      });
      if (accepted.success && !accepted.pendingCleanup) notifyDungeonEncounterEntityDestroyed(scene, shipEntity, nowMs);
      if (accepted.success && accepted.data) accepted.data.lootOutcome = { items: killmailItems };
      return accepted;
    }
    if (victory.retainedActor && (marker.dispatch.scope.retainedActor !== true ||
        victory.targetID !== entityID || victory.contentKey !== shipEntity.dungeonSiteContentKey ||
        victory.contentKey !== marker.dispatch.scope.siteContentKey ||
        !require("../../services/dungeon/corpCombatReceipts").ownsIssuedRetainedActor(scene, shipEntity))) {
      return { success: false, errorMsg: "ISSUED_RETAINED_ACTOR_MISMATCH" };
    }
    wreckRecord = { ...wreckRecord, issuedVictory: victory, transient: Boolean(victory.authored) };
  }
  if (!hasMiningCargo && nativeEntityRecord?.transient === false &&
      (victory || String(nativeEntityRecord.spawnGroupID || "").startsWith("crab:"))) {
    const accepted = require("./nativeNpcDeathWrecks").commit(scene, shipEntity, nativeEntityRecord, {
      wreck: wreckRecord, items: manifestItems, rolledLootEntries, destroyedFighterCount,
    });
    if (accepted.success) notifyDungeonEncounterEntityDestroyed(scene, shipEntity, nowMs);
    // LU: the killmail reads its items from lootOutcome (see buildNativeKillmailItem).
    if (accepted.success && accepted.data) accepted.data.lootOutcome = { items: killmailItems };
    return accepted;
  }

  if (!hasMiningCargo && nativeEntityRecord?.transient === true && wreckRecord.transient === true &&
      typeof shipEntity.captureIssuedOpCasualty === "function") {
    const accepted = require("./nativeNpcDeathWrecks").commit(scene, shipEntity, nativeEntityRecord, {
      wreck: wreckRecord, items: manifestItems, rolledLootEntries, destroyedFighterCount,
      captureLoss: shipEntity.captureIssuedOpCasualty,
    });
    if (accepted.success && accepted.data) {
      notifyDungeonEncounterEntityDestroyed(scene, shipEntity, nowMs);
      accepted.data.lootOutcome = { items: killmailItems };
    }
    return accepted;
  }

  if (hasMiningCargo) {
    const transfer = nativeNpcStore.commitMiningCargoWreckTransfer({ entityID,
      transient: shipEntity.transient === true, wreck: wreckRecord, items: manifestItems, cargo: miningCargoRows });
    if (!transfer.success) return transfer;
    wreckRecord = transfer.data.wreck;
  } else {
    const written = nativeNpcStore.upsertNativeWreck(wreckRecord, { transient: wreckRecord.transient });
    if (!written.success) return written;
    for (const item of manifestItems) {
      const result = nativeNpcStore.upsertNativeWreckItem(item, { transient: wreckRecord.transient });
      if (!result.success) { nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID); return result; }
    }
  }
  spatialTrace.recordWreckRecordCreated(scene, wreckRecord, {
    persistenceKind: wreckRecord.transient ? "native-transient-record" : "native-persisted-record",
  });

  let capsuleerIntent = null;
  if (shipEntity.livingUniverseActorID) {
    try {
      capsuleerIntent = capsuleerIntake.prepare(shipEntity,
        { wreckID: wreckRecord.wreckID, cargo: cargoDrops, fittedModules, killmailItems, destroyedFighterCount,
          rolledLootEntries: rolledLootEntries.map(({ typeID, name, quantity }) => ({ typeID, name, quantity })),
          wreck: wreckRecord, wreckItems: nativeNpcStore.listNativeWreckItemsForWreck(wreckRecord.wreckID) }, nowMs);
      if (capsuleerIntent) {
        wreckRecord.capsuleerOutcomeID = capsuleerIntent.id;
        const linked = nativeNpcStore.upsertNativeWreck(wreckRecord, { transient: wreckRecord.transient });
        if (!linked.success) throw Error(linked.errorMsg || "CAPSULEER_WRECK_LINK_PENDING");
      }
    } catch (error) {
      // A committed mining transfer is recovered from its record, not cascaded away.
      if (!hasMiningCargo) nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
      return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_PREPARE:${error.message}` };
    }
  }
  const removeResult = spaceRuntime.removeDynamicEntity(
    sceneDescriptor || normalizedSystemID,
    entityID,
    {
      sceneDescriptor: sceneDescriptor || undefined,
      allowSessionOwned: false,
      terminalDestructionEffectID: DESTRUCTION_EFFECT_EXPLOSION,
      capsuleerRemoval: capsuleerIntent ? "combat" : undefined,
      capsuleerOutcomeID: capsuleerIntent?.id,
    },
  );
  if (!removeResult.success) {
    // A fenced intent remains resumable even when scene removal refuses. A mining
    // transfer is already committed to this wreck and is recovered from the
    // transfer record, so only a wreck written without one is rolled back.
    if (!hasMiningCargo) nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
    return removeResult;
  }

  unregisterController(entityID);
  if (capsuleerIntent) {
    try { capsuleerIntake.confirm(capsuleerIntent.id, true, nowMs); }
    catch (error) {
      // The prepared intent owns replay. Do not expose its rolled loot before
      // confirmation: a later replay must not restore something already looted.
      return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_CONFIRM:${error.message}` };
    }
  }
  if (shipEntity.livingUniverseActorID && shipEntity.livingUniverseFlightID) {
    // The native cargo rows were read before removal. Only successful removal
    // proves this transfer to the already-created wreck actually happened.
    try {
      const result = require("./ambientTraffic/livingUniverseRuntime").missions
        .recordKnownSpaceIceDestruction(shipEntity, {
          kind: "destroyed-to-wreck", removalConfirmed: removeResult.success === true, sourceEntityID: entityID,
          wreckID: wreckRecord.wreckID, cargo: cargoDrops, fittedModules,
        }, nowMs);
      if (result?.errorMsg === "ICE_DESTRUCTION_RECEIPT_PERSISTENCE_PENDING" ||
          result?.errorMsg === "ICE_DESTRUCTION_RECEIPT_CONFLICT") {
        log.warn(`[NativeNpcWreck] ${result.errorMsg} entity=${entityID}`);
      }
    } catch (error) {
      log.warn(`[NativeNpcWreck] living ice destruction receipt failed entity=${entityID}: ${error.message}`);
    }
  }
  const storedRemoval = nativeNpcStore.removeNativeEntityCascade(entityID,
    capsuleerIntent ? { capsuleerRemoval: "combat", capsuleerOutcomeID: capsuleerIntent.id } : {});
  if (!storedRemoval.success) return storedRemoval;

  const wreckSpawnResult = spawnNativeWreck(
    normalizedSystemID,
    wreckRecord.wreckID,
    {
      scene,
    },
  );
  if (!wreckSpawnResult.success) {
    return wreckSpawnResult;
  }

  // Pass the entity object (not just the ID) so objective/fetch-trigger matching can
  // use its typeID/nameID/dunObjectID — required for dungeon-fetch trigger kills.
  notifyDungeonEncounterEntityDestroyed(scene, shipEntity || entityID, nowMs);

  return {
    success: true,
    data: {
      wreck: wreckRecord,
      shipID: entityID,
      destroyedFighterCount,
      // Read by killmailTracker.resolveKillmailItems. Without it the tracker
      // falls back to a wreck scan that cannot see a native wreck at all.
      lootOutcome: {
        items: killmailItems,
      },
      wreckItems: nativeNpcStore.listNativeWreckItemsForWreck(wreckRecord.wreckID),
      rolledLootEntries: rolledLootEntries.map((entry) => ({
        typeID: entry.typeID,
        name: entry.name,
        quantity: entry.quantity,
      })),
    },
  };
}

const commitCapsuleerDestruction = require("../../_secondary/capsuleerRecovery/nativeCommit").createNativeDestructionCommit({
  live: row => spaceRuntime.getSceneByDescriptor(buildNativeRecordSceneDescriptor(row.evidence.wreck))?.getEntityByID(row.sourceEntityID),
  stored: row => nativeNpcStore.getNativeEntity(row.sourceEntityID),
  remove(row) {
    const scene = spaceRuntime.getSceneByDescriptor(buildNativeRecordSceneDescriptor(row.evidence.wreck));
    if (!scene?.getEntityByID(row.sourceEntityID)) return true;
    return spaceRuntime.removeDynamicEntity(scene.sceneDescriptor || row.systemID, row.sourceEntityID,
      { allowSessionOwned: false, terminalDestructionEffectID: DESTRUCTION_EFFECT_EXPLOSION,
         capsuleerRemoval: "combat", capsuleerOutcomeID: row.id }).success === true;
  },
  wreck(row) {
    const prior = nativeNpcStore.getNativeWreck(row.evidence.wreckID);
    if (prior?.capsuleerOutcomeID && prior.capsuleerOutcomeID !== row.id) throw Error("CAPSULEER_WRECK_OWNER_COLLISION");
    const repository = require("../../gameStore/tableRepository").createTableRepository("in-space", { strict: true });
    repository.setTransientPath("npcWrecks", `/wrecks/${row.evidence.wreckID}`, false);
    if (!nativeNpcStore.upsertNativeWreck({ ...row.evidence.wreck, transient: false, capsuleerOutcomeID: row.id }, { force: true }).success) return false;
    for (const item of row.evidence.wreckItems) {
      repository.setTransientPath("npcWreckItems", `/items/${item.wreckItemID}`, false);
      if (!nativeNpcStore.upsertNativeWreckItem({ ...item, transient: false }, { force: true }).success) return false;
    }
    return true;
  },
  dropHull: row => nativeNpcStore.removeNativeEntityCascade(row.sourceEntityID,
    { capsuleerRemoval: "combat", capsuleerOutcomeID: row.id }).success === true,
  flush: () => require("../../gameStore/tableRepository").createTableRepository("in-space", { strict: true })
    .flushTablesSync(["npcEntities", "npcModules", "npcCargo", "npcRuntimeControllers", "npcWrecks", "npcWreckItems"]).success === true,
});

const killProfile = require("../../_secondary/killProfile");
populateNativeFittedDrops = killProfile.wrapPhase("loot", populateNativeFittedDrops);
populateNativeCargoDrops = killProfile.wrapPhase("loot", populateNativeCargoDrops);
populateNativeRolledLoot = killProfile.wrapPhase("loot", populateNativeRolledLoot);
spawnNativeWreck = killProfile.wrapPhase("wreck", spawnNativeWreck);
notifyDungeonEncounterEntityDestroyed = killProfile.wrapPhase("dungeon", notifyDungeonEncounterEntityDestroyed);
destroyNativeNpcEntityWithWreck = killProfile.wrapDestruction(destroyNativeNpcEntityWithWreck, "wreck");

module.exports = {
  commitCapsuleerDestruction,
  buildNativeWreckRuntimeEntity,
  prepareIncursionDeathWreck,
  projectIncursionDeathWreck,
  refreshNativeWreckRuntimeEntity,
  spawnNativeWreck,
  restoreMiningCargoWrecksForScene,
  destroyNativeWreck,
  addNativeWreckItem,
  transferNativeWreckItemToCharacterLocation,
  transferNativeWreckOwnership,
  destroyNativeNpcEntityWithWreck,
  warmNativeNpcWreckType,
  _testing: {
    resolveNpcSentryAmmoCandidates,
    buildNativeLootWreckItems,
  },
};
