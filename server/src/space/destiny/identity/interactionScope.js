"use strict";

const {
  entityIDsEqual,
  normalizeNonNegativeInt64,
  normalizePersistentEntityID,
  toJSONSafeEntityID,
} = require("./entityID.js");

const INVALID_ENTITY_SCOPE_IDENTITY = "invalid-entity-interaction-scope";

const AIR_SCOPE_ID_FIELDS = Object.freeze([
  "airNpeOwnerCharacterID",
  "airNpeOperationID",
  "airNpeInstanceID",
]);

const ABYSSAL_SCOPE_ID_FIELDS = Object.freeze([
  "abyssalRunID",
  "evejsAbyssalInstanceID",
  "evejsAbyssalPocketInstanceID",
]);

const ABYSSAL_ROOM_INDEX_FIELDS = Object.freeze([
  "abyssalRoomIndex",
  "evejsAbyssalRoomIndex",
]);

const DUNGEON_BOOLEAN_MARKERS = Object.freeze([
  "dungeonMaterializedContainer",
  "dungeonMaterializedSiteContent",
  "dungeonSiteContentBonus",
  "dungeonSiteContentFailureExplodes",
  "dungeonSiteContentPersistsAfterResponse",
]);

const DUNGEON_TEXT_MARKERS = Object.freeze([
  "dungeonEncounterKey",
  "dungeonSpawnEntryKey",
  "dungeonSiteContentKey",
  "dungeonSiteContentRole",
  "dungeonSiteContentAnalyzer",
  "dungeonSiteContentTrigger",
  "dungeonSiteContentLootProfile",
  "dungeonSiteContentHackingDifficulty",
]);

const AIR_BOOLEAN_MARKERS = Object.freeze([
  "airNpeBoardingShipPresentation",
  "airNpeTutorialDebris",
  "airNpeHostile",
]);

const DUNGEON_INSTANCE_ID_FIELDS = Object.freeze([
  "dungeonCurrentInstanceID",
  "dungeonSiteInstanceID",
]);

const DUNGEON_SITE_ID_FIELDS = Object.freeze([
  "dungeonCurrentSiteID",
  "dungeonSiteID",
]);

// AIR_SCOPE_ID_FIELDS is the union of these three; the resolver needs each one
// answered separately, so they are named separately.
const AIR_INSTANCE_ID_FIELDS = Object.freeze(["airNpeInstanceID"]);
const AIR_OWNER_ID_FIELDS = Object.freeze(["airNpeOwnerCharacterID"]);
const AIR_OPERATION_ID_FIELDS = Object.freeze(["airNpeOperationID"]);

const DUNGEON_TRACKER_DUNGEON_ID_FIELDS = Object.freeze([
  "dungeonCurrentDungeonID",
]);

const DUNGEON_TRACKER_ROOM_ID_FIELDS = Object.freeze([
  "dungeonCurrentRoomID",
]);

const DUNGEON_CONTENT_ARRAY_MARKERS = Object.freeze([
  "dungeonSiteContentExplicitLoot",
  "dungeonSiteContentLootTags",
]);

const AIR_TEXT_MARKERS = Object.freeze([
  "airNpeHostileWave",
]);

const DUNGEON_TRACKER_TEXT_FIELDS = Object.freeze([
  "dungeonCurrentRoomKey",
]);

const DUNGEON_TRACKER_ARRAY_FIELDS = Object.freeze([
  "dungeonCurrentRoomPosition",
]);

// Every field name resolveEntityInteractionScope reads off a scope container,
// gathered from the same lists the resolver itself uses so the two cannot
// drift. The fast-path guard below is built from this and nothing else: adding
// a field to any list above teaches the guard about it automatically.
const SCOPE_BEARING_FIELDS = Object.freeze([...new Set([
  ...DUNGEON_INSTANCE_ID_FIELDS,
  ...DUNGEON_SITE_ID_FIELDS,
  ...DUNGEON_TRACKER_DUNGEON_ID_FIELDS,
  ...DUNGEON_TRACKER_ROOM_ID_FIELDS,
  ...DUNGEON_TRACKER_TEXT_FIELDS,
  ...DUNGEON_TRACKER_ARRAY_FIELDS,
  ...DUNGEON_BOOLEAN_MARKERS,
  ...DUNGEON_TEXT_MARKERS,
  ...DUNGEON_CONTENT_ARRAY_MARKERS,
  ...ABYSSAL_SCOPE_ID_FIELDS,
  ...ABYSSAL_ROOM_INDEX_FIELDS,
  ...AIR_SCOPE_ID_FIELDS,
  ...AIR_BOOLEAN_MARKERS,
  ...AIR_TEXT_MARKERS,
])]);

const UNSCOPED_INTERACTION_SCOPE = Object.freeze({
  abyssalInstanceID: null,
  abyssalRoomIndex: null,
  airInstanceID: null,
  airOperationID: null,
  airOwnerCharacterID: null,
  dungeonInstanceID: null,
  dungeonSiteID: null,
  hasAbyssalScope: false,
  hasAbyssalRoomScope: false,
  hasAirScope: false,
  hasDungeonScope: false,
  scoped: false,
});

function getScopeMetadataContainers(entity) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
    return [];
  }
  const containers = [entity];
  if (
    entity.spaceState &&
    typeof entity.spaceState === "object" &&
    !Array.isArray(entity.spaceState) &&
    entity.spaceState !== entity
  ) {
    containers.push(entity.spaceState);
  }
  return containers;
}

function containerHasIdentityValue(container, fieldName) {
  return Boolean(
    container &&
    Object.hasOwn(container, fieldName) &&
    container[fieldName] !== null &&
    container[fieldName] !== undefined
  );
}

function hasIdentityValueIn(containers, fieldName) {
  for (const container of containers) {
    if (containerHasIdentityValue(container, fieldName)) {
      return true;
    }
  }
  return false;
}

function hasIdentityValue(entity, fieldName) {
  return hasIdentityValueIn(getScopeMetadataContainers(entity), fieldName);
}

// The container list is the caller's, not this function's. resolveEntityInteractionScope
// asks fifteen of these questions about one entity and used to rebuild the list
// for every one of them.
function resolveExactIdentityAliasesIn(containers, fieldNames, allowZero) {
  let present = false;
  let value = null;
  const normalizeIdentity = allowZero === true
    ? normalizeNonNegativeInt64
    : normalizePersistentEntityID;
  for (const container of containers) {
    for (const fieldName of fieldNames) {
      if (!containerHasIdentityValue(container, fieldName)) {
        continue;
      }
      present = true;
      const candidate = normalizeIdentity(container[fieldName]);
      if (
        candidate === null ||
        (value !== null && !entityIDsEqual(value, candidate))
      ) {
        return { present, valid: false, value: null };
      }
      value = candidate;
    }
  }
  return { present, valid: true, value };
}

function resolveExactIdentityAliases(entity, fieldNames, options = {}) {
  return resolveExactIdentityAliasesIn(
    getScopeMetadataContainers(entity),
    fieldNames,
    options.allowZero === true,
  );
}

function mergeExactIdentity(currentValue, rawValue) {
  const candidate = normalizePersistentEntityID(rawValue);
  if (
    candidate === null ||
    (currentValue !== null && !entityIDsEqual(currentValue, candidate))
  ) {
    return { valid: false, value: null };
  }
  return { valid: true, value: candidate };
}

function mergeAbyssalSceneKey(currentValue, rawSceneKey) {
  const sceneKey = String(rawSceneKey || "").trim();
  if (!sceneKey.startsWith("abyssal-run:")) {
    return { present: false, valid: true, value: currentValue };
  }
  const match = /^abyssal-run:([1-9]\d*)$/.exec(sceneKey);
  if (!match) {
    return { present: true, valid: false, value: null };
  }
  const merged = mergeExactIdentity(currentValue, match[1]);
  return { present: true, ...merged };
}

function resolveAbyssalInteractionIdentityIn(containers) {
  const explicitIdentity = resolveExactIdentityAliasesIn(
    containers,
    ABYSSAL_SCOPE_ID_FIELDS,
    false,
  );
  let present = explicitIdentity.present;
  let valid = explicitIdentity.valid;
  let value = explicitIdentity.value;

  function merge(rawValue) {
    const merged = mergeExactIdentity(value, rawValue);
    valid = valid && merged.valid;
    value = merged.valid ? merged.value : null;
  }

  function inspectSceneContainer(container) {
    if (!container || typeof container !== "object" || Array.isArray(container)) {
      return;
    }
    const sceneKind = String(container.sceneKind || "").trim();
    const instanceScope = String(container.instanceScope || "").trim();
    const isAbyssalScene = sceneKind === "abyssal" || instanceScope === "abyssal";
    const sceneKeyResult = mergeAbyssalSceneKey(value, container.sceneKey);
    if (sceneKeyResult.present) {
      present = true;
      valid = valid && sceneKeyResult.valid;
      value = sceneKeyResult.valid ? sceneKeyResult.value : null;
    }
    if (!isAbyssalScene) {
      return;
    }
    present = true;
    if (
      String(container.sceneKey || "").trim() &&
      !sceneKeyResult.present
    ) {
      valid = false;
    }
    let sceneIdentityPresent = false;
    for (const fieldName of ["instanceID", "runID"]) {
      if (!containerHasIdentityValue(container, fieldName)) {
        continue;
      }
      sceneIdentityPresent = true;
      merge(container[fieldName]);
    }
    if (!sceneIdentityPresent && !sceneKeyResult.present && value === null) {
      valid = false;
    }
  }

  for (const container of containers) {
    inspectSceneContainer(container);
    if (
      container.sceneDescriptor &&
      typeof container.sceneDescriptor === "object" &&
      !Array.isArray(container.sceneDescriptor)
    ) {
      inspectSceneContainer(container.sceneDescriptor);
    }
  }

  return {
    present,
    valid: Boolean(valid && (!present || value !== null)),
    value,
  };
}

function hasDungeonContentMarkerIn(containers) {
  for (const container of containers) {
    for (const fieldName of DUNGEON_BOOLEAN_MARKERS) {
      if (container[fieldName] === true) {
        return true;
      }
    }
    for (const fieldName of DUNGEON_TEXT_MARKERS) {
      if (String(container[fieldName] || "").trim()) {
        return true;
      }
    }
    for (const fieldName of DUNGEON_CONTENT_ARRAY_MARKERS) {
      if (Array.isArray(container[fieldName])) {
        return true;
      }
    }
  }
  return false;
}

function hasDungeonContentMarker(entity) {
  return hasDungeonContentMarkerIn(getScopeMetadataContainers(entity));
}

function hasAirContentMarkerIn(containers) {
  for (const container of containers) {
    for (const fieldName of AIR_BOOLEAN_MARKERS) {
      if (container[fieldName] === true) {
        return true;
      }
    }
    for (const fieldName of AIR_TEXT_MARKERS) {
      if (String(container[fieldName] || "").trim()) {
        return true;
      }
    }
  }
  return false;
}

function hasAirContentMarker(entity) {
  return hasAirContentMarkerIn(getScopeMetadataContainers(entity));
}

function hasScopeTextValueIn(containers, fieldName) {
  for (const container of containers) {
    if (String(container[fieldName] || "").trim()) {
      return true;
    }
  }
  return false;
}

function hasScopeArrayValueIn(containers, fieldName) {
  for (const container of containers) {
    if (Array.isArray(container[fieldName])) {
      return true;
    }
  }
  return false;
}

// Only a scene container can carry abyssal context implicitly, through its kind
// or its key, rather than through a field the guard below can simply look up.
function containerCarriesAbyssalSceneContext(container) {
  if (!container || typeof container !== "object" || Array.isArray(container)) {
    return false;
  }
  return Boolean(
    String(container.sceneKind || "").trim() === "abyssal" ||
    String(container.instanceScope || "").trim() === "abyssal" ||
    String(container.sceneKey || "").trim().startsWith("abyssal-run:")
  );
}

function containerCarriesNoInteractionScope(container) {
  for (const fieldName of SCOPE_BEARING_FIELDS) {
    const value = container[fieldName];
    if (value !== undefined && value !== null) {
      return false;
    }
  }
  return Boolean(
    !containerCarriesAbyssalSceneContext(container) &&
    !containerCarriesAbyssalSceneContext(container.sceneDescriptor)
  );
}

// True only when nothing on the entity can produce a scope, so all fifteen
// passes below would report "absent" and the answer is fixed. Deliberately
// conservative in one direction: a field that is present but empty, or reached
// through a prototype, falls through to the full resolution and costs what it
// always did. Being wrong the other way would hide an entity from a pilot who
// should see it, so the guard never decides "unscoped" from a partial read.
//
// It walks the same two containers getScopeMetadataContainers would return, but
// without building the array, because the array is the allocation this guard
// exists to avoid. `interactionScopeContainerWalkMatchesForTesting` pins the
// two walks against each other.
function carriesNoInteractionScope(entity) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
    return true;
  }
  if (!containerCarriesNoInteractionScope(entity)) {
    return false;
  }
  const spaceState = entity.spaceState;
  if (
    spaceState &&
    typeof spaceState === "object" &&
    !Array.isArray(spaceState) &&
    spaceState !== entity
  ) {
    return containerCarriesNoInteractionScope(spaceState);
  }
  return true;
}

function resolveEntityInteractionScope(entity) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
    return { scoped: false, valid: false };
  }

  const notInvalidated = Boolean(
    entity.entityInteractionScopeInvalid !== true &&
    entity.playerCompanionScopeInvalid !== true
  );
  // Nearly every ball in a fleet fight carries no scope at all, and answering
  // that from the guard costs one pass instead of fifteen and allocates
  // nothing.
  if (carriesNoInteractionScope(entity)) {
    return { ...UNSCOPED_INTERACTION_SCOPE, valid: notInvalidated };
  }

  // One container list for the whole resolution. Every helper below takes it
  // rather than rebuilding it.
  const containers = getScopeMetadataContainers(entity);
  const dungeonInstance = resolveExactIdentityAliasesIn(
    containers,
    DUNGEON_INSTANCE_ID_FIELDS,
    false,
  );
  const abyssalInstance = resolveAbyssalInteractionIdentityIn(containers);
  const abyssalRoom = resolveExactIdentityAliasesIn(
    containers,
    ABYSSAL_ROOM_INDEX_FIELDS,
    false,
  );
  const dungeonAuthorityConflict = Boolean(
    dungeonInstance.value !== null &&
    abyssalInstance.value !== null &&
    !entityIDsEqual(dungeonInstance.value, abyssalInstance.value)
  );
  const effectiveDungeonInstanceID = dungeonInstance.value !== null
    ? dungeonInstance.value
    : abyssalInstance.value;
  const dungeonSite = resolveExactIdentityAliasesIn(
    containers,
    DUNGEON_SITE_ID_FIELDS,
    false,
  );
  const airInstance = resolveExactIdentityAliasesIn(
    containers,
    AIR_INSTANCE_ID_FIELDS,
    false,
  );
  const airOwner = resolveExactIdentityAliasesIn(
    containers,
    AIR_OWNER_ID_FIELDS,
    false,
  );
  const airOperation = resolveExactIdentityAliasesIn(
    containers,
    AIR_OPERATION_ID_FIELDS,
    false,
  );
  const playerTrackerIdentities = [
    resolveExactIdentityAliasesIn(
      containers,
      DUNGEON_TRACKER_DUNGEON_ID_FIELDS,
      false,
    ),
    resolveExactIdentityAliasesIn(
      containers,
      DUNGEON_TRACKER_ROOM_ID_FIELDS,
      true,
    ),
  ];
  const hasPlayerTrackerContext = Boolean(
    entity.kind === "ship" &&
    (
      playerTrackerIdentities.some((identity) => identity.present) ||
      hasIdentityValueIn(containers, "dungeonCurrentSiteID") ||
      hasScopeTextValueIn(containers, "dungeonCurrentRoomKey") ||
      hasScopeArrayValueIn(containers, "dungeonCurrentRoomPosition")
    )
  );
  const dungeonMarker = hasDungeonContentMarkerIn(containers);
  const airMarker = hasAirContentMarkerIn(containers);
  const hasDungeonScope = Boolean(
    dungeonMarker ||
    dungeonInstance.present ||
    abyssalInstance.present ||
    dungeonSite.present ||
    hasPlayerTrackerContext
  );
  const hasAirScope = Boolean(
    airMarker ||
    airInstance.present ||
    airOwner.present ||
    airOperation.present
  );
  const scoped = hasDungeonScope || hasAirScope;
  const hasDungeonAuthority = effectiveDungeonInstanceID !== null;
  const hasAirAuthority = Boolean(
    airInstance.value !== null || airOwner.value !== null
  );
  const valid = Boolean(
    notInvalidated &&
    dungeonInstance.valid &&
    abyssalInstance.valid &&
    abyssalRoom.valid &&
    (!abyssalRoom.present || abyssalInstance.value !== null) &&
    !dungeonAuthorityConflict &&
    dungeonSite.valid &&
    airInstance.valid &&
    airOwner.valid &&
    airOperation.valid &&
    playerTrackerIdentities.every((identity) => identity.valid) &&
    (!hasPlayerTrackerContext || hasDungeonAuthority) &&
    (!dungeonMarker || hasDungeonAuthority) &&
    (!dungeonSite.present || hasDungeonAuthority) &&
    (!airMarker || hasAirAuthority) &&
    (!airOperation.present || hasAirAuthority) &&
    (!scoped || hasDungeonAuthority || hasAirAuthority)
  );

  return {
    abyssalInstanceID: abyssalInstance.value,
    abyssalRoomIndex: abyssalRoom.value,
    airInstanceID: airInstance.value,
    airOperationID: airOperation.value,
    airOwnerCharacterID: airOwner.value,
    dungeonInstanceID: effectiveDungeonInstanceID,
    dungeonSiteID: dungeonSite.value,
    hasAbyssalScope: abyssalInstance.present,
    hasAbyssalRoomScope: abyssalRoom.present,
    hasAirScope,
    hasDungeonScope,
    scoped,
    valid,
  };
}

function resolveEntityActorCharacterID(entity, session = null) {
  const character = resolveExactIdentityAliases(entity, [
    "characterID",
    "pilotCharacterID",
  ]);
  const owner = resolveExactIdentityAliases(entity, ["ownerID"]);
  const sessionCharacter = resolveExactIdentityAliases(session, [
    "characterID",
    "charID",
    "charid",
  ]);
  if (!character.valid || !owner.valid || !sessionCharacter.valid) {
    return null;
  }

  let resolved = character.value;
  for (const candidate of [sessionCharacter.value, owner.value]) {
    if (candidate === null) {
      continue;
    }
    if (resolved !== null && !entityIDsEqual(resolved, candidate)) {
      return null;
    }
    resolved = candidate;
  }
  return resolved;
}

function entityMatchesOwnerScope(entity, scope, ownerCharacterID) {
  if (ownerCharacterID === null) {
    return true;
  }
  if (
    scope.airOwnerCharacterID !== null &&
    entityIDsEqual(scope.airOwnerCharacterID, ownerCharacterID)
  ) {
    return true;
  }
  const actorCharacterID = resolveEntityActorCharacterID(
    entity,
    entity && entity.session,
  );
  return Boolean(
    actorCharacterID !== null &&
    entityIDsEqual(actorCharacterID, ownerCharacterID)
  );
}

// Rats and mineable resources are shared world targets.  A dungeon instance
// describes where they were materialized, but it must never turn the target
// into a character-owned object.  Keep the predicate independent of ownerID:
// NPC corporations can still be the presentation owner, and a malformed
// imported owner must not recreate a per-player permission boundary.
function isSharedPveTarget(entity) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
    return false;
  }
  if (entity.nativeNpc === true || entity.nativeNpcOccupied === true) {
    return true;
  }
  if (entity.dungeonMaterializedMiningRock === true) {
    return true;
  }
  const kind = String(entity.kind || "").trim().toLowerCase();
  return kind === "asteroid" || kind === "icechunk" || kind === "gascloud";
}

function canEntitiesInteractLocally(sourceEntity, targetEntity) {
  if (!sourceEntity || !targetEntity) {
    return false;
  }
  const sourceScope = resolveEntityInteractionScope(sourceEntity);
  const targetScope = resolveEntityInteractionScope(targetEntity);
  if (!sourceScope.valid || !targetScope.valid) {
    return false;
  }

  if (sourceScope.hasAbyssalScope || targetScope.hasAbyssalScope) {
    if (
      sourceScope.abyssalInstanceID === null ||
      targetScope.abyssalInstanceID === null ||
      !entityIDsEqual(
        sourceScope.abyssalInstanceID,
        targetScope.abyssalInstanceID,
      ) ||
      !sourceScope.hasAbyssalRoomScope ||
      !targetScope.hasAbyssalRoomScope ||
      sourceScope.abyssalRoomIndex === null ||
      targetScope.abyssalRoomIndex === null ||
      !entityIDsEqual(
        sourceScope.abyssalRoomIndex,
        targetScope.abyssalRoomIndex,
      )
    ) {
      return false;
    }
  }

  // Dungeon/site instances are SHARED space, not private pockets. A site tag
  // records which anomaly, belt or mission pocket an entity belongs to; it is
  // not an isolation boundary. Gating interaction on it split every grid in
  // two: a pilot who warped in from the scanner carries the site's instance
  // ID and everything untagged on that grid - Customs Offices, structures,
  // belt rocks, generated ice, other players who arrived by bookmark - became
  // unlockable, unshootable and undockable, while a pilot who arrived without
  // the tag could not touch the site contents at all. Both directions are
  // wrong: eve.js has exactly one private lane (AIR/NPE, owner-scoped, below),
  // and dungeon scope is not it. Visibility is a separate question and is
  // still decided by canSessionSeeDungeonScopedEntity.
  if (!sourceScope.hasAirScope && !targetScope.hasAirScope) {
    return true;
  }

  if (
    sourceScope.airInstanceID !== null &&
    targetScope.airInstanceID !== null &&
    !entityIDsEqual(sourceScope.airInstanceID, targetScope.airInstanceID)
  ) {
    return false;
  }
  if (
    sourceScope.airInstanceID !== null &&
    targetScope.airInstanceID === null &&
    !entityMatchesOwnerScope(
      targetEntity,
      targetScope,
      sourceScope.airOwnerCharacterID,
    )
  ) {
    return false;
  }
  if (
    sourceScope.airInstanceID === null &&
    targetScope.airInstanceID !== null &&
    !entityMatchesOwnerScope(
      sourceEntity,
      sourceScope,
      targetScope.airOwnerCharacterID,
    )
  ) {
    return false;
  }
  if (
    sourceScope.airOperationID !== null &&
    targetScope.airOperationID !== null &&
    !entityIDsEqual(sourceScope.airOperationID, targetScope.airOperationID)
  ) {
    return false;
  }
  if (
    !entityMatchesOwnerScope(
      targetEntity,
      targetScope,
      sourceScope.airOwnerCharacterID,
    ) ||
    !entityMatchesOwnerScope(
      sourceEntity,
      sourceScope,
      targetScope.airOwnerCharacterID,
    )
  ) {
    return false;
  }

  return true;
}

function canEntityDiscoverTarget(observerEntity, targetEntity) {
  if (!observerEntity || !targetEntity) {
    return false;
  }
  const observerScope = resolveEntityInteractionScope(observerEntity);
  const targetScope = resolveEntityInteractionScope(targetEntity);
  if (!observerScope.valid || !targetScope.valid) {
    return false;
  }
  if (observerScope.hasAbyssalScope || targetScope.hasAbyssalScope) {
    return canEntitiesInteractLocally(observerEntity, targetEntity);
  }
  if (!targetScope.scoped) {
    return true;
  }
  return canEntitiesInteractLocally(observerEntity, targetEntity);
}

function buildChildEntityScopeMetadata(sourceEntity) {
  const scope = resolveEntityInteractionScope(sourceEntity);
  if (!scope.valid) {
    return {
      dungeonSiteInstanceID: INVALID_ENTITY_SCOPE_IDENTITY,
    };
  }
  if (!scope.scoped) {
    return {};
  }

  const metadata = {};
  for (const [fieldName, value] of [
    ["airNpeOwnerCharacterID", scope.airOwnerCharacterID],
    ["airNpeOperationID", scope.airOperationID],
    ["airNpeInstanceID", scope.airInstanceID],
    ["abyssalRunID", scope.abyssalInstanceID],
    ["evejsAbyssalInstanceID", scope.abyssalInstanceID],
    ["evejsAbyssalPocketInstanceID", scope.abyssalInstanceID],
    ["abyssalRoomIndex", scope.abyssalRoomIndex],
    ["evejsAbyssalRoomIndex", scope.abyssalRoomIndex],
    ["dungeonSiteID", scope.dungeonSiteID],
    ["dungeonSiteInstanceID", scope.dungeonInstanceID],
  ]) {
    if (value !== null) {
      metadata[fieldName] = toJSONSafeEntityID(value);
    }
  }
  return metadata;
}

function buildPlayerEgoScopeMetadata(sourceEntity) {
  const scope = resolveEntityInteractionScope(sourceEntity);
  if (!scope.valid) {
    return {
      dungeonCurrentInstanceID: INVALID_ENTITY_SCOPE_IDENTITY,
    };
  }

  const metadata = {};
  for (const [fieldName, value] of [
    ["airNpeOwnerCharacterID", scope.airOwnerCharacterID],
    ["airNpeOperationID", scope.airOperationID],
    ["airNpeInstanceID", scope.airInstanceID],
    ["abyssalRunID", scope.abyssalInstanceID],
    ["evejsAbyssalInstanceID", scope.abyssalInstanceID],
    ["evejsAbyssalPocketInstanceID", scope.abyssalInstanceID],
    ["abyssalRoomIndex", scope.abyssalRoomIndex],
    ["evejsAbyssalRoomIndex", scope.abyssalRoomIndex],
  ]) {
    if (value !== null) {
      metadata[fieldName] = toJSONSafeEntityID(value);
    }
  }

  if (!hasIdentityValue(sourceEntity, "dungeonCurrentInstanceID")) {
    return metadata;
  }
  metadata.dungeonCurrentInstanceID = toJSONSafeEntityID(
    scope.dungeonInstanceID,
  );

  for (const fieldName of [
    "dungeonCurrentDungeonID",
    "dungeonCurrentSiteID",
    "dungeonCompletedNotifiedInstanceID",
  ]) {
    if (!hasIdentityValue(sourceEntity, fieldName)) {
      continue;
    }
    const value = normalizePersistentEntityID(sourceEntity[fieldName]);
    metadata[fieldName] = value === null
      ? INVALID_ENTITY_SCOPE_IDENTITY
      : toJSONSafeEntityID(value);
  }

  if (hasIdentityValue(sourceEntity, "dungeonCurrentRoomID")) {
    const roomID = normalizeNonNegativeInt64(
      sourceEntity.dungeonCurrentRoomID,
    );
    metadata.dungeonCurrentRoomID = roomID === null
      ? INVALID_ENTITY_SCOPE_IDENTITY
      : toJSONSafeEntityID(roomID);
  }
  const roomKey = String(sourceEntity.dungeonCurrentRoomKey || "").trim();
  if (roomKey) {
    metadata.dungeonCurrentRoomKey = roomKey;
  }
  if (
    Array.isArray(sourceEntity.dungeonCurrentRoomPosition) &&
    sourceEntity.dungeonCurrentRoomPosition.length >= 3
  ) {
    metadata.dungeonCurrentRoomPosition = sourceEntity
      .dungeonCurrentRoomPosition
      .slice(0, 3)
      .map((value) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : 0;
      });
  }
  const updatedAtMs = Number(sourceEntity.dungeonCurrentUpdatedAtMs);
  if (Number.isFinite(updatedAtMs) && updatedAtMs > 0) {
    metadata.dungeonCurrentUpdatedAtMs = updatedAtMs;
  }
  return metadata;
}

module.exports = {
  ABYSSAL_ROOM_INDEX_FIELDS,
  ABYSSAL_SCOPE_ID_FIELDS,
  AIR_SCOPE_ID_FIELDS,
  INVALID_ENTITY_SCOPE_IDENTITY,
  SCOPE_BEARING_FIELDS,
  // Exported so the fast path can be tested for what it skips, not only for
  // what it answers.
  carriesNoInteractionScopeForTesting: carriesNoInteractionScope,
  getScopeMetadataContainersForTesting: getScopeMetadataContainers,
  buildChildEntityScopeMetadata,
  buildPlayerEgoScopeMetadata,
  canEntitiesInteractLocally,
  canEntityDiscoverTarget,
  hasAirContentMarker,
  hasDungeonContentMarker,
  isSharedPveTarget,
  resolveEntityActorCharacterID,
  resolveEntityInteractionScope,
};
