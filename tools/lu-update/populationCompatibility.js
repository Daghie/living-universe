"use strict";

// Offline/early-start population inspection. The same frozen declaration and
// split-storage selector as the runtime own decoding; this adapter only maps
// committed SQLite rows to that repository interface. It never imports gameStore.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const codec = require("../../server/src/space/npc/ambientTraffic/livingUniverseStorage");
const { populationRelation: readPopulationRelation } = require("./savedPopulation");

const SEP = codec.ROW_KEY_SEPARATOR;
const GROUP_ROOTS = new Set(codec.COLLECTION_SPECS.flatMap(spec => [spec.path, spec.coldPath]
  .filter(Boolean).map(value => value.slice(1))));
const MUTABLE_ROW_ROOTS = Object.freeze([...new Set([
  ...Object.values(codec.V2_PATHS),
  ...codec.COLLECTION_SPECS.flatMap(spec => [spec.path, spec.coldPath].filter(Boolean)),
].map(value => value.slice(1)))]);
const MUTABLE_ROW_PREFIXES = Object.freeze([...GROUP_ROOTS].map(root => root + SEP));
const READ_ROOTS = new Set([codec.ROOT_PATH.slice(1), ...MUTABLE_ROW_ROOTS]);
const MUTABLE_ROOT_SET = new Set(MUTABLE_ROW_ROOTS);
const RESERVED = new Set(["__proto__", "prototype", "constructor"]);
const MANIFEST_KEYS = new Set(["storageSchemaVersion", "stateSchemaVersion", "rowSplitRevision", "status",
  "countsAuthoritative", "generation", "batchToken", "snapshotUpdatedAtMs", "writtenAtMs", "completedAtMs",
  ...codec.COLLECTION_SPECS.map(spec => spec.countField || `${spec.stateKey}Count`)]);
const FLAT_KEYS = new Map(codec.flatRows.map(row => [codec.V2_PATHS[row.name].slice(1),
  new Set(["storageSchemaVersion", "rowSplitRevision", ...row.keys])]));
FLAT_KEYS.set(codec.V2_PATHS.manifest.slice(1), MANIFEST_KEYS);

function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function copy(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
// Canonical (digits, exponent) of a decimal literal, so "1e+21", "1.0e21" and "1000000000000000000000" compare equal.
function decimalParts(literal) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(literal));
  if (!match) return null;
  const fraction = match[3] || "";
  let digits = (match[2] + fraction).replace(/^0+/, "");
  let exponent = Number(match[4] || 0) - fraction.length;
  const trailing = digits.length - digits.replace(/0+$/, "").length;
  if (trailing) { digits = digits.slice(0, -trailing); exponent += trailing; }
  return digits ? `${match[1]}${digits}e${exponent}` : "0";
}
// A number beyond Number.MAX_SAFE_INTEGER is kept only when its literal is exactly what the double itself prints:
// JS's shortest form (JSON.stringify) or the 17-digit form SQLite's json_quote may print for a REAL. Both read back
// as that very double, so decoding and re-writing lose nothing. A literal carrying more digits than the double
// holds (a 64-bit identifier such as 9007199254740993) would silently lose them, so it is refused: keep such ids
// as strings.
function lossyNumber(value, source) {
  if (!Number.isFinite(value)) return true;
  if (!Number.isInteger(value) || Number.isSafeInteger(value)) return false;
  const written = decimalParts(source);
  return written === null || (written !== decimalParts(String(value)) && written !== decimalParts(value.toPrecision(17)));
}
function unsafeLocation(root, marker, rowKey) {
  const parts = [];
  const walk = (value) => {
    if (value === marker) return true;
    if (value === null || typeof value !== "object") return false;
    for (const [key, child] of Object.entries(value)) {
      parts.push(Array.isArray(value) ? `[${key}]` : `.${key}`);
      if (walk(child)) return true;
      parts.pop();
    }
    return false;
  };
  const row = rowKey.split(SEP).join("/");
  return walk(root) ? `row ${row} at $${parts.join("")}` : `row ${row}`;
}
function parsePopulationJson(text, rowKey = "?") {
  let marker = null;
  const root = JSON.parse(text, (_key, value, context) => {
    if (marker === null && typeof value === "number" && lossyNumber(value, context && context.source)) {
      marker = { unsafe: context && context.source };
      return marker;
    }
    return value;
  });
  if (marker !== null) {
    throw new Error(`Unsafe integer ${marker.unsafe} in saved population ${unsafeLocation(root, marker, rowKey)}; ` +
      "preserve large identifiers as strings");
  }
  return root;
}
function owns(key, roots = READ_ROOTS) {
  const at = key.indexOf(SEP);
  return at < 0 ? roots.has(key) : GROUP_ROOTS.has(key.slice(0, at));
}
function hasTable(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}
function populationRelation(db) {
  try {
    return readPopulationRelation(db);
  } catch (error) {
    if (error.code !== "POPULATION_STATE_INVALID") throw error;
    throw new Error("The saved NPC population does not match the supported SQLite storage format.", { cause: error });
  }
}
function populationUpsert(db, relation) {
  // Shared stores provide an INSTEAD OF INSERT trigger. SQLite rejects an
  // outer UPSERT clause on a view even when that trigger performs the upsert.
  const conflict = relation === "table" ? " ON CONFLICT(key) DO UPDATE SET json=excluded.json" : "";
  return db.prepare('INSERT INTO "npcRuntimeState" (key,json) VALUES (?,?)' + conflict);
}
function canonicalPopulationState(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalPopulationState).join(",")}]`;
  if (record(value)) return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalPopulationState(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function populationStateHash(state) {
  return crypto.createHash("sha256").update(canonicalPopulationState(state)).digest("hex");
}
function preservationHash(state, opaque) {
  return crypto.createHash("sha256").update(canonicalPopulationState(state)).update("\n")
    .update(canonicalPopulationState(opaque)).digest("hex");
}

function createPopulationSqliteAdapter(db, { writable = false, onReadError = null } = {}) {
  const exists = populationRelation(db);
  const cache = new Map();
  const get = exists ? db.prepare('SELECT json FROM "npcRuntimeState" WHERE key=?') : null;
  const groupRows = exists ? db.prepare('SELECT key,json FROM "npcRuntimeState" WHERE key>=? AND key<? ORDER BY key') : null;
  const upsert = exists && writable ? populationUpsert(db, exists) : null;
  const remove = exists && writable ? db.prepare('DELETE FROM "npcRuntimeState" WHERE key=?') : null;
  function rootValue(root) {
    if (cache.has(root)) return cache.get(root);
    const found = get && get.get(root);
    let value = found ? parsePopulationJson(found.json, root) : undefined;
    if (GROUP_ROOTS.has(root)) {
      const children = groupRows.all(root + SEP, root + " ");
      if (value !== undefined && !record(value)) throw new Error(`${root} collection container is not an object`);
      if (found || children.length) {
        value = { ...(value || {}) };
        for (const row of children) {
          const key = row.key.slice(root.length + 1);
          if (RESERVED.has(key) || key.includes(SEP)) throw new Error(`Invalid population entity key ${key}`);
          Object.defineProperty(value, key, { value: parsePopulationJson(row.json, row.key), enumerable: true, configurable: true, writable: true });
        }
      }
    }
    cache.set(root, value);
    return value;
  }
  function address(pth) {
    const parts = String(pth).split("/").filter(Boolean);
    if (!parts.length || !READ_ROOTS.has(parts[0]) || parts.some(part => RESERVED.has(part) || part.includes(SEP))) {
      throw new Error(`Invalid population storage path ${pth}`);
    }
    return parts;
  }
  return {
    read(table, pth) {
      if (table !== codec.TABLE_NAME || !exists) return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      try {
        const parts = address(pth);
        let value = rootValue(parts.shift());
        for (const part of parts) {
          if (!record(value) || !Object.hasOwn(value, part)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
          value = value[part];
        }
        return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" }
          : { success: true, data: copy(value) };
      } catch (error) { onReadError?.(error); return { success: false, errorMsg: "POPULATION_ROW_UNREADABLE", error }; }
    },
    write(table, pth, value) {
      if (!writable || table !== codec.TABLE_NAME || !upsert) throw new Error("Population adapter is read-only");
      const parts = address(pth), root = parts.shift();
      if (GROUP_ROOTS.has(root) && parts.length === 1) {
        const group = rootValue(root) || {};
        group[parts[0]] = copy(value);
        cache.set(root, group);
        upsert.run(root + SEP + parts[0], JSON.stringify(value));
      } else if (parts.length === 0 && !GROUP_ROOTS.has(root)) {
        cache.set(root, copy(value));
        upsert.run(root, JSON.stringify(value));
      } else throw new Error(`Unsupported population write path ${pth}`);
      return { success: true };
    },
    remove(table, pth) {
      if (!writable || table !== codec.TABLE_NAME || !remove) throw new Error("Population adapter is read-only");
      const parts = address(pth), root = parts.shift();
      if (!GROUP_ROOTS.has(root) || parts.length !== 1) throw new Error(`Unsupported population removal path ${pth}`);
      const group = rootValue(root) || {};
      const present = Object.hasOwn(group, parts[0]);
      delete group[parts[0]];
      cache.set(root, group);
      remove.run(root + SEP + parts[0]);
      return present ? { success: true } : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
  };
}

function ownedRows(db) {
  if (!populationRelation(db)) return [];
  // No unrelated economy/capsuleer rows are parsed, materialized or claimed.
  const roots = [...READ_ROOTS];
  const predicate = roots.map(() => "(key=? OR (key>=? AND key<?))").join(" OR ");
  return db.prepare(`SELECT key,json FROM "npcRuntimeState" WHERE ${predicate} ORDER BY key`)
    .all(...roots.flatMap(root => [root, root + SEP, root + " "])).filter(row => owns(row.key));
}
function unknownFlatFields(rows) {
  const opaque = {};
  for (const row of rows) {
    const known = FLAT_KEYS.get(row.key);
    if (!known) continue;
    const value = JSON.parse(row.json);
    if (!record(value)) continue; // The authoritative codec reports malformed rows.
    const extra = Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)));
    if (Object.keys(extra).length) opaque[row.key] = extra;
  }
  return opaque;
}
function stockHistory(db) {
  if (!hasTable(db, "livingCorporationStock")) return false;
  const row = db.prepare('SELECT json FROM "livingCorporationStock" WHERE key=?').get("meta");
  return Boolean(row && Number(JSON.parse(row.json)?.schemaVersion) >= 1);
}

function validateStateShape(state) {
  if (!record(state)) throw new Error("NPC population state is not an object");
  if (state.schemaVersion !== undefined && state.schemaVersion !== codec.SCHEMA_VERSION) {
    throw new Error("Unsupported NPC population state schema " + state.schemaVersion);
  }
  for (const key of ["actors", "flights", "encounters", "retirements", "offgridKills"]) {
    if (state[key] !== undefined && !record(state[key])) throw new Error(key + " is not an object");
  }
  for (const spec of codec.COLLECTION_SPECS) {
    if (!spec.container || state[spec.container] == null) continue;
    const container = state[spec.container];
    if (!record(container)) throw new Error(spec.container + " is not an object");
    if (container[spec.containerKey] !== undefined && !record(container[spec.containerKey])) {
      throw new Error(spec.container + "." + spec.containerKey + " is not an object");
    }
  }
  for (const [key, minimum, integer] of [["stockGrantCapacityHighWater", 0, true],
    ["nextEncounterNumber", 1, true], ["nextConflictAtMs", 0, false]]) {
    const value = state[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < minimum ||
        (integer && !Number.isInteger(value)))) throw new Error(key + " would be coerced during normalization");
  }
  if (state.coveragePolicyApplied !== undefined && typeof state.coveragePolicyApplied !== "boolean") {
    throw new Error("coveragePolicyApplied would be coerced during normalization");
  }
  for (const key of ["populationCoverage", "familyAllocation", "roamingConflict", "corporateTerritories"]) {
    if (state[key] != null && !record(state[key])) throw new Error(key + " is not an object");
  }
  for (const key of ["populationMigration", "metrics"]) {
    if (state[key] !== undefined && !record(state[key])) throw new Error(key + " is not an object");
  }
  for (const key of ["pendingRoamingContacts", "pendingStockReturns", "retiredFlightIDs", "retiredActorIDs", "shipLossLog"]) {
    if (state[key] !== undefined && !Array.isArray(state[key])) throw new Error(key + " is not an array");
  }
  for (const key of ["pendingFlightKeys", "grandfatheredBusyFlightIDs", "pendingRetirementFlights", "retiredFlightIDs", "retiredActorIDs"]) {
    const value = state.populationMigration && state.populationMigration[key];
    if (value !== undefined && !Array.isArray(value)) throw new Error("populationMigration." + key + " is not an array");
  }
}

function normalizeForPreservation(state) {
  validateStateShape(state);
  return codec.normalizeState(state);
}

function readPopulationSnapshot({ dbPath, db: suppliedDb } = {}) {
  let db = suppliedDb;
  try {
    if (!db && (!dbPath || !fs.existsSync(dbPath))) return {
      ok: true, source: "missing", present: false, empty: true, stockHistory: false,
      state: null, contract: null, manifest: null, status: null, ownedRowKeys: [], mutableRowRoots: MUTABLE_ROW_ROOTS,
      stateHash: populationStateHash(null), preservationHash: preservationHash(null, {}), opaque: {},
    };
    if (!db) db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = ownedRows(db);
    // Validate every owned literal, including opaque metadata, before the shared
    // decoder or a hash can silently round a large identifier through Number.
    for (const row of rows) if (owns(row.key, MUTABLE_ROOT_SET)) parsePopulationJson(row.json, row.key);
    const history = stockHistory(db);
    // The codec takes a row it could not read for a missing one: SQLite's own error is told as what it is.
    let sqliteError = null;
    const onReadError = error => { if (Number.isInteger(error?.errcode) || String(error?.code).startsWith("SQLITE_")) sqliteError ??= error; };
    const storage = codec.createStorage(createPopulationSqliteAdapter(db, { onReadError }), null, normalizeForPreservation);
    const snapshot = storage.readSnapshot(codec.ROOT_PATH);
    if (sqliteError) throw sqliteError;
    const status = storage.getPersistenceStatus();
    if (snapshot.source === "refused") throw Object.assign(new Error(snapshot.reason), { code: "LU_POPULATION_STORAGE_REFUSED" });
    if (snapshot.source === "default" && rows.length) throw new Error(`No authoritative population snapshot: ${snapshot.reason || "invalid population rows"}`);
    const state = snapshot.state ? normalizeForPreservation(snapshot.state) : null;
    if (state) {
      for (const spec of codec.COLLECTION_SPECS) {
        const collection = spec.container ? state[spec.container]?.[spec.containerKey] || {} : state[spec.stateKey] || {};
        const validation = storage.validateCollection(collection, spec);
        if (!validation.valid) throw new Error(validation.reason);
      }
      if (status.lastCoercion) throw new Error("Population decoding would coerce saved contents");
    }
    const empty = !state || (!Object.keys(state.actors).length && !Object.keys(state.flights).length);
    if (empty && history) throw Object.assign(new Error("No usable NPC population exists beside the corporation stock genesis history"), { code: "LU_POPULATION_MISSING_WITH_STOCK" });
    const manifestRow = rows.find(row => row.key === codec.V2_PATHS.manifest.slice(1));
    const manifest = manifestRow ? JSON.parse(manifestRow.json) : null;
    const opaque = unknownFlatFields(rows);
    return {
      ok: true, source: snapshot.source, present: rows.length > 0, empty, stockHistory: history,
      state, manifest, status, opaque,
      contract: state ? {
        populationRevision: state.populationRevision ?? null,
        territoryVersion: state.corporateTerritories?.version ?? null,
        storageSchemaVersion: snapshot.source === "legacy" ? 1 : manifest?.storageSchemaVersion ?? null,
        rowSplitRevision: snapshot.source === "legacy" ? 0 : manifest?.rowSplitRevision ?? 0,
      } : null,
      stateHash: populationStateHash(state), preservationHash: preservationHash(state, opaque),
      // The legacy blob is never mutated by a format conversion and remains in
      // the raw protected-row audit. Unknown NPC roots remain protected too.
      ownedRowKeys: rows.filter(row => owns(row.key, MUTABLE_ROOT_SET)).map(row => row.key),
      mutableRowRoots: MUTABLE_ROW_ROOTS,
    };
  } catch (error) {
    return { ok: false, source: "refused", present: true, empty: false, state: null, contract: null,
      code: error.code || "LU_POPULATION_UNREADABLE", ...(Number.isInteger(error.errcode) ? { errcode: error.errcode } : {}),
      reason: error.message, message: error.message,
      mutableRowRoots: MUTABLE_ROW_ROOTS };
  } finally { if (db && !suppliedDb) db.close(); }
}

function writePopulationSnapshot(first, options = {}) {
  const { db, state, expectedPopulationRevision = 21, expectedTerritoryVersion = 1 } =
    first && typeof first.prepare === "function" ? { ...options, db: first } : first || {};
  if (!db || !state) throw new TypeError("writePopulationSnapshot requires an open writable db and state");
  const before = readPopulationSnapshot({ db });
  if (!before.ok) throw new Error(before.reason);
  const normalized = normalizeForPreservation(state);
  if (normalized.populationRevision !== expectedPopulationRevision || normalized.corporateTerritories?.version !== expectedTerritoryVersion) {
    throw new Error("Unsupported population gameplay contract for the named format migration");
  }
  const wanted = preservationHash(normalized, before.opaque);
  if (wanted !== before.preservationHash) throw new Error("A format-6 conversion may not change logical population state");
  if (before.contract?.storageSchemaVersion === codec.STORAGE_SCHEMA_VERSION &&
      before.contract.rowSplitRevision === codec.ROW_SPLIT_REVISION) {
    // Re-encoding a current save can replace physical typed fragment rows without
    // changing the population. Let the baseline record its receipt without that rewrite.
    return { ...before, written: false };
  }
  db.exec("SAVEPOINT lu_population_format_6");
  try {
    const storage = codec.createStorage(createPopulationSqliteAdapter(db, { writable: true }), null, normalizeForPreservation);
    const written = storage.writeState(normalized, { fullRewrite: true }, codec.ROOT_PATH);
    if (!written.success) throw written.error || new Error(written.errorMsg);
    const get = db.prepare('SELECT json FROM "npcRuntimeState" WHERE key=?');
    const put = populationUpsert(db, populationRelation(db));
    for (const root of GROUP_ROOTS) put.run(root, "{}");
    // Keep uninterpreted metadata while the V6 codec updates its own fields.
    for (const [key, extra] of Object.entries(before.opaque)) {
      const row = get.get(key);
      if (!row) throw new Error(`Population conversion removed opaque row ${key}`);
      put.run(key, JSON.stringify({ ...extra, ...JSON.parse(row.json) }));
    }
    const after = readPopulationSnapshot({ db });
    if (!after.ok || after.preservationHash !== wanted) throw new Error(`Population conversion did not preserve decoded state: ${after.reason || "hash mismatch"}`);
    db.exec("RELEASE lu_population_format_6");
    return { ...after, written: true };
  } catch (error) {
    db.exec("ROLLBACK TO lu_population_format_6; RELEASE lu_population_format_6");
    throw error;
  }
}

function populationEnabled(root) {
  const configDir = path.join(root, "server/src/config");
  const { createConfigManager } = require(path.join(configDir, "manager.js"));
  return createConfigManager({ rootDir: root, schemaDefinitions: require(path.join(configDir, "schema")) }).livingUniverseEnabled === true;
}
function readRequiredContract(root) {
  const file = path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json");
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  // Reading an older package's literal is only a compatibility fallback; new
  // releases publish the side-effect-free JSON authority above.
  const text = fs.readFileSync(path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js"), "utf8");
  const match = /const\s+POPULATION_REVISION\s*=\s*(\d+)\s*;/.exec(text);
  if (!match) throw new Error("The package's NPC population contract cannot be read");
  return { populationRevision: Number(match[1]), territoryVersion: 1, storageSchemaVersion: 6, legacyStorageSchemaVersions: [1, 2, 3, 4, 5] };
}
function checkPopulationCompatibility({ installRoot, dbPath, codeRoot = installRoot, enabled } = {}) {
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return { ok: true, reason: null, population: "empty" };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!populationRelation(db) && !stockHistory(db)) return { ok: true, reason: null, population: "empty" };
      if (!(enabled ?? populationEnabled(installRoot))) return { ok: true, reason: "population-disabled" };
      const saved = readPopulationSnapshot({ db });
      if (!saved.ok) return { ...saved, reason: "population-unreadable" };
      if (saved.empty) return { ok: true, reason: null, population: "empty" };
      const required = readRequiredContract(codeRoot);
      const actual = saved.contract;
      if (actual.populationRevision === required.populationRevision && actual.territoryVersion === required.territoryVersion &&
          [1, required.storageSchemaVersion, ...(required.legacyStorageSchemaVersions || [])].includes(actual.storageSchemaVersion)) {
        return { ok: true, reason: null, saved: actual, requiredRevision: required.populationRevision };
      }
      return { ok: false, reason: "population-incompatible", code: "LU_POPULATION_INCOMPATIBLE", saved: actual,
        requiredRevision: required.populationRevision,
        message: `Saved NPC population revision ${actual.populationRevision}, territory version ${actual.territoryVersion ?? "missing"}; ` +
          `this LU code requires revision ${required.populationRevision}, territory version ${required.territoryVersion}. ` +
          "Nothing was changed. Use LU's preserving update/migration path or restore a matching verified backup; this check never resets the world." };
    } finally { db.close(); }
  } catch (error) {
    return { ok: false, reason: "population-unreadable", code: "LU_POPULATION_UNREADABLE", message: error.message };
  }
}

module.exports = { MUTABLE_ROW_ROOTS, MUTABLE_ROW_PREFIXES, createPopulationSqliteAdapter, readPopulationSnapshot, writePopulationSnapshot,
  canonicalPopulationState, populationStateHash, checkPopulationCompatibility, readRequiredContract };
