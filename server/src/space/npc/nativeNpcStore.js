"use strict";

const { cloneValue: walkCloneValue } = require("../../common/clone");
const path = require("path");
const miningCargoOwnerInstanceID = require("node:crypto").randomUUID();

// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "in-space"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("in-space", { strict: true });
const {
  normalizePersistentEntityID,
  toJSONSafeEntityID,
} = require(path.join(__dirname, "../destiny/identity/entityID"));
const {
  buildChildEntityScopeMetadata,
  resolveEntityInteractionScope,
} = require(path.join(__dirname, "../destiny/identity/interactionScope"));

const TABLE = Object.freeze({
  ENTITIES: "npcEntities",
  MODULES: "npcModules",
  CARGO: "npcCargo",
  CONTROLLERS: "npcRuntimeControllers",
  WRECKS: "npcWrecks",
  WRECK_ITEMS: "npcWreckItems",
});

const ROOT = Object.freeze({
  [TABLE.ENTITIES]: {
    nextEntityID: 980000000000,
    entities: {},
  },
  [TABLE.MODULES]: {
    nextModuleID: 980100000000,
    modules: {},
  },
  [TABLE.CARGO]: {
    nextCargoID: 980200000000,
    cargo: {},
  },
  [TABLE.CONTROLLERS]: {
    controllers: {},
  },
  [TABLE.WRECKS]: {
    nextWreckID: 980300000000,
    wrecks: {},
  },
  [TABLE.WRECK_ITEMS]: {
    nextWreckItemID: 980400000000,
    items: {},
  },
});

// Each table owns a 100M-wide block of IDs beginning at its ROOT counter, and
// the two allocation modes split that block in half. Durable IDs advance from
// the persisted counter in the lower half. Transient IDs restart at the fixed
// upper-half base below on every process and are never written back to the
// store, so the two sequences can never mint the same ID: a table would need
// fifty million durable rows before the halves could meet. Reissuing transient
// IDs each boot is deliberate; consumers scope their idempotency keys to the
// boot that issued the ID.
const TRANSIENT_ID_BASES = Object.freeze({
  [TABLE.ENTITIES]: 980050000000,
  [TABLE.MODULES]: 980150000000,
  [TABLE.CARGO]: 980250000000,
  [TABLE.WRECKS]: 980350000000,
  [TABLE.WRECK_ITEMS]: 980450000000,
});

const transientCounters = {
  [TABLE.ENTITIES]: null,
  [TABLE.MODULES]: null,
  [TABLE.CARGO]: null,
  [TABLE.WRECKS]: null,
  [TABLE.WRECK_ITEMS]: null,
};

// byEntityID is the source of truth once loaded. A write only marks the
// ordered list stale; it is rebuilt on the next listNativeControllers call, so
// a mass despawn no longer filters and re-sorts every controller per NPC.
const controllerCache = {
  loaded: false,
  oneRowPerEntity: false,
  all: null,
  bySystem: new Map(),
  byEntityID: new Map(),
};

// Membership only: live rows stay in the store, and revisions detect external
// writes or restored tables. Normal inventory writes maintain the index.
const ownerIndexes = new Map();

function currentOwnerIndex(tableName, collection) {
  const index = ownerIndexes.get(tableName);
  if (index && index.collection === collection &&
      index.revision === database.getTableMutationRevision(tableName)) return index;
  ownerIndexes.delete(tableName);
  return null;
}

function addOwnerRow(index, ownerID, rowID) {
  let rows = index.byOwner.get(ownerID);
  if (!rows) index.byOwner.set(ownerID, rows = new Set());
  rows.add(rowID);
}

function updateOwnerIndex(tableName, index, rowID, previousOwnerID, result) {
  if (!index) return;
  if (!result.success) {
    ownerIndexes.delete(tableName);
    return;
  }
  const previousRows = index.byOwner.get(previousOwnerID);
  if (previousRows) {
    previousRows.delete(rowID);
    if (!previousRows.size) index.byOwner.delete(previousOwnerID);
  }
  const row = index.collection[rowID];
  if (row) addOwnerRow(index, toPositiveInt(row[index.ownerFieldName], 0), rowID);
  index.revision = database.getTableMutationRevision(tableName);
}

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function invalidateControllerCache() {
  controllerCache.loaded = false;
  controllerCache.all = null;
  controllerCache.bySystem.clear();
  controllerCache.byEntityID.clear();
}

// Adapted from ciefa/evejs-ciefa-fork 84136a92a1958118af2f9bc2888012a699fe2434.
// A row write replaces its cached copy; unrelated systems keep their arrays.
function updateControllerCache(entityID, controllerRecord = null) {
  if (!controllerCache.loaded) return;
  if (!controllerCache.oneRowPerEntity) {
    // Rows whose entityID does not match one key each cannot be rebuilt from
    // byEntityID, so reload them from the store instead.
    invalidateControllerCache();
    return;
  }
  const key = String(entityID);
  const previous = controllerCache.byEntityID.get(key);
  const next = controllerRecord ? cloneValue(controllerRecord) : null;
  controllerCache.all = null;
  if (next) {
    controllerCache.byEntityID.set(key, next);
  } else {
    controllerCache.byEntityID.delete(key);
  }
  if (previous) controllerCache.bySystem.delete(toPositiveInt(previous.systemID, 0));
  if (next) controllerCache.bySystem.delete(toPositiveInt(next.systemID, 0));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const INVALID_PERSISTENT_IDENTITY = "invalid-persistent-identity";
const NATIVE_SCOPE_ID_FIELDS = Object.freeze([
  "airNpeOwnerCharacterID",
  "airNpeOperationID",
  "airNpeInstanceID",
  "dungeonSiteID",
  "dungeonSiteInstanceID",
]);
const NATIVE_SCOPE_BOOLEAN_FIELDS = Object.freeze([
  "airNpeBoardingShipPresentation",
  "airNpeTutorialDebris",
  "airNpeHostile",
  "dungeonMaterializedContainer",
  "dungeonMaterializedSiteContent",
  "dungeonSiteContentBonus",
  "dungeonSiteContentFailureExplodes",
  "dungeonSiteContentPersistsAfterResponse",
]);
const NATIVE_SCOPE_TEXT_FIELDS = Object.freeze([
  "airNpeHostileWave",
  "dungeonEncounterKey",
  "dungeonSpawnEntryKey",
  "dungeonObjectiveTargetKey",
  "dungeonSiteContentKey",
  "dungeonSiteContentRole",
  "dungeonSiteContentAnalyzer",
  "dungeonSiteContentTrigger",
  "dungeonSiteContentLootProfile",
  "dungeonSiteContentHackingDifficulty",
]);
const NATIVE_SCOPE_ARRAY_FIELDS = Object.freeze([
  "dungeonSiteContentExplicitLoot",
  "dungeonSiteContentLootTags",
]);
const NATIVE_DUNGEON_BOOLEAN_MARKERS = new Set([
  "dungeonMaterializedContainer",
  "dungeonMaterializedSiteContent",
  "dungeonSiteContentBonus",
  "dungeonSiteContentFailureExplodes",
  "dungeonSiteContentPersistsAfterResponse",
]);
const NATIVE_DUNGEON_TEXT_MARKERS = new Set([
  "dungeonEncounterKey",
  "dungeonSpawnEntryKey",
  "dungeonSiteContentKey",
  "dungeonSiteContentRole",
  "dungeonSiteContentAnalyzer",
  "dungeonSiteContentTrigger",
  "dungeonSiteContentLootProfile",
  "dungeonSiteContentHackingDifficulty",
]);
const NATIVE_AIR_BOOLEAN_MARKERS = new Set([
  "airNpeBoardingShipPresentation",
  "airNpeTutorialDebris",
  "airNpeHostile",
]);

function hasPresentScopeIdentity(source, key) {
  return Boolean(
    source &&
    Object.hasOwn(source, key) &&
    source[key] !== null &&
    source[key] !== undefined,
  );
}

function resolveStoredEntityScopeMetadata(sources = [], options = {}) {
  const sourceList = Array.isArray(sources) ? sources : [sources];
  const metadata = {};
  const invalidIdentityFields = new Set();
  const conflictingIdentityFields = new Set();
  const firstIdentityByField = new Map();

  for (const source of sourceList) {
    if (!source || typeof source !== "object") {
      continue;
    }
    for (const key of NATIVE_SCOPE_ID_FIELDS) {
      if (!hasPresentScopeIdentity(source, key)) {
        continue;
      }
      const normalized = normalizePersistentEntityID(source[key]);
      if (normalized === null) {
        invalidIdentityFields.add(key);
        metadata[key] = INVALID_PERSISTENT_IDENTITY;
        continue;
      }
      if (
        firstIdentityByField.has(key) &&
        String(firstIdentityByField.get(key)) !== String(normalized)
      ) {
        conflictingIdentityFields.add(key);
        metadata[key] = INVALID_PERSISTENT_IDENTITY;
        continue;
      }
      firstIdentityByField.set(key, normalized);
      if (!invalidIdentityFields.has(key) && !conflictingIdentityFields.has(key)) {
        metadata[key] = toJSONSafeEntityID(normalized);
      }
    }
    for (const key of NATIVE_SCOPE_BOOLEAN_FIELDS) {
      if (source[key] === true) {
        metadata[key] = true;
      }
    }
    for (const key of NATIVE_SCOPE_TEXT_FIELDS) {
      const normalized = String(source[key] == null ? "" : source[key]).trim();
      if (normalized) {
        metadata[key] = normalized;
      }
    }
    // Native objective groups can be named strings or numeric IDs. Preserve
    // their scalar type through persistence and rematerialization.
    const objectiveGroup = source.objectiveTargetGroup;
    if (typeof objectiveGroup === "string" && objectiveGroup.trim()) metadata.objectiveTargetGroup = objectiveGroup.trim();
    else if (typeof objectiveGroup === "number" && Number.isFinite(objectiveGroup)) metadata.objectiveTargetGroup = objectiveGroup;
    for (const key of NATIVE_SCOPE_ARRAY_FIELDS) {
      if (Array.isArray(source[key])) {
        metadata[key] = cloneValue(source[key]);
      }
    }
  }

  if (
    options.projectAirInstanceToDungeonSite === true &&
    normalizePersistentEntityID(metadata.airNpeInstanceID) !== null &&
    !invalidIdentityFields.has("dungeonSiteInstanceID") &&
    !conflictingIdentityFields.has("dungeonSiteInstanceID")
  ) {
    metadata.dungeonSiteInstanceID = metadata.airNpeInstanceID;
  }

  const hasDungeonSiteContentOrID = Boolean(
    normalizePersistentEntityID(metadata.dungeonSiteID) !== null ||
    [...NATIVE_DUNGEON_BOOLEAN_MARKERS].some(
      (key) => metadata[key] === true,
    ) ||
    [...NATIVE_DUNGEON_TEXT_MARKERS].some(
      (key) => String(metadata[key] == null ? "" : metadata[key]).trim(),
    ) ||
    NATIVE_SCOPE_ARRAY_FIELDS.some((key) => Array.isArray(metadata[key]))
  );
  const hasAirOwnerOperationOrPresentation = Boolean(
    normalizePersistentEntityID(metadata.airNpeOwnerCharacterID) !== null ||
    normalizePersistentEntityID(metadata.airNpeOperationID) !== null ||
    [...NATIVE_AIR_BOOLEAN_MARKERS].some((key) => metadata[key] === true) ||
    String(metadata.airNpeHostileWave == null ? "" : metadata.airNpeHostileWave).trim()
  );
  const missingRequiredIdentityFields = [];
  if (
    hasDungeonSiteContentOrID &&
    normalizePersistentEntityID(metadata.dungeonSiteInstanceID) === null
  ) {
    missingRequiredIdentityFields.push("dungeonSiteInstanceID");
  }
  if (
    hasAirOwnerOperationOrPresentation &&
    normalizePersistentEntityID(metadata.airNpeInstanceID) === null
  ) {
    missingRequiredIdentityFields.push("airNpeInstanceID");
  }

  const success =
    invalidIdentityFields.size === 0 &&
    conflictingIdentityFields.size === 0 &&
    missingRequiredIdentityFields.length === 0;
  return {
    success,
    errorMsg: success ? null : "NPC_PRIVATE_SCOPE_INVALID",
    data: {
      metadata,
      invalidIdentityFields: [...invalidIdentityFields],
      conflictingIdentityFields: [...conflictingIdentityFields],
      missingRequiredIdentityFields,
    },
  };
}

function validateStoredEntityScopeMetadata(value = {}, options = {}) {
  return resolveStoredEntityScopeMetadata([value], options);
}

function buildStoredEntityScopeMetadata(value = {}, options = {}) {
  return validateStoredEntityScopeMetadata(value, options).data.metadata;
}

function readRoot(tableName) {
  const result = database.read(tableName, "/");
  if (!result.success || !result.data || typeof result.data !== "object") {
    return cloneValue(ROOT[tableName]);
  }
  const root = {
    ...cloneValue(ROOT[tableName]),
    ...cloneValue(result.data),
  };
  return root;
}

// Roots whose shape has already been verified, keyed by the store's live object.
//
// Verifying cost a deep clone of the table plus two full JSON.stringify of it,
// and every collection read, row write and row removal paid it. The store hands
// back its live root and mutates it in place for nested writes, so that object's
// identity is a precise marker: while it is the same object the shape it was
// given still holds. Replacing the root wholesale yields a new object and the
// check runs again.
const shapedRootsByTable = new WeakMap();

function ensureRootShape(tableName) {
  const result = database.read(tableName, "/");
  const existingRoot = result.success && result.data && typeof result.data === "object"
    ? result.data
    : null;
  if (existingRoot && shapedRootsByTable.get(existingRoot) === tableName) {
    return existingRoot;
  }

  const normalizedRoot = cloneValue(readRoot(tableName));
  if (!existingRoot || JSON.stringify(existingRoot) !== JSON.stringify(normalizedRoot)) {
    database.write(tableName, "/", normalizedRoot);
    const written = database.read(tableName, "/");
    const writtenRoot = written.success && written.data && typeof written.data === "object"
      ? written.data
      : normalizedRoot;
    shapedRootsByTable.set(writtenRoot, tableName);
    return writtenRoot;
  }

  shapedRootsByTable.set(existingRoot, tableName);
  return existingRoot;
}

function readCollectionRaw(tableName, key) {
  const root = ensureRootShape(tableName);
  return root && typeof root === "object" && root[key] && typeof root[key] === "object"
    ? root[key]
    : {};
}

function readCollection(tableName, key) {
  return cloneValue(readCollectionRaw(tableName, key));
}

// Preserve independent public results without serializing unrelated rows.
function readCollectionRow(tableName, key, rowID) {
  const row = readCollectionRaw(tableName, key)[String(rowID)];
  return row == null ? null : cloneValue(row);
}

function readCollectionRows(tableName, key, predicate) {
  return Object.values(readCollectionRaw(tableName, key))
    .filter((row) => row != null && predicate(row))
    .map((row) => cloneValue(row));
}

// The collection the store is holding, not a copy of it. Nothing may mutate
// what this returns -- `readCollection` exists to hand out a safe copy, and the
// only reason to reach past it is a lookup that discards almost everything it
// reads.
function peekCollection(tableName, key) {
  const root = ensureRootShape(tableName);
  return root && typeof root === "object" && root[key] && typeof root[key] === "object"
    ? root[key]
    : {};
}

// One owner's rows, cloned individually, so the caller still owns every object
// it receives -- identical in contract to filtering readCollection()'s result.
// The owner index avoids scanning the fleet on each shot or hull snapshot.
function listCollectionRowsByOwner(
  tableName,
  collectionKey,
  ownerFieldName,
  ownerID,
  sortFieldName,
) {
  const normalizedOwnerID = toPositiveInt(ownerID, 0);
  const collection = peekCollection(tableName, collectionKey);
  let index = currentOwnerIndex(tableName, collection);
  if (!index) {
    index = { collection, ownerFieldName, revision: database.getTableMutationRevision(tableName), byOwner: new Map() };
    for (const [rowID, row] of Object.entries(collection)) {
      addOwnerRow(index, toPositiveInt(row && row[ownerFieldName], 0), rowID);
    }
    ownerIndexes.set(tableName, index);
  }
  const matchedRows = Array.from(index.byOwner.get(normalizedOwnerID) || [],
    rowID => cloneValue(collection[rowID]));
  return matchedRows.sort(
    (left, right) => Number(left[sortFieldName] || 0) - Number(right[sortFieldName] || 0),
  );
}

// Issue 16: build what the first hull spawn would otherwise build on the tick
// that materialise it: each collection's verified root shape and the per-owner
// indexes the spec reads (fitted items, cargo, slim modules). Measured 104 ms
// on an empty bench store; a played world's tables are larger.
function warmNativeCollections() {
  const timings = {};
  const time = (key, run) => {
    const startedAtMs = performance.now();
    const rows = run();
    timings[key] = {
      ms: Math.round((performance.now() - startedAtMs) * 10) / 10,
      rows,
    };
  };
  time("entities", () => Object.keys(peekCollection(TABLE.ENTITIES, "entities")).length);
  time("controllers", () => Object.keys(peekCollection(TABLE.CONTROLLERS, "controllers")).length);
  // Owner 0 owns nothing: the call scans the collection once to build the
  // index, then returns no rows.
  time("modules", () => listCollectionRowsByOwner(TABLE.MODULES, "modules", "entityID", 0, "moduleID").length);
  time("cargo", () => listCollectionRowsByOwner(TABLE.CARGO, "cargo", "entityID", 0, "cargoID").length);
  return timings;
}

function writeCollectionRow(tableName, collectionKey, rowID, value, options = {}) {
  const collection = peekCollection(tableName, collectionKey);
  const index = currentOwnerIndex(tableName, collection);
  const previousOwnerID = toPositiveInt(collection[String(rowID)]?.[index?.ownerFieldName || "entityID"], 0);
  const result = database.write(
    tableName,
    `/${collectionKey}/${String(rowID)}`,
    cloneValue(value),
    options,
  );
  updateOwnerIndex(tableName, index, String(rowID), previousOwnerID, result);
  return result;
}

function removeCollectionRow(tableName, collectionKey, rowID) {
  const collection = peekCollection(tableName, collectionKey);
  const index = currentOwnerIndex(tableName, collection);
  const previousOwnerID = toPositiveInt(collection[String(rowID)]?.[index?.ownerFieldName || "entityID"], 0);
  const result = database.remove(tableName, `/${collectionKey}/${String(rowID)}`);
  updateOwnerIndex(tableName, index, String(rowID), previousOwnerID, result);
  return result;
}

function allocateID(tableName, counterKey, options = {}) {
  if (options.transient === true) {
    if (!Number.isInteger(transientCounters[tableName])) {
      transientCounters[tableName] = TRANSIENT_ID_BASES[tableName];
    }
    const nextID = transientCounters[tableName];
    transientCounters[tableName] += 1;
    return {
      success: true,
      data: nextID,
    };
  }

  const root = ensureRootShape(tableName);
  const nextID = Math.max(
    toPositiveInt(root && root[counterKey], 0),
    toPositiveInt(ROOT[tableName] && ROOT[tableName][counterKey], 0),
  );
  // ID counters are authoritative store metadata, not transient runtime rows.
  // Persisting them avoids collisions without ever transient-marking the whole
  // table snapshot.
  //
  // Written at its own path rather than by replacing the root: a whole-root write
  // installs a new object, which both deep-compares the table and discards the
  // verified-shape marker, so allocating an ID would re-verify the shape on the
  // next access.
  const writeResult = database.write(
    tableName,
    `/${counterKey}`,
    nextID + 1,
  );
  if (!writeResult.success) {
    return {
      success: false,
      errorMsg: writeResult.errorMsg || "NPC_NATIVE_ID_ALLOCATE_FAILED",
    };
  }
  return {
    success: true,
    data: nextID,
  };
}

function allocateEntityID(options = {}) {
  return allocateID(TABLE.ENTITIES, "nextEntityID", options);
}

function allocateModuleID(options = {}) {
  return allocateID(TABLE.MODULES, "nextModuleID", options);
}

function allocateCargoID(options = {}) {
  return allocateID(TABLE.CARGO, "nextCargoID", options);
}

function allocateWreckID(options = {}) {
  return allocateID(TABLE.WRECKS, "nextWreckID", options);
}

function allocateWreckItemID(options = {}) {
  return allocateID(TABLE.WRECK_ITEMS, "nextWreckItemID", options);
}

function listNativeEntities() {
  return Object.values(readCollection(TABLE.ENTITIES, "entities"))
    .sort((left, right) => Number(left.entityID || 0) - Number(right.entityID || 0));
}

function getNativeEntity(entityID) {
  return readCollectionRow(TABLE.ENTITIES, "entities", entityID);
}

// Missing-hull reconciliation needs evidence from one hull, not a clone of all
// native entities/controllers. Destruction removes both rows; dematerialization
// retains them. Return detached rows so callers cannot mutate the store.
function getStoredNativeHull(entityID) {
  const key = String(toPositiveInt(entityID, 0));
  const entity = peekCollection(TABLE.ENTITIES, "entities")[key];
  const controller = peekCollection(TABLE.CONTROLLERS, "controllers")[key];
  return entity && controller ? { entity: cloneValue(entity), controller: cloneValue(controller) } : null;
}

function upsertNativeEntity(entityRecord, options = {}) {
  const entityID = toPositiveInt(entityRecord && entityRecord.entityID, 0);
  if (!entityID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_ENTITY_ID_REQUIRED",
    };
  }
  const scopeResolution = validateStoredEntityScopeMetadata(entityRecord);
  if (!scopeResolution.success) {
    return {
      success: false,
      errorMsg: scopeResolution.errorMsg,
    };
  }
  return writeCollectionRow(
    TABLE.ENTITIES,
    "entities",
    entityID,
    {
      ...entityRecord,
      ...scopeResolution.data.metadata,
    },
    options,
  );
}

function listNativeEntitiesForSystem(systemID) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  return readCollectionRows(TABLE.ENTITIES, "entities",
    (entity) => toPositiveInt(entity && entity.systemID, 0) === normalizedSystemID,
  ).sort((left, right) => Number(left.entityID || 0) - Number(right.entityID || 0));
}

function removeNativeEntity(entityID, options = {}) {
  if (options.capsuleerRemoval !== "handoff" && getNativeEntity(entityID)?.livingUniverseActorID)
    return removeNativeEntityCascade(entityID, options);
  // 261108.1: publish an incursion death wreck before the row goes (cascade does the same).
  const death = require("./incursionDeathWrecks").publish(getNativeEntity(entityID));
  if (!death.success) return death;
  const returned = prepareNativeRemoval(entityID, options);
  if (!returned.success) return returned;
  return removeCollectionRow(TABLE.ENTITIES, "entities", entityID);
}

function listNativeModulesForEntity(entityID) {
  return listCollectionRowsByOwner(
    TABLE.MODULES,
    "modules",
    "entityID",
    entityID,
    "moduleID",
  );
}

function upsertNativeModule(moduleRecord, options = {}) {
  const moduleID = toPositiveInt(moduleRecord && moduleRecord.moduleID, 0);
  if (!moduleID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_MODULE_ID_REQUIRED",
    };
  }
  return writeCollectionRow(
    TABLE.MODULES,
    "modules",
    moduleID,
    moduleRecord,
    options,
  );
}

function removeNativeModule(moduleID) {
  return removeCollectionRow(TABLE.MODULES, "modules", moduleID);
}

function listNativeCargoForEntity(entityID) {
  // Owner-indexed rows (LU), minus mining tombstones and rows owned by a previous
  // server instance (upstream mining cargo receipts).
  return listCollectionRowsByOwner(
    TABLE.CARGO,
    "cargo",
    "entityID",
    entityID,
    "cargoID",
  ).filter((row) => row.miningDeleted !== true &&
    (!row.miningOwnerInstanceID || row.miningOwnerInstanceID === miningCargoOwnerInstanceID));
}

function upsertNativeCargo(cargoRecord, options = {}) {
  const cargoID = toPositiveInt(cargoRecord && cargoRecord.cargoID, 0);
  if (!cargoID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_CARGO_ID_REQUIRED",
    };
  }
  const current = getNativeCargo(cargoID);
  if (current?.miningRevision) {
    const unchanged = JSON.stringify(miningCargoContent(current)) === JSON.stringify(miningCargoContent(cargoRecord));
    cargoRecord = { ...miningCargoContent(cargoRecord),
      miningRevision: current.miningRevision + (unchanged ? 0 : 1),
      miningMutation: unchanged ? current.miningMutation : null };
  }
  return writeCollectionRow(
    TABLE.CARGO,
    "cargo",
    cargoID,
    cargoRecord,
    options,
  );
}

function getNativeCargo(cargoID) {
  const id = toPositiveInt(cargoID, 0);
  if (!id) return null;
  ensureRootShape(TABLE.CARGO);
  const result = database.read(TABLE.CARGO, `/cargo/${id}`);
  return result.success && result.data && !result.data.miningDeleted ? cloneValue(result.data) : null;
}

function miningCargoContent(record) {
  if (!record || record.miningDeleted) return null;
  const { miningRevision, miningMutation, miningDeleted, ...content } = record;
  return content;
}

// One row contains both quantity and receipt. Deletions retain a hidden tombstone
// so a crash/retry cannot recreate removed cargo or undo a newer mutation.
function applyMiningCargoMutation(mutation) {
  const id = toPositiveInt(mutation?.cargoID, 0);
  if (!id || !mutation?.commandID || !Number.isSafeInteger(mutation.expectedRevision)) {
    return { success: false, errorMsg: "NPC_MINING_CARGO_MUTATION_INVALID" };
  }
  ensureRootShape(TABLE.CARGO);
  const raw = database.read(TABLE.CARGO, `/cargo/${id}`);
  const current = raw.success && raw.data ? cloneValue(raw.data) : null;
  const previous = miningCargoContent(mutation.previous);
  const next = miningCargoContent(mutation.next);
  const fingerprint = JSON.stringify([id, mutation.expectedRevision, previous, next, mutation.requiredPreviousCommandID || null, mutation.disposition || null]);
  if (current?.miningMutation?.commandID === mutation.commandID) {
    return current.miningMutation.fingerprint === fingerprint
      ? { success: true, duplicate: true, data: { cargoID: id } }
      : { success: false, errorMsg: "NPC_MINING_CARGO_COMMAND_CONFLICT" };
  }
  if (Number(current?.miningRevision || 0) !== mutation.expectedRevision ||
      JSON.stringify(miningCargoContent(current)) !== JSON.stringify(previous) ||
      (mutation.requiredPreviousCommandID && current?.miningMutation?.commandID !== mutation.requiredPreviousCommandID)) {
    return { success: false, errorMsg: "NPC_MINING_CARGO_MUTATION_STALE" };
  }
  if (next && !mutation.transient && !next.miningOwnerInstanceID && !getNativeEntity(next.entityID)) {
    return { success: false, errorMsg: "NPC_NOT_FOUND" };
  }
  const row = { ...(next || previous || { cargoID: id }),
    ...(next ? {} : { quantity: 0, miningDeleted: true,
      miningDisposition: mutation.disposition || "removed",
      miningRetiredQuantity: ["owner-retired", "hauled", "despawn"].includes(mutation.disposition) ? Number(previous?.quantity || 0) : 0 }),
    miningRevision: mutation.expectedRevision + 1,
    miningMutation: { commandID: mutation.commandID, fingerprint } };
  const written = writeCollectionRow(TABLE.CARGO, "cargo", id, row, { transient: mutation.transient === true });
  if (!written?.success) return written;
  try {
    // LU C50b: deferSave (services/mining/npcOreBatch.js) waits for nothing; the row stays dirty
    // for the background save. Not the `transient` option: such rows never reach the disk.
    if (mutation.deferSave) deferredOreShips.add(Number(row.entityID));
    const flushed = mutation.transient || mutation.deferSave ? { success: true } : flushNativeCargoSync();
    if (flushed?.success) return { success: true, data: { cargoID: id } };
    if (current) writeCollectionRow(TABLE.CARGO, "cargo", id, current, { transient: mutation.transient === true });
    else removeCollectionRow(TABLE.CARGO, "cargo", id);
    return flushed || { success: false, errorMsg: "NPC_MINING_CARGO_FLUSH_FAILED" };
  } catch (error) {
    if (current) writeCollectionRow(TABLE.CARGO, "cargo", id, current, { transient: mutation.transient === true });
    else removeCollectionRow(TABLE.CARGO, "cargo", id);
    throw error;
  }
}

// LU C50b: ships whose hold has a row that no waiting save has carried yet.
const deferredOreShips = new Set();
function hasDeferredMiningOre(entityID) { return deferredOreShips.has(Number(entityID)); }
// The ore custody rewrites a hold row without waiting (hauler pick-up, compression, drone ore). The
// ship's next journalled cycle must save the hold first, or a crash leaves an intent the start refuses.
function markUnsavedMiningOre(entityID) { deferredOreShips.add(Number(entityID)); }
function flushNativeCargoSync() {
  const result = database.flushTableSync(TABLE.CARGO);
  if (result?.success) deferredOreShips.clear();
  return result;
}

function retirePreviousMiningCargoOwners(retainedCorpCargo = null, paidHolds = null) {
  let retiredQuantity = 0;
  for (const row of Object.values(readCollection(TABLE.CARGO, "cargo"))) {
    if (!row.miningDeleted && row.miningOwnerInstanceID && row.corpMiningHold && !row.moduleID) {
      const hold = paidHolds?.get(row.corpMiningHold);
      if (hold) {
        hold.cargoIDs.add(row.cargoID);
        continue;
      }
    }
    if (row.miningDeleted || !row.miningOwnerInstanceID || row.miningOwnerInstanceID === miningCargoOwnerInstanceID ||
        retainedCorpCargo?.get(row.cargoID) === row.miningOwnerInstanceID) continue;
    const result = applyMiningCargoMutation({ commandID: `retire:${row.cargoID}:${row.miningOwnerInstanceID}`,
      cargoID: row.cargoID, previous: row, next: null, expectedRevision: Number(row.miningRevision || 0),
      disposition: "owner-retired" });
    if (!result.success) return result;
    retiredQuantity += row.quantity;
  }
  return { success: true, retiredQuantity };
}

function listMiningCargoRetirements() {
  return Object.values(readCollection(TABLE.CARGO, "cargo")).filter(row => row.miningDeleted && row.miningRetiredQuantity > 0);
}

function removeNativeCargo(cargoID, options = {}) {
  const row = getNativeCargo(cargoID);
  if (row?.miningRevision > 0) {
    return applyMiningCargoMutation({ commandID: `remove:${cargoID}:${row.miningRevision}:${options.disposition || "despawn"}`,
      cargoID: Number(cargoID), previous: row, next: null, expectedRevision: row.miningRevision,
      disposition: options.disposition || "despawn" });
  }
  return removeCollectionRow(TABLE.CARGO, "cargo", cargoID);
}

function miningCargoTransferKey(entityID, transient) {
  return `${transient ? miningCargoOwnerInstanceID : "persistent"}:${entityID}`;
}
function getMiningCargoWreckTransfer(entityID, transient) {
  ensureRootShape(TABLE.CARGO);
  const result = database.read(TABLE.CARGO, `/miningTransfers/${miningCargoTransferKey(entityID, transient)}`);
  return result.success && result.data ? cloneValue(result.data) : null;
}
let indexedMiningTransfers;
let pendingMiningTransfersByActor = new Map();
function saveMiningCargoTransfer(key, record) {
  indexedMiningTransfers = undefined;
  const previous = database.read(TABLE.CARGO, `/miningTransfers/${key}`);
  const before = previous.success && previous.data ? cloneValue(previous.data) : null;
  const result = writeCollectionRow(TABLE.CARGO, "miningTransfers", key, record);
  if (!result.success) return result;
  try {
    const flushed = flushNativeCargoSync();
    if (flushed?.success) return { success: true };
    if (before) writeCollectionRow(TABLE.CARGO, "miningTransfers", key, before);
    else removeCollectionRow(TABLE.CARGO, "miningTransfers", key);
    return flushed;
  } catch (error) {
    if (before) writeCollectionRow(TABLE.CARGO, "miningTransfers", key, before);
    else removeCollectionRow(TABLE.CARGO, "miningTransfers", key);
    throw error;
  }
}
function settleMiningCargoWreckTransfer(key, record) {
  if (record.status === "completed") return { success: true, duplicate: true, data: record };
  const wreck = upsertNativeWreck(record.wreck);
  if (!wreck.success) return wreck;
  for (const item of record.items) {
    const written = upsertNativeWreckItem(item);
    if (!written.success) return written;
  }
  const destination = database.flushTablesSync([TABLE.WRECKS, TABLE.WRECK_ITEMS]);
  if (!destination.success) return destination;
  for (const row of record.cargo) {
    const removed = applyMiningCargoMutation({ commandID: `wreck:${key}:${row.cargoID}`,
      cargoID: row.cargoID, previous: row, next: null,
      expectedRevision: row.miningRevision, disposition: "wreck" });
    if (!removed.success) return removed;
  }
  // LU: this removal is the wreck handoff of a destroyed hull, never a safe return,
  // so a Living Universe pilot's capsuleer fence must not refuse it (the combat
  // outcome is confirmed by the destruction path, not here).
  const removed = removeNativeEntityCascade(record.entityID, { skipMiningRecovery: true, capsuleerRemoval: "handoff" });
  if (!removed.success) return removed;
  const source = database.flushTablesSync([TABLE.ENTITIES, TABLE.MODULES, TABLE.CONTROLLERS, TABLE.CARGO]);
  if (!source.success) return source;
  const completed = { ...record, status: "completed" };
  const saved = saveMiningCargoTransfer(key, completed);
  return saved.success ? { success: true, data: completed } : saved;
}
function commitMiningCargoWreckTransfer({ entityID, transient, wreck, items, cargo }) {
  const key = miningCargoTransferKey(entityID, transient);
  const existing = readCollection(TABLE.CARGO, "miningTransfers")[key];
  if (existing) return settleMiningCargoWreckTransfer(key, existing);
  // Reserve positive destination IDs before publishing the frozen manifest.
  const counters = database.flushTablesSync([TABLE.WRECKS, TABLE.WRECK_ITEMS]);
  if (!counters.success) return counters;
  const record = { status: "pending", entityID, wreck: { ...wreck, transient: false, miningCargoTransferKey: key },
    items: items.map(item => ({ ...item, transient: false })), cargo: cloneValue(cargo) };
  const saved = saveMiningCargoTransfer(key, record);
  return saved.success ? settleMiningCargoWreckTransfer(key, record) : saved;
}
function reconcileMiningCargoWreckTransfers(entityID = 0) {
  ensureRootShape(TABLE.CARGO);
  const root = database.read(TABLE.CARGO, "/miningTransfers").data || null;
  if (root !== indexedMiningTransfers) {
    indexedMiningTransfers = root;
    pendingMiningTransfersByActor = new Map();
    for (const entry of Object.entries(root || {})) {
      if (entry[1].status !== "pending") continue;
      if (!pendingMiningTransfersByActor.has(entry[1].entityID)) pendingMiningTransfersByActor.set(entry[1].entityID, []);
      pendingMiningTransfersByActor.get(entry[1].entityID).push(entry);
    }
  }
  const entries = entityID ? pendingMiningTransfersByActor.get(Number(entityID)) || []
    : [...pendingMiningTransfersByActor.values()].flat();
  for (const [key, record] of entries) {
    const result = settleMiningCargoWreckTransfer(key, record);
    if (!result.success) return result;
  }
  return { success: true };
}

function sortControllersByEntityID(controllers) {
  return controllers.sort((left, right) => Number(left.entityID || 0) - Number(right.entityID || 0));
}

function listNativeControllers() {
  if (Array.isArray(controllerCache.all)) {
    return controllerCache.all;
  }
  if (controllerCache.loaded) {
    controllerCache.all = sortControllersByEntityID([...controllerCache.byEntityID.values()]);
    return controllerCache.all;
  }

  const allControllers = sortControllersByEntityID(Object.values(readCollection(TABLE.CONTROLLERS, "controllers")));
  controllerCache.loaded = true;
  controllerCache.all = allControllers;
  controllerCache.byEntityID = new Map(
    allControllers.map((controller) => [String(toPositiveInt(controller && controller.entityID, 0)), controller]),
  );
  controllerCache.oneRowPerEntity = controllerCache.byEntityID.size === allControllers.length;
  return allControllers;
}

function listNativeControllersForSystem(systemID) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  if (!normalizedSystemID) {
    return [];
  }
  if (controllerCache.bySystem.has(normalizedSystemID)) {
    return controllerCache.bySystem.get(normalizedSystemID);
  }

  const systemControllers = listNativeControllers().filter(
    (controller) => toPositiveInt(controller && controller.systemID, 0) === normalizedSystemID,
  );
  controllerCache.bySystem.set(normalizedSystemID, systemControllers);
  return systemControllers;
}

function getNativeController(entityID) {
  const normalizedEntityID = String(toPositiveInt(entityID, 0));
  if (!normalizedEntityID || normalizedEntityID === "0") {
    return null;
  }
  // Kill/return removal invalidates the bulk cache. A single controller must
  // not rebuild (and clone) the fleet; keep the same detached-row boundary as
  // getNativeEntity/getNativeCargo, including reads after external row writes.
  ensureRootShape(TABLE.CONTROLLERS);
  const result = database.read(TABLE.CONTROLLERS, `/controllers/${normalizedEntityID}`);
  return result.success && result.data ? cloneValue(result.data) : null;
}

function upsertNativeController(controllerRecord, options = {}) {
  const entityID = toPositiveInt(controllerRecord && controllerRecord.entityID, 0);
  if (!entityID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_CONTROLLER_ID_REQUIRED",
    };
  }
  const writeResult = writeCollectionRow(
    TABLE.CONTROLLERS,
    "controllers",
    entityID,
    controllerRecord,
    options,
  );
  if (writeResult && writeResult.success) {
    updateControllerCache(entityID, controllerRecord);
  }
  return writeResult;
}

function removeNativeController(entityID, options = {}) {
  if (options.capsuleerRemoval !== "handoff" && getNativeEntity(entityID)?.livingUniverseActorID)
    return removeNativeEntityCascade(entityID, options);
  const returned = prepareNativeRemoval(entityID, options);
  if (!returned.success) return returned;
  const removeResult = removeCollectionRow(TABLE.CONTROLLERS, "controllers", entityID);
  if (removeResult && removeResult.success) {
    updateControllerCache(entityID);
  }
  return removeResult;
}

function prepareNativeRemoval(entityID, options) {
  const entity = getNativeEntity(entityID);
  if (entity?.livingUniverseActorID && options.capsuleerRemoval === "combat") {
    // b22 A2: the outcomes moved to capsuleerRecoveryState; the old table is the fallback.
    const outcomePath = "/capsuleerOutcomesV1/" + options.capsuleerOutcomeID;
    let result = database.read("capsuleerRecoveryState", outcomePath);
    if (!result?.success || !result.data) result = database.read("npcRuntimeState", outcomePath);
    const row = result?.success && result.data;
    return row && row.id === options.capsuleerOutcomeID && Number(row.sourceEntityID) === Number(entityID) &&
      (!entity.capsuleerIssueToken || row.pilot?.issueToken === entity.capsuleerIssueToken) &&
      ["prepared", "confirmed", "complete"].includes(row.phase)
      ? { success: true } : { success: false, errorMsg: "CAPSULEER_COMBAT_OUTCOME_REQUIRED" };
  }
  return require("../../_secondary/capsuleerRecovery/nativeOwners").beforeRemove(
    entity && { ...entity, itemID: Number(entityID) }, options);
}

function settleRemovedCorpHold(entityID, options) {
  const keys = new Set();
  for (const row of listNativeCargoForEntity(entityID)) {
    if (row.corpMiningHold && !row.moduleID && row.corpMiningHold !== options.paidMiningHoldToKeep) keys.add(row.corpMiningHold);
  }
  for (const key of keys) {
    const issuedHullID = Number(String(key).split(":")[2]);
    if (!Number.isSafeInteger(issuedHullID) || issuedHullID <= 0) continue;
    const manifest = require("../../services/mining/miningOreCustody").getDefaultOreCustodyService()
      .writeOffEntityHold(issuedHullID, "corp_hull_removed", { sourceKind: "corp_hull_removed" });
    if (manifest) {
      require("../../utils/logger").info(
        `[NativeNpcStore] corp hull ${entityID} removed with hold ${key}: units=${manifest.totalUnits} written off with it`);
    }
  }
}

function removeNativeEntityCascade(entityID, options = {}) {
  const nativeDeath = require("./nativeNpcDeathWrecks").publish(getNativeEntity(entityID));
  if (!nativeDeath.success) return nativeDeath;
  const death = require("./incursionDeathWrecks").publish(getNativeEntity(entityID));
  if (!death.success) return death;
  const normalizedEntityID = toPositiveInt(entityID, 0);
  if (!normalizedEntityID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_ENTITY_ID_REQUIRED",
    };
  }

  const returned = prepareNativeRemoval(normalizedEntityID, options);
  if (!returned.success) return returned;
  if (!options.skipMiningRecovery) {
    const recovered = require("../../services/mining/miningCargoCommits").reconcileActor(normalizedEntityID);
    if (!recovered.success) return recovered;
  }

  for (const moduleRecord of listNativeModulesForEntity(normalizedEntityID)) {
    const removeResult = removeNativeModule(moduleRecord.moduleID);
    if (!removeResult || removeResult.success !== true) {
      return removeResult || {
        success: false,
        errorMsg: "NPC_NATIVE_MODULE_REMOVE_FAILED",
      };
    }
  }
  // LU 1.0.1 B2 (X3): a corp-op mining hull removed with its issued-hull hold rows still in it (a site cleanup, any
  // other removal that is not a hand-off) must settle the issued-hull custody in this same step, or custody keeps
  // ore the rows no longer show (CORP_MINING_HOLD_MISMATCH at the next stand-down). Written off, logged.
  settleRemovedCorpHold(normalizedEntityID, options);
  for (const cargoRecord of listNativeCargoForEntity(normalizedEntityID)) {
    // A failed projection did not destroy the assigned ship. Its exact
    // paid mining hold remains available to the next recovery attempt.
    if (options.paidMiningHoldToKeep && cargoRecord.corpMiningHold === options.paidMiningHoldToKeep && !cargoRecord.moduleID) continue;
    const removeResult = removeNativeCargo(cargoRecord.cargoID);
    if (!removeResult || removeResult.success !== true) {
      return removeResult || {
        success: false,
        errorMsg: "NPC_NATIVE_CARGO_REMOVE_FAILED",
      };
    }
  }
  if (getNativeController(normalizedEntityID)) {
    const controllerRemoveResult = removeNativeController(normalizedEntityID, { capsuleerRemoval: "handoff" });
    if (!controllerRemoveResult || controllerRemoveResult.success !== true) {
      return controllerRemoveResult || {
        success: false,
        errorMsg: "NPC_NATIVE_CONTROLLER_REMOVE_FAILED",
      };
    }
  }
  if (getNativeEntity(normalizedEntityID)) {
    const entityRemoveResult = removeNativeEntity(normalizedEntityID, { capsuleerRemoval: "handoff" });
    if (!entityRemoveResult || entityRemoveResult.success !== true) {
      return entityRemoveResult || {
        success: false,
        errorMsg: "NPC_NATIVE_ENTITY_REMOVE_FAILED",
      };
    }
  }

  require("../../_secondary/capsuleerRecovery/nativeOwners").forget(normalizedEntityID);
  return {
    success: true,
    data: {
      entityID: normalizedEntityID,
    },
  };
}

function removeNativeEntitiesCascade(entityIDs, options = {}) {
  const ids = [...new Set((Array.isArray(entityIDs) ? entityIDs : []).map(id => toPositiveInt(id, 0)).filter(Boolean))];
  for (const id of ids) {
    const returned = prepareNativeRemoval(id, options);
    if (!returned.success) return returned;
  }
  const data = { entityIDs: ids, removedEntities: 0, removedControllers: 0, removedModules: 0, removedCargo: 0 };
  for (const id of ids) {
    const counts = { removedEntities: getNativeEntity(id) ? 1 : 0, removedControllers: getNativeController(id) ? 1 : 0,
      removedModules: listNativeModulesForEntity(id).length, removedCargo: listNativeCargoForEntity(id).length };
    const result = removeNativeEntityCascade(id, { capsuleerRemoval: "handoff" });
    if (!result.success) return result;
    for (const key of Object.keys(counts)) data[key] += counts[key];
  }
  return { success: true, data };
}

function listNativeWrecks() {
  return Object.values(readCollection(TABLE.WRECKS, "wrecks"))
    .filter(record => !isPendingMiningWreck(record))
    .sort((left, right) => Number(left.wreckID || 0) - Number(right.wreckID || 0));
}

// Callers that keep only some wrecks (one system's, one site's) select them on
// the live rows and copy only the matches, in the same wreckID order and with
// the same pending-wreck filter as listNativeWrecks, instead of copying and
// sorting every stored wreck in the universe. The predicate sees live rows and
// must not mutate them.
function listNativeWrecksMatching(predicate) {
  return readCollectionRows(TABLE.WRECKS, "wrecks", predicate)
    .filter(record => !isPendingMiningWreck(record))
    .sort((left, right) => Number(left.wreckID || 0) - Number(right.wreckID || 0));
}

function getNativeWreck(wreckID) {
  const collection = readCollectionRaw(TABLE.WRECKS, "wrecks");
  const record = collection[String(wreckID)] || null;
  return record && !isPendingMiningWreck(record) ? cloneValue(record) : null;
}

// Durable destination rows can exist before source cargo is removed. Until the
// handoff acknowledges both legs, or a death plan acknowledges publication,
// ordinary inventory/scene readers must not
// expose those rows, including to a client that guesses their positive IDs.
function isPendingMiningWreck(record) {
  if (require("./nativeNpcDeathWrecks").isPendingWreck(record)) return true;
  if (require("./incursionDeathWrecks").isPending(record)) return true;
  if (!record?.miningCargoTransferKey) return false;
  const transfer = database.read(TABLE.CARGO, `/miningTransfers/${record.miningCargoTransferKey}`);
  return !transfer.success || transfer.data?.status !== "completed";
}
function isPendingMiningWreckID(wreckID) {
  const result = database.read(TABLE.WRECKS, `/wrecks/${wreckID}`);
  return result.success && isPendingMiningWreck(result.data);
}

function upsertNativeWreck(wreckRecord, options = {}) {
  const wreckID = toPositiveInt(wreckRecord && wreckRecord.wreckID, 0);
  if (!wreckID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_WRECK_ID_REQUIRED",
    };
  }
  const scopeResolution = validateStoredEntityScopeMetadata(wreckRecord, {
    projectAirInstanceToDungeonSite: true,
  });
  if (!scopeResolution.success) {
    return {
      success: false,
      errorMsg: scopeResolution.errorMsg,
    };
  }
  return writeCollectionRow(
    TABLE.WRECKS,
    "wrecks",
    wreckID,
    {
      ...wreckRecord,
      ...scopeResolution.data.metadata,
    },
    options,
  );
}

function flushNativeRemoval() {
  for (const table of [TABLE.MODULES, TABLE.CARGO, TABLE.CONTROLLERS, TABLE.ENTITIES]) {
    const result = database.flushTableSync(table);
    if (result?.success !== true) return result || { success: false, errorMsg: "NPC_NATIVE_REMOVAL_FLUSH_FAILED" };
  }
  return { success: true };
}

// Abandonment changes loot authority, so the native wreck record must become
// authoritative before its live ball is updated or broadcast. Durable wrecks
// cross a synchronous persistence boundary; transient wrecks still retain the
// marker in their service-owned record for scene rematerialization.
function setNativeWreckLootAbandoned(wreckID, abandoned = true) {
  const normalizedWreckID = toPositiveInt(wreckID, 0);
  const wreckRecord = getNativeWreck(normalizedWreckID);
  if (!normalizedWreckID || !wreckRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }

  const nextLootAbandoned = abandoned === true;
  if ((wreckRecord.lootAbandoned === true) === nextLootAbandoned) {
    return {
      success: true,
      errorMsg: null,
      changed: false,
      durable: wreckRecord.transient !== true,
      data: wreckRecord,
    };
  }

  const transient = wreckRecord.transient === true;
  let writeResult = null;
  try {
    writeResult = upsertNativeWreck(
      {
        ...wreckRecord,
        lootAbandoned: nextLootAbandoned,
      },
      { transient },
    );
  } catch (error) {
    return {
      success: false,
      errorMsg:
        String(error && error.message || "").trim() ||
        "NPC_NATIVE_WRECK_ABANDON_WRITE_FAILED",
    };
  }
  if (!writeResult || writeResult.success !== true) {
    return {
      success: false,
      errorMsg:
        writeResult && writeResult.errorMsg ||
        "NPC_NATIVE_WRECK_ABANDON_WRITE_FAILED",
    };
  }

  if (transient) {
    return {
      success: true,
      errorMsg: null,
      changed: true,
      durable: false,
      data: getNativeWreck(normalizedWreckID),
    };
  }

  let flushResult = null;
  try {
    flushResult = database.flushTableSync(TABLE.WRECKS);
  } catch (error) {
    flushResult = {
      success: false,
      errorMsg:
        String(error && error.message || "").trim() ||
        "NPC_NATIVE_WRECK_ABANDON_FLUSH_FAILED",
    };
  }
  if (flushResult && flushResult.success === true) {
    return {
      success: true,
      errorMsg: null,
      changed: true,
      durable: true,
      data: getNativeWreck(normalizedWreckID),
    };
  }

  // A failed durability boundary must not leave the in-memory authority ahead
  // of disk. Restore the prior row and make a best-effort synchronous rollback
  // before the caller considers changing the live entity.
  let rollbackWriteResult = null;
  let rollbackFlushResult = null;
  try {
    rollbackWriteResult = upsertNativeWreck(wreckRecord);
    if (rollbackWriteResult && rollbackWriteResult.success === true) {
      rollbackFlushResult = database.flushTableSync(TABLE.WRECKS);
    }
  } catch (_error) {
    rollbackWriteResult = rollbackWriteResult || { success: false };
    rollbackFlushResult = rollbackFlushResult || { success: false };
  }
  return {
    success: false,
    errorMsg:
      flushResult && flushResult.errorMsg ||
      "NPC_NATIVE_WRECK_ABANDON_FLUSH_FAILED",
    rollbackSuccess: Boolean(
      rollbackWriteResult &&
      rollbackWriteResult.success === true &&
      rollbackFlushResult &&
      rollbackFlushResult.success === true
    ),
  };
}

// A native wreck is not an inventory-owned item. Administrative hard moves
// must commit its primary pose before publishing live movement. Birth/cargo
// journals are historical manifests and are deliberately not rewritten here.
function setNativeWreckPosition(wreckID, position, options = {}) {
  const previous = getNativeWreck(wreckID);
  const vector = value => value && [value.x, value.y, value.z].every(
    component => Number.isFinite(Number(component)));
  if (!previous || !vector(position) || !vector(options.direction) ||
      Number(options.systemID) !== Number(previous.systemID)) {
    return { success: false, errorMsg: "NPC_NATIVE_WRECK_POSITION_INVALID" };
  }
  if (previous.transient === true) {
    return { success: true, skipped: true, reason: "TRANSIENT_NATIVE_WRECK" };
  }
  const point = Object.fromEntries(["x", "y", "z"].map(key => [key, Number(position[key])]));
  const direction = Object.fromEntries(["x", "y", "z"].map(key => [key, Number(options.direction[key])]));
  const next = { ...previous, position: point, direction, targetPoint: { ...point },
    velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", speedFraction: 0 };
  let result;
  let written = false;
  try {
    result = upsertNativeWreck(next);
    written = result.success === true;
    if (written) result = database.flushTableSync(TABLE.WRECKS);
    if (result.success) return { success: true, durable: true, data: getNativeWreck(wreckID) };
  } catch (error) { result = { success: false, errorMsg: error.message }; }
  let rollbackSuccess = !written;
  if (written) {
    try {
      const restored = upsertNativeWreck(previous);
      rollbackSuccess = restored.success && database.flushTableSync(TABLE.WRECKS).success;
    } catch (_error) { rollbackSuccess = false; }
  }
  return { success: false,
    errorMsg: result?.errorMsg || "NPC_NATIVE_WRECK_POSITION_WRITE_FAILED", rollbackSuccess };
}

function prepareNativeWreckRemoval(wreckID) {
  const row = readCollectionRaw(TABLE.WRECKS, "wrecks")[String(wreckID)];
  if (row?.issuedVictory?.retainedActor !== true) return { success: true };
  if (isPendingMiningWreck(row)) return { success: false, errorMsg: "CORP_RETAINED_WRECK_RECEIPT_PENDING" };
  const ready = require("../../services/dungeon/corpCombatReceipts").preserveRetainedWreck(row);
  if (!ready.success) return ready;
  // A single synchronous salvage attempt may add container/loot item writes
  // before its final wreck removal. Reuse the already acknowledged handoff.
  return { success: true, remove: () => {
    if (readCollectionRaw(TABLE.WRECKS, "wrecks")[String(wreckID)] !== row) {
      return { success: false, errorMsg: "NPC_NATIVE_WRECK_CHANGED" };
    }
    return removeCollectionRow(TABLE.WRECKS, "wrecks", wreckID);
  } };
}

function removeNativeWreck(wreckID) {
  const ready = prepareNativeWreckRemoval(wreckID);
  if (!ready.success) return ready;
  return ready.remove ? ready.remove() : removeCollectionRow(TABLE.WRECKS, "wrecks", wreckID);
}

function setNativeWreckOwner(wreckID, owner, options = {}) {
  const previous = getNativeWreck(wreckID);
  const ownerID = toPositiveInt(owner && owner.ownerID, 0);
  const actorID = toPositiveInt(options.actorID, 0);
  const operationID = String(options.operationID || "").trim();
  if (!previous || !ownerID || !actorID || !operationID) return { success: false, errorMsg: "WRECK_OWNER_TRANSFER_INVALID" };
  if (Number(previous.ownerID) === ownerID) return { success: true, changed: false, data: previous };
  const ownerSecurityStatus = Number(owner.securityStatus ?? owner.securityRating ?? 0);
  const next = { ...previous, ownerID,
    securityStatus: Number.isFinite(ownerSecurityStatus) ? ownerSecurityStatus : 0,
    corporationID: toPositiveInt(owner.corporationID, 0), allianceID: toPositiveInt(owner.allianceID, 0),
    warFactionID: toPositiveInt(owner.warFactionID, 0), lootRightCorpID: toPositiveInt(owner.corporationID, 0),
    lootRightFleetID: null, lootRightsSnapshotVersion: Math.max(1, toPositiveInt(previous.lootRightsSnapshotVersion, 0) + 1),
    ownerTransfer: { version: 1, ownerID, previousOwnerID: previous.ownerID, actorID, operationID, changedAtMs: Date.now() },
  };
  const transient = previous.transient === true;
  let result;
  try {
    result = upsertNativeWreck(next, { transient });
    if (result.success && !transient) result = database.flushTableSync(TABLE.WRECKS);
    if (result.success) return { success: true, changed: true, durable: !transient, data: getNativeWreck(wreckID) };
  } catch (error) { result = { success: false, errorMsg: error.message }; }
  // The wreck is the single ownership authority for its contents. A failed
  // durability boundary cannot publish a new header or leave child rows split
  // between owners; projected reads below follow this same primary record.
  let rollbackSuccess = false;
  try {
    const restored = upsertNativeWreck(previous, { transient });
    rollbackSuccess = restored.success && (transient || database.flushTableSync(TABLE.WRECKS).success);
  } catch (_error) { /* report the original refusal below */ }
  return { success: false, errorMsg: result.errorMsg || "WRECK_OWNER_TRANSFER_FAILED", rollbackSuccess };
}

function projectNativeWreckItemOwner(record) {
  const wreck = readCollectionRaw(TABLE.WRECKS, "wrecks")[String(record.wreckID)];
  // Updating one authoritative wreck row atomically changes its header and all
  // contents, including after a crash. Legacy wrecks keep their existing rows.
  return wreck?.ownerTransfer?.version === 1 && wreck.ownerTransfer.ownerID === wreck.ownerID
    ? { ...record, ownerID: wreck.ownerID } : record;
}

function listNativeWreckItems() {
  return Object.values(readCollection(TABLE.WRECK_ITEMS, "items"))
    .filter(record => !require("./nativeNpcDeathWrecks").isPendingWreck(record) && !require("./incursionDeathWrecks").isPending(record) && !isPendingMiningWreckID(record.wreckID))
    .map(projectNativeWreckItemOwner)
    .sort((left, right) => Number(left.wreckItemID || 0) - Number(right.wreckItemID || 0));
}

function getNativeWreckItem(wreckItemID) {
  const collection = readCollectionRaw(TABLE.WRECK_ITEMS, "items");
  const record = collection[String(wreckItemID)] || null;
  return record && !require("./nativeNpcDeathWrecks").isPendingWreck(record) && !require("./incursionDeathWrecks").isPending(record) && !isPendingMiningWreckID(record.wreckID) ? cloneValue(projectNativeWreckItemOwner(record)) : null;
}

function listNativeWreckItemsForWreck(wreckID) {
  const normalizedWreckID = toPositiveInt(wreckID, 0);
  if (isPendingMiningWreckID(normalizedWreckID)) return [];
  // LU owner index for the lookup; 261108.1's pending death-wreck filters and owner projection.
  return listCollectionRowsByOwner(TABLE.WRECK_ITEMS, "items", "wreckID", normalizedWreckID, "wreckItemID")
    .filter((itemRecord) => !require("./nativeNpcDeathWrecks").isPendingWreck(itemRecord) &&
      !require("./incursionDeathWrecks").isPending(itemRecord))
    .map(projectNativeWreckItemOwner);
}

function upsertNativeWreckItem(wreckItemRecord, options = {}) {
  const wreckItemID = toPositiveInt(wreckItemRecord && wreckItemRecord.wreckItemID, 0);
  if (!wreckItemID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_WRECK_ITEM_ID_REQUIRED",
    };
  }
  return writeCollectionRow(
    TABLE.WRECK_ITEMS,
    "items",
    wreckItemID,
    wreckItemRecord,
    options,
  );
}

function removeNativeWreckItem(wreckItemID) {
  return removeCollectionRow(TABLE.WRECK_ITEMS, "items", wreckItemID);
}

function flushNativeWreckItemsSync() {
  return database.flushTableSync(TABLE.WRECK_ITEMS);
}

function removeNativeWreckCascade(wreckID) {
  const normalizedWreckID = toPositiveInt(wreckID, 0);
  if (!normalizedWreckID) {
    return {
      success: false,
      errorMsg: "NPC_NATIVE_WRECK_ID_REQUIRED",
    };
  }

  const ready = prepareNativeWreckRemoval(normalizedWreckID);
  if (!ready.success) return ready;
  for (const itemRecord of listNativeWreckItemsForWreck(normalizedWreckID)) {
    const removeResult = removeNativeWreckItem(itemRecord.wreckItemID);
    if (!removeResult || removeResult.success !== true) {
      return removeResult || {
        success: false,
        errorMsg: "NPC_NATIVE_WRECK_ITEM_REMOVE_FAILED",
      };
    }
  }
  if (getNativeWreck(normalizedWreckID)) {
    const wreckRemoveResult = removeCollectionRow(TABLE.WRECKS, "wrecks", normalizedWreckID);
    if (!wreckRemoveResult || wreckRemoveResult.success !== true) {
      return wreckRemoveResult || {
        success: false,
        errorMsg: "NPC_NATIVE_WRECK_REMOVE_FAILED",
      };
    }
  }
  return {
    success: true,
    data: {
      wreckID: normalizedWreckID,
    },
  };
}

function buildNativeSlimModuleTuples(entityID) {
  return listNativeModulesForEntity(entityID)
    .map((moduleRecord) => ([
      toPositiveInt(moduleRecord && moduleRecord.moduleID, 0),
      toPositiveInt(moduleRecord && moduleRecord.typeID, 0),
      toPositiveInt(moduleRecord && moduleRecord.flagID, 0),
    ]))
    .filter((tuple) => tuple.every((value) => value > 0))
    .sort((left, right) => left[2] - right[2] || left[0] - right[0]);
}

function buildNativeFittedItems(entityID) {
  return listNativeModulesForEntity(entityID).map((moduleRecord) => ({
    itemID: toPositiveInt(moduleRecord && moduleRecord.moduleID, 0),
    ownerID: toPositiveInt(moduleRecord && moduleRecord.ownerID, 0),
    locationID: toPositiveInt(moduleRecord && moduleRecord.entityID, 0),
    flagID: toPositiveInt(moduleRecord && moduleRecord.flagID, 0),
    typeID: toPositiveInt(moduleRecord && moduleRecord.typeID, 0),
    groupID: toPositiveInt(moduleRecord && moduleRecord.groupID, 0),
    categoryID: toPositiveInt(moduleRecord && moduleRecord.categoryID, 0),
    itemName: String(moduleRecord && moduleRecord.itemName || ""),
    singleton: moduleRecord && moduleRecord.singleton === true,
    npcCapabilityTypeID: toPositiveInt(moduleRecord && moduleRecord.npcCapabilityTypeID, 0),
    moduleState: cloneValue(moduleRecord && moduleRecord.moduleState || {}),
  }));
}

function buildNativeCargoItems(entityID) {
  return listNativeCargoForEntity(entityID).map((cargoRecord) => ({
    itemID: toPositiveInt(cargoRecord && cargoRecord.cargoID, 0),
    ownerID: toPositiveInt(cargoRecord && cargoRecord.ownerID, 0),
    locationID: toPositiveInt(cargoRecord && cargoRecord.entityID, 0),
    moduleID: toPositiveInt(cargoRecord && cargoRecord.moduleID, 0),
    typeID: toPositiveInt(cargoRecord && cargoRecord.typeID, 0),
    groupID: toPositiveInt(cargoRecord && cargoRecord.groupID, 0),
    categoryID: toPositiveInt(cargoRecord && cargoRecord.categoryID, 0),
    itemName: String(cargoRecord && cargoRecord.itemName || ""),
    quantity: toPositiveInt(cargoRecord && cargoRecord.quantity, 0),
    singleton: Number(cargoRecord && cargoRecord.singleton) === 2
      ? 2 : cargoRecord && cargoRecord.singleton === true,
    flagID: toPositiveInt(cargoRecord && cargoRecord.flagID, 5),
    stacksize: cargoRecord && cargoRecord.singleton === true
      ? 1
      : toPositiveInt(cargoRecord && cargoRecord.quantity, 0),
    moduleState: cloneValue(cargoRecord && cargoRecord.moduleState || null),
    ...(cargoRecord && cargoRecord.blueprintState
      ? { blueprintState: cloneValue(cargoRecord.blueprintState) } : {}),
  }));
}

function buildNativeWreckInventoryItem(wreckID, options = {}) {
  // A builder that already owns a detached row can project it directly. Every
  // nested output is still copied below; this never adopts a mutable store row.
  const wreckRecord = options.wreckRecord && Number(options.wreckRecord.wreckID) === Number(wreckID)
    ? options.wreckRecord : getNativeWreck(wreckID);
  if (!wreckRecord) {
    return null;
  }

  const position = cloneValue(wreckRecord.position || { x: 0, y: 0, z: 0 });
  const velocity = cloneValue(wreckRecord.velocity || { x: 0, y: 0, z: 0 });
  const direction = cloneValue(wreckRecord.direction || { x: 1, y: 0, z: 0 });
  const targetPoint = cloneValue(wreckRecord.targetPoint || position);
  const entityScopeMetadata = buildStoredEntityScopeMetadata(wreckRecord, {
    projectAirInstanceToDungeonSite: true,
  });
  const hasAbyssalScopeSignal = Boolean(
    String(wreckRecord.sceneKind || "").trim().toLowerCase() === "abyssal" ||
    String(wreckRecord.sceneKey || "").trim().startsWith("abyssal-run:") ||
    [
      "abyssalRunID",
      "evejsAbyssalInstanceID",
      "evejsAbyssalPocketInstanceID",
      "abyssalRoomIndex",
      "evejsAbyssalRoomIndex",
    ].some((fieldName) => Object.prototype.hasOwnProperty.call(wreckRecord, fieldName))
  );
  const interactionScope = hasAbyssalScopeSignal
    ? resolveEntityInteractionScope(wreckRecord)
    : null;
  if (interactionScope && !interactionScope.valid) {
    return null;
  }
  const completeScopeMetadata = hasAbyssalScopeSignal
    ? {
        ...entityScopeMetadata,
        ...buildChildEntityScopeMetadata(wreckRecord),
      }
    : entityScopeMetadata;

  return {
    itemID: toPositiveInt(wreckRecord.wreckID, 0),
    typeID: toPositiveInt(wreckRecord.typeID, 0),
    ownerID: toPositiveInt(wreckRecord.ownerID, 0),
    locationID: toPositiveInt(wreckRecord.systemID, 0),
    flagID: 0,
    quantity: -1,
    stacksize: 1,
    singleton: 1,
    groupID: toPositiveInt(wreckRecord.groupID, 0),
    categoryID: toPositiveInt(wreckRecord.categoryID, 0),
    itemName: String(wreckRecord.itemName || "Wreck"),
    customInfo: "",
    radius: Number(wreckRecord.radius || 0),
    spaceRadius: Number(wreckRecord.radius || 0),
    capacity: Number(wreckRecord.capacity || 0),
    spaceState: {
      position,
      velocity,
      direction,
      targetPoint,
      mode: String(wreckRecord.mode || "STOP"),
      speedFraction: Number(wreckRecord.speedFraction || 0),
      ...completeScopeMetadata,
    },
    ...completeScopeMetadata,
    conditionState: cloneValue(wreckRecord.conditionState || null),
    createdAtMs: Number(wreckRecord.createdAtMs || 0) || null,
    expiresAtMs: Number(wreckRecord.expiresAtMs || 0) || null,
    launcherID: toPositiveInt(wreckRecord.launcherID, 0) || null,
    dunRotation: Array.isArray(wreckRecord.dunRotation)
      ? cloneValue(wreckRecord.dunRotation)
      : null,
    transient: wreckRecord.transient === true,
  };
}

function buildNativeWreckContents(wreckID) {
  const normalizedWreckID = toPositiveInt(wreckID, 0);
  return listNativeWreckItemsForWreck(normalizedWreckID).map((itemRecord) => ({
    itemID: toPositiveInt(itemRecord && itemRecord.wreckItemID, 0),
    typeID: toPositiveInt(itemRecord && itemRecord.typeID, 0),
    ownerID: toPositiveInt(itemRecord && itemRecord.ownerID, 0),
    locationID: normalizedWreckID,
    flagID: toPositiveInt(itemRecord && itemRecord.flagID, 5),
    quantity:
      itemRecord && (itemRecord.singleton === true || Number(itemRecord.singleton) > 0)
        ? -(Number(itemRecord.singleton) === 2 ? 2 : 1)
        : toPositiveInt(itemRecord && itemRecord.quantity, 0),
    stacksize:
      itemRecord && (itemRecord.singleton === true || Number(itemRecord.singleton) > 0)
        ? 1
        : toPositiveInt(itemRecord && itemRecord.quantity, 0),
    singleton: Number(itemRecord && itemRecord.singleton) === 2
      ? 2 : itemRecord && (itemRecord.singleton === true || Number(itemRecord.singleton) === 1) ? 1 : 0,
    groupID: toPositiveInt(itemRecord && itemRecord.groupID, 0),
    categoryID: toPositiveInt(itemRecord && itemRecord.categoryID, 0),
    itemName: String(itemRecord && itemRecord.itemName || ""),
    customInfo: String(itemRecord && itemRecord.customInfo || ""),
    volume: Number(itemRecord && itemRecord.volume || 0),
    moduleState: cloneValue(itemRecord && itemRecord.moduleState || null),
  }));
}

module.exports = {
  _testing: Object.freeze({ invalidateControllerCache }),
  prepareNativeRemoval,
  TABLE,
  TRANSIENT_ID_BASES,
  INVALID_PERSISTENT_IDENTITY,
  buildStoredEntityScopeMetadata,
  resolveStoredEntityScopeMetadata,
  validateStoredEntityScopeMetadata,
  allocateEntityID,
  allocateModuleID,
  allocateCargoID,
  allocateWreckID,
  allocateWreckItemID,
  listNativeEntities,
  listNativeEntitiesForSystem,
  getNativeEntity,
  getStoredNativeHull,
  warmNativeCollections,
  upsertNativeEntity,
  removeNativeEntity,
  listNativeModulesForEntity,
  upsertNativeModule,
  removeNativeModule,
  listNativeCargoForEntity,
  getNativeCargo,
  upsertNativeCargo,
  removeNativeCargo,
  applyMiningCargoMutation,
  flushNativeCargoSync,
  hasDeferredMiningOre,
  markUnsavedMiningOre,
  miningCargoOwnerInstanceID,
  retirePreviousMiningCargoOwners,
  listMiningCargoRetirements,
  getMiningCargoWreckTransfer,
  commitMiningCargoWreckTransfer,
  reconcileMiningCargoWreckTransfers,
  listNativeControllers,
  listNativeControllersForSystem,
  getNativeController,
  upsertNativeController,
  removeNativeController,
  removeNativeEntityCascade,
  flushNativeRemoval,
  removeNativeEntitiesCascade,
  listNativeWrecks,
  listNativeWrecksMatching,
  getNativeWreck,
  upsertNativeWreck,
  setNativeWreckLootAbandoned,
  setNativeWreckOwner,
  setNativeWreckPosition,
  removeNativeWreck,
  listNativeWreckItems,
  getNativeWreckItem,
  listNativeWreckItemsForWreck,
  upsertNativeWreckItem,
  removeNativeWreckItem,
  flushNativeWreckItemsSync,
  prepareNativeWreckRemoval,
  removeNativeWreckCascade,
  buildNativeSlimModuleTuples,
  buildNativeFittedItems,
  buildNativeCargoItems,
  buildNativeWreckInventoryItem,
  buildNativeWreckContents,
};
