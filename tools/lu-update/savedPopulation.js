"use strict";

const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const {
  TABLE_NAME, ROOT_PATH, SCHEMA_VERSION, ROW_SPLIT_REVISION, ROW_KEY_SEPARATOR,
  CORPORATE_TERRITORIES_KEY, V2_PATHS, COLLECTION_SPECS, createStorage,
} = require("../../server/src/space/npc/ambientTraffic/livingUniverseStorage");

// Shared-schema stores (EveJS 261126.2 and later) keep the stock-typed tables as SQL VIEWs that
// still answer the legacy (key, json) shape. npcRuntimeState is one of them (nested record schema,
// INSTEAD OF triggers): the population rows live in typed tables and the view rebuilds each
// row's document, so a read through the view is the saved population, never a second copy.
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const timestamp = (value) => Number.isSafeInteger(value) && value >= 0;
const legacyKey = ROOT_PATH.slice(1);
const groupKeys = new Set(COLLECTION_SPECS.flatMap(({ path, coldPath }) =>
  coldPath ? [path.slice(1), coldPath.slice(1)] : [path.slice(1)]));
const flatKeys = new Set([legacyKey, ...Object.values(V2_PATHS).map((path) => path.slice(1))]
  .filter((key) => !groupKeys.has(key)));

function invalid(message) {
  const error = new Error(message);
  error.code = "POPULATION_STATE_INVALID";
  return error;
}

function fileStat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// The store's own format marker: a shared-schema store carries the application id and schema
// version of its release; a legacy store carries neither. A shared store of another version is
// refused (this tool only knows how the one version it ships lays the tables out).
function sharedStore(db) {
  const applicationId = db.prepare("PRAGMA application_id").get().application_id;
  if (applicationId === 0) return false;
  const { APPLICATION_ID: SHARED_APPLICATION_ID, SCHEMA_VERSION: SHARED_SCHEMA_VERSION } =
    require("../../server/src/gameStore/shared-schema/version");
  if (applicationId !== SHARED_APPLICATION_ID) return false;
  const userVersion = db.prepare("PRAGMA user_version").get().user_version;
  if (userVersion !== SHARED_SCHEMA_VERSION) {
    throw invalid(`The world is a shared-schema store of version ${userVersion}; this release reads version ${SHARED_SCHEMA_VERSION}.`);
  }
  return true;
}

// A legacy store keeps `table` as a real table. A shared store keeps it as a view (a typed table
// that is still a plain table there means the converter did not finish). Anything else is refused.
function hasTable(db, table, shared = false) {
  const saved = db.prepare("SELECT type FROM sqlite_master WHERE name = ? COLLATE NOCASE").get(table);
  const allowed = shared && table === TABLE_NAME ? "view" : "table";
  if (saved && saved.type !== allowed) {
    throw invalid(`Saved ${table} is not a SQLite ${allowed}${saved.type === "view" ? " (a view in a store that is not shared-schema)" : ""}.`);
  }
  return Boolean(saved);
}

function populationRelation(db, shared = sharedStore(db)) {
  if (hasTable(db, TABLE_NAME, shared)) return shared ? "view" : "table";
  if (shared) throw invalid(`The shared-schema world is missing its ${TABLE_NAME} view.`);
  return null;
}

function readPopulationRows(db) {
  const flat = new Map();
  const groups = new Map();
  const rows = db.prepare(`SELECT key, json FROM "${TABLE_NAME}" WHERE key GLOB ? ORDER BY key`)
    .iterate(`${legacyKey}*`);
  for (const { key, json } of rows) {
    const separator = key.indexOf(ROW_KEY_SEPARATOR);
    const group = separator < 0 ? key : key.slice(0, separator);
    const value = JSON.parse(json);
    if (separator < 0 && flatKeys.has(key)) {
      flat.set(key, value);
    } else if (groupKeys.has(group)) {
      if (!groups.has(group)) groups.set(group, Object.create(null));
      const entries = groups.get(group);
      if (separator < 0) {
        if (!record(value)) throw invalid(`Saved population group ${group} is not an object.`);
        Object.assign(entries, value);
      } else {
        // SQLite's key order places the packed group before its entity rows.
        // A later child is authoritative, even when it records a null value.
        entries[key.slice(separator + 1)] = value;
      }
    } else {
      throw invalid(`Unrecognized saved population row ${group}.`);
    }
  }
  return { flat, groups };
}

function reader({ flat, groups }) {
  return {
    read(table, path) {
      if (table !== TABLE_NAME || !/^\/[^/]+$/.test(path)) {
        throw new Error("Unexpected path in saved population inspection.");
      }
      const key = path.slice(1);
      const rows = groupKeys.has(key) ? groups : flat;
      return rows.has(key) ? { success: true, data: rows.get(key) }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
  };
}

function traits(source, meta, territories, actors, flights) {
  if (meta.schemaVersion !== SCHEMA_VERSION || !positiveInteger(meta.populationRevision) ||
      !timestamp(meta.updatedAtMs)) {
    throw invalid("The saved population has an invalid schema, population revision or timestamp.");
  }
  if (territories != null && (!record(territories) || !positiveInteger(territories.version))) {
    throw invalid("The saved corporate territory plan has an invalid version.");
  }
  return {
    source,
    stateSchemaVersion: meta.schemaVersion,
    populationRevision: meta.populationRevision,
    territoryVersion: territories?.version ?? null,
    snapshotUpdatedAtMs: meta.updatedAtMs,
    actorCount: Object.keys(actors).length,
    flightCount: Object.keys(flights).length,
  };
}

function legacyTraits(storage, state) {
  for (const spec of COLLECTION_SPECS) {
    if (spec.container) continue;
    const collection = state[spec.stateKey];
    if (collection === undefined && spec.introducedLater) continue;
    const verdict = storage.validateCollection(collection, spec);
    if (!verdict.valid) throw invalid(`Invalid legacy population: ${verdict.reason}.`);
  }
  return {
    ...traits("legacy", state, state[CORPORATE_TERRITORIES_KEY], state.actors, state.flights),
    storageSchemaVersion: null,
    rowSplitRevision: null,
    generation: null,
  };
}

function splitTraits(storage) {
  const snapshot = storage.inspectSnapshot({ includeState: false, validateCounts: true });
  const { components, manifest } = snapshot;
  if (!snapshot.valid) throw invalid(`Invalid saved population snapshot: ${snapshot.reason}.`);
  if (components.coercions.length) {
    throw invalid(`Invalid saved population row ${components.coercions[0].path}.`);
  }
  if (manifest.stateSchemaVersion !== SCHEMA_VERSION || !positiveInteger(manifest.generation) ||
      (manifest.rowSplitRevision !== undefined && manifest.rowSplitRevision !== ROW_SPLIT_REVISION)) {
    throw invalid("The saved population manifest has an unsupported schema or row layout.");
  }
  const { meta, territories, groups } = components;
  const plan = territories && Object.hasOwn(territories, CORPORATE_TERRITORIES_KEY)
    ? territories[CORPORATE_TERRITORIES_KEY] : meta[CORPORATE_TERRITORIES_KEY];
  return {
    ...traits("split", meta, plan, groups.actors, groups.flights),
    storageSchemaVersion: manifest.storageSchemaVersion,
    rowSplitRevision: meta.rowSplitRevision ?? null,
    generation: manifest.generation,
  };
}

function readTraits(db, shared) {
  if (!populationRelation(db, shared)) return null;
  const rows = readPopulationRows(db);
  const hasLegacy = rows.flat.has(legacyKey);
  const hasSplit = rows.flat.size !== (hasLegacy ? 1 : 0) || rows.groups.size > 0;
  if (!hasSplit && !hasLegacy) return null;

  const storage = createStorage(reader(rows));
  const legacy = rows.flat.get(legacyKey);
  if (hasLegacy && (!record(legacy) || !timestamp(legacy.updatedAtMs))) {
    throw invalid("The saved legacy population is unreadable.");
  }
  if (!hasSplit) return legacyTraits(storage, legacy);

  // The runtime gives a newer legacy blob authority over a complete older
  // split snapshot. For updates, incomplete split evidence always needs review.
  const split = splitTraits(storage);
  return hasLegacy && legacy.updatedAtMs > split.snapshotUpdatedAtMs
    ? legacyTraits(storage, legacy) : split;
}

/**
 * Inspect a SQLite world from one read transaction. A null population with
 * worldExists=true only says that there are no saved population rows.
 * Callers still need to establish writer closure and decide which source-to-
 * target migrations they support. A successful read does not certify an update.
 */
function readSavedPopulationTraits(dbPath) {
  let worldExists = null;
  let db;
  try {
    const stat = fileStat(dbPath);
    if (!stat) {
      worldExists = false;
      if (["-wal", "-shm", "-journal"].some((suffix) => fileStat(dbPath + suffix))) {
        throw invalid("The world has SQLite sidecars but its main database is missing.");
      }
      return { ok: true, worldExists, population: null };
    }
    worldExists = true;
    if (!stat.isFile() || stat.size === 0) throw invalid("The world is not a nonempty database file.");
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("BEGIN");
    const shared = sharedStore(db);
    if (hasTable(db, "_persistence_outbox") &&
        db.prepare("SELECT 1 FROM _persistence_outbox WHERE state IS NOT 'applied' LIMIT 1").get()) {
      return {
        ok: false, worldExists, population: null, code: "WORLD_OUTBOX_PENDING",
        message: "The world has unresolved saved writes in its persistence outbox.",
      };
    }
    return { ok: true, worldExists, population: readTraits(db, shared) };
  } catch (error) {
    return {
      ok: false, worldExists, population: null, code: error.code === "POPULATION_STATE_INVALID"
        ? error.code : "WORLD_POPULATION_UNREADABLE",
      message: error.message,
    };
  } finally {
    db?.close();
  }
}

module.exports = { readSavedPopulationTraits, populationRelation };
