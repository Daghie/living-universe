"use strict";

// A second row level for the few row-group tables whose entities are themselves big maps.
//
// ROW_GROUPS (sqliteStore.js) stores one row per entity: miningRuntimeState keeps one row per
// solar system. A system's row held every asteroid of every belt in it -- 5,700 rocks, 2.2 MB on
// the 15.1 world -- so one rock mined down rewrote 2.2 MB, twice (table and journal), and the
// journal INSERT of such a row is what the game thread sat in for 6 s while the database was
// locked (perf-minerows, 1 Nov 2026).
//
// The in-memory shape does not change: callers still read and write
// `/systems/<systemID>/entities/<rockID>` and get the same nested object back. Only the stored
// rows differ:
//
//   systems\u001f<systemID>                                        the system record WITHOUT its
//                                                                  rocks and receipts; each split
//                                                                  field is replaced in place by
//                                                                  the marker {"__rowSplit": 1}
//   systems\u001f<systemID>\u001fentities\u001f<bucket>            the rocks whose id falls in the
//                                                                  bucket (id / 32, rounded down;
//                                                                  "x" for an id that is not a
//                                                                  plain integer)
//   systems\u001f<systemID>\u001fvirtualMiningTransactions\u001f<transactionID>
//                                                                  one off-grid mining receipt
//
// Rock ids of one belt are consecutive, so a belt is a handful of 32-rock rows of about 12 KB
// and one mined-down rock rewrites one of them.
//
// Reading a save in the older layout still works (the system row simply holds its rocks) and the
// first save converts it, in one journal batch. A save in this layout read by an older build
// shows empty belts (the rocks are in rows it does not know) -- see CHANGELOG.
//
// Fail closed. Two shapes cannot come from one atomic batch and are refused rather than guessed:
// a split row whose system record is missing, and a system record with a marker revision this
// build does not know. A split row beside a system record in the OLDER layout is a half-converted
// save: the older record still holds everything, so it wins and the next save converts again.

const SEP = "\u001f";
const REVISION = 1;
const MARKER = "__rowSplit";
const WILDCARD = "*";

const SPLITS = {
  miningRuntimeState: {
    systems: {
      fields: [
        { name: "entities", size: 32 },
        { name: "virtualMiningTransactions", each: true },
      ],
    },
  },
};

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Port 261126.2: a store opened as the shared v35 schema holds a typed table (one row per entity, JSON validated by
// a view) for miningRuntimeState: the split layout (marker rows + chunk keys) would be refused by that view. The
// sqliteStore switches a table OFF here when it opens a typed store; off = every function below sees no split table.
const disabledTables = new Set();
function setTableDisabled(table, disabled) {
  if (disabled) disabledTables.add(table); else disabledTables.delete(table);
}
function resetDisabledTables() { disabledTables.clear(); }
function isTableDisabled(table) { return disabledTables.has(table); }

function specFor(table, group) {
  if (disabledTables.has(table)) return null;
  const groups = SPLITS[table];
  return groups && Object.prototype.hasOwnProperty.call(groups, group) ? groups[group] : null;
}

function fieldFor(spec, name) {
  return spec.fields.find(field => field.name === name) || null;
}

function tableHasSplit(table) {
  return !disabledTables.has(table) && Boolean(SPLITS[table]);
}

function bucketOf(field, entityID) {
  const text = String(entityID);
  if (field.each) {
    if (text.includes(SEP) || text === WILDCARD) {
      throw new Error(`row key contains a reserved character: ${field.name}.${text}`);
    }
    return text;
  }
  return /^[0-9]{1,15}$/.test(text) ? String(Math.floor(Number(text) / field.size)) : "x";
}

function chunkRowKey(group, entityKey, fieldName, bucket) {
  return [group, entityKey, fieldName, bucket].join(SEP);
}

function remainderRowKey(group, entityKey) {
  return group + SEP + entityKey;
}

// "systems\u001f30004617\u001fentities\u001f12" -> { group, entityKey, field, bucket }; null for any other row.
function parseChunkRowKey(rowKey) {
  const parts = String(rowKey).split(SEP);
  return parts.length === 4 ? { group: parts[0], entityKey: parts[1], field: parts[2], bucket: parts[3] } : null;
}

function hasMarker(value) {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, MARKER);
}

function anyMarker(spec, record) {
  return isRecord(record) && spec.fields.some(field => hasMarker(record[field.name]));
}

// A system record in the layout before the split: it holds its rocks or receipts itself.
function isOlderLayoutRecord(spec, record) {
  return isRecord(record) && !anyMarker(spec, record) &&
    spec.fields.some(field => isRecord(record[field.name]) && Object.keys(record[field.name]).length > 0);
}

function splittable(spec, record) {
  return isRecord(record) && spec.fields.some(field => isRecord(record[field.name]));
}

// The record without its split fields, markers in place; the split fields cut into rows.
function splitRecord(spec, record) {
  const remainder = { ...record };
  const chunks = []; // { field, bucket, value }
  for (const field of spec.fields) {
    const source = record[field.name];
    if (!isRecord(source)) continue;
    const byBucket = new Map();
    for (const id of Object.keys(source)) {
      if (id.includes(SEP)) throw new Error(`entity key contains reserved separator: ${field.name}.${id}`);
      const bucket = bucketOf(field, id);
      let chunk = byBucket.get(bucket);
      if (!chunk) byBucket.set(bucket, chunk = {});
      chunk[id] = source[id];
    }
    for (const [bucket, value] of byBucket) chunks.push({ field: field.name, bucket, value });
    remainder[field.name] = { [MARKER]: REVISION };
  }
  return { remainder, chunks };
}

// One row of a live record, the way splitRecord would have stored it; undefined when empty.
// LU T3a (20 Nov 2026): one diff pass asks for many rows of the same system, and each row used to
// scan every rock of it (5,700 rocks -> ~180 rows -> ~1 M bucketOf calls to diff one whole system).
// While withChunkMemo runs, a field object is bucketed once and every row of it is a lookup. The
// pass is synchronous, so nothing can write between the bucketing and the lookups; the memo is
// dropped when the pass returns, so it never outlives the objects it describes. Callers only
// stringify or deep-clone a row value (transientRows.value), so sharing the chunk object is safe.
// A caller may pass its own memo to keep across passes (the budgeted diff cursor keeps one per table
// mutation revision: any write() or remove() on the table drops it, see gameStore runDiffCursor).
let chunkMemo = null; // WeakMap(field object -> Map(bucket -> chunk)) while a diff pass runs
function withChunkMemo(fn, memo = null) {
  if (chunkMemo) return fn();
  chunkMemo = memo || new WeakMap();
  try { return fn(); } finally { chunkMemo = null; }
}

function chunkOf(spec, record, fieldName, bucket) {
  const field = fieldFor(spec, fieldName);
  if (!field || !isRecord(record) || !isRecord(record[fieldName])) return undefined;
  if (field.each) {
    return Object.prototype.hasOwnProperty.call(record[fieldName], bucket)
      ? { [bucket]: record[fieldName][bucket] } : undefined;
  }
  if (chunkMemo) {
    const source = record[fieldName];
    let byBucket = chunkMemo.get(source);
    if (!byBucket) {
      byBucket = new Map();
      // Same walk and insertion order as the loop below, so each chunk serialises identically.
      for (const id of Object.keys(source)) {
        const at = bucketOf(field, id);
        let chunk = byBucket.get(at);
        if (!chunk) byBucket.set(at, chunk = {});
        chunk[id] = source[id];
      }
      chunkMemo.set(source, byBucket);
    }
    return byBucket.get(bucket);
  }
  let chunk;
  for (const id of Object.keys(record[fieldName])) {
    if (bucketOf(field, id) === bucket) (chunk ||= {})[id] = record[fieldName][id];
  }
  return chunk;
}

// The system record as stored, for rowValueForKey.
function remainderOf(spec, record) {
  if (!splittable(spec, record)) return record;
  const remainder = { ...record };
  for (const field of spec.fields) {
    if (isRecord(record[field.name])) remainder[field.name] = { [MARKER]: REVISION };
  }
  return remainder;
}

function tornError(message, details) {
  const error = new Error(
    `${message} Refusing to load a partial table: restore the game store (gamestore.sqlite and its ` +
    "-wal/-shm) from the backup taken before this version's first start.");
  error.code = "ROW_SUBSPLIT_TORN";
  Object.assign(error, details);
  return error;
}

function bucketOrder(a, b) {
  if (a === b) return 0;
  if (a === "x") return 1;
  if (b === "x") return -1;
  const left = Number(a), right = Number(b);
  return Number.isFinite(left) && Number.isFinite(right) && left !== right ? left - right : (a < b ? -1 : 1);
}

// Put the split fields back. `byField` is Map(fieldName -> Map(bucket -> rows)) or undefined.
function joinRecord(spec, table, group, entityKey, record, byField) {
  if (!anyMarker(spec, record)) {
    // Older layout: the record holds everything itself. Stray split rows are from a
    // half-finished conversion and are ignored (the next save converts again).
    return record;
  }
  const joined = { ...record };
  for (const field of spec.fields) {
    const slot = record[field.name];
    if (!hasMarker(slot)) continue;
    if (slot[MARKER] !== REVISION) {
      throw tornError(
        `${table}.${group}.${entityKey}.${field.name}: row split revision ${JSON.stringify(slot[MARKER])} is not ${REVISION}.`,
        { table, group, entityKey });
    }
    const buckets = byField && byField.get(field.name);
    const rows = {};
    if (buckets) for (const bucket of [...buckets.keys()].sort(bucketOrder)) Object.assign(rows, buckets.get(bucket));
    joined[field.name] = rows;
  }
  return joined;
}

// Row keys that a write at `segments` ([group, entityKey, ...]) touches, or null if the table
// does not split that group. Whole-record and whole-field writes name the field's rows by
// wildcard; expandTrackedKeys resolves them at flush time against the cache and the baseline.
function dirtyKeysForPath(table, segments) {
  const spec = specFor(table, segments[0]);
  if (!spec || segments.length < 2) return null;
  const group = segments[0], entityKey = segments[1];
  const field = segments.length >= 3 ? fieldFor(spec, segments[2]) : null;
  if (field && segments.length >= 4) {
    return [chunkRowKey(group, entityKey, field.name, bucketOf(field, segments[3]))];
  }
  const keys = [remainderRowKey(group, entityKey)];
  if (segments.length === 2) {
    for (const each of spec.fields) keys.push(chunkRowKey(group, entityKey, each.name, WILDCARD));
  } else if (field) {
    keys.push(chunkRowKey(group, entityKey, field.name, WILDCARD));
  }
  return keys;
}

// Which split fields each STORED record row carries the marker for: Map(table -> Map(record row
// key -> Set(field name))). The flush baseline holds only a fingerprint of a row (perf-flushhash),
// so the text that shows the marker is read once, where gameStore saves or loads the row, and the
// answer is kept here. Memory only; one small Set per stored record row of a split table, never
// more than the baseline holds (forget / resetTable keep it in step).
const savedMarkers = new Map();

// LU T3a (20 Nov 2026): the stored chunk rows of each record field, Map(table -> Map(prefix ->
// Set(row key))), prefix = chunkRowKey(group, entity, field, ""). A whole-record or whole-field
// write is a wildcard; resolving it used to scan the whole baseline once per wildcard (every row
// of the table for every rewritten system). Kept by the same three calls that keep the baseline
// (noteSavedRow on every set, forgetSavedRow on every delete, resetSavedRows on every rebuild), so
// it holds exactly the baseline's chunk keys. The key strings are the baseline's own; the index adds
// one Set slot per chunk row. EVEJS_ROWSPLIT_CHUNK_INDEX=0 turns it off (rollback: the scan).
const savedChunks = new Map();
const savedChunkCounts = new Map(); // table -> chunk keys held (O(1) for the M5 holder reader)
const CHUNK_INDEX_ENABLED = process.env.EVEJS_ROWSPLIT_CHUNK_INDEX !== "0";

function chunkPrefixOf(rowKey) {
  const last = rowKey.lastIndexOf(SEP);
  return last > 0 ? rowKey.slice(0, last + 1) : null;
}

function noteSavedChunk(table, rowKey) {
  const prefix = chunkPrefixOf(rowKey);
  if (!prefix) return;
  let byPrefix = savedChunks.get(table);
  if (!byPrefix) savedChunks.set(table, byPrefix = new Map());
  let keys = byPrefix.get(prefix);
  if (!keys) byPrefix.set(prefix, keys = new Set());
  if (keys.has(rowKey)) return;
  keys.add(rowKey);
  savedChunkCounts.set(table, (savedChunkCounts.get(table) || 0) + 1);
}

function forgetSavedChunk(table, rowKey) {
  const byPrefix = savedChunks.get(table);
  const prefix = byPrefix && chunkPrefixOf(rowKey);
  const keys = prefix && byPrefix.get(prefix);
  if (!keys || !keys.delete(rowKey)) return;
  savedChunkCounts.set(table, (savedChunkCounts.get(table) || 1) - 1);
  if (keys.size === 0) byPrefix.delete(prefix);
}

// Diagnostics (M5 holder sizes, O(1)): prefixes (one per stored system field) and chunk keys held.
function savedChunkIndexSize(table) {
  const byPrefix = savedChunks.get(table);
  return { prefixes: byPrefix ? byPrefix.size : 0, keys: savedChunkCounts.get(table) || 0 };
}

// Test-lane check: the index equals a scan of `baseline` for every chunk prefix.
function savedChunkIndexMatches(table, baseline) {
  const expected = new Map();
  for (const key of baseline.keys()) {
    const chunk = parseChunkRowKey(key);
    if (!chunk || !fieldFor(specFor(table, chunk.group) || { fields: [] }, chunk.field)) continue;
    const prefix = chunkPrefixOf(key);
    if (!expected.has(prefix)) expected.set(prefix, new Set());
    expected.get(prefix).add(key);
  }
  const actual = savedChunks.get(table) || new Map();
  if (actual.size !== expected.size) return false;
  let total = 0;
  for (const keys of expected.values()) total += keys.size;
  if ((savedChunkCounts.get(table) || 0) !== total) return false;
  for (const [prefix, keys] of expected) {
    const have = actual.get(prefix);
    if (!have || have.size !== keys.size) return false;
    for (const key of keys) if (!have.has(key)) return false;
  }
  return true;
}

function recordRowSpec(table, rowKey) {
  const sepAt = rowKey.indexOf(SEP);
  if (sepAt <= 0 || rowKey.indexOf(SEP, sepAt + 1) >= 0) return null;
  return specFor(table, rowKey.slice(0, sepAt));
}

// gameStore calls this for every row it puts into a table baseline, with the text it just
// fingerprinted. Rows that are not a split table's record row cost one key check.
function noteSavedRow(table, rowKey, serialized) {
  if (!SPLITS[table] || disabledTables.has(table) || typeof rowKey !== "string") return;
  if (CHUNK_INDEX_ENABLED && isIndexedChunkKey(table, rowKey)) { noteSavedChunk(table, rowKey); return; }
  const spec = recordRowSpec(table, rowKey);
  if (!spec) return;
  let fields = null;
  if (typeof serialized === "string") {
    for (const field of spec.fields) {
      if (serialized.includes(`"${field.name}":{"${MARKER}":`)) (fields ||= new Set()).add(field.name);
    }
  }
  let rows = savedMarkers.get(table);
  if (!fields) { if (rows) rows.delete(rowKey); return; }
  if (!rows) savedMarkers.set(table, rows = new Map());
  rows.set(rowKey, fields);
}

// The baseline dropped this row.
function forgetSavedRow(table, rowKey) {
  const rows = savedMarkers.get(table);
  if (rows) rows.delete(rowKey);
  if (typeof rowKey === "string" && savedChunks.has(table)) forgetSavedChunk(table, rowKey);
}

// The table's baseline is being rebuilt or replaced.
function resetSavedRows(table) {
  savedMarkers.delete(table);
  savedChunks.delete(table);
  savedChunkCounts.delete(table);
}

// A stored row of a split field (one bucket of rocks, one receipt): the rows a wildcard names.
function isIndexedChunkKey(table, rowKey) {
  const chunk = parseChunkRowKey(rowKey);
  const spec = chunk && specFor(table, chunk.group);
  return Boolean(spec && fieldFor(spec, chunk.field));
}

function savedMarkerCount(table) {
  const rows = savedMarkers.get(table);
  return rows ? rows.size : 0;
}

function hasSavedMarker(table, rowKey, fieldName) {
  const rows = savedMarkers.get(table);
  const fields = rows && rows.get(rowKey);
  return Boolean(fields && fields.has(fieldName));
}

// Resolve wildcards and make sure a record row that must carry a marker is written with it.
// `baseline` is the baseline Map (stored row key -> fingerprint); markers come from the saved-marker record.
function expandTrackedKeys(table, tracked, cacheObject, baseline) {
  let any = false;
  for (const key of tracked) {
    if (parseChunkRowKey(key)) { any = true; break; }
  }
  if (!any) return tracked;
  const out = new Set();
  for (const key of tracked) {
    const chunk = parseChunkRowKey(key);
    const spec = chunk ? specFor(table, chunk.group) : null;
    const field = spec ? fieldFor(spec, chunk.field) : null;
    if (!field) { out.add(key); continue; }
    const record = cacheObject && cacheObject[chunk.group] && cacheObject[chunk.group][chunk.entityKey];
    const remainder = remainderRowKey(chunk.group, chunk.entityKey);
    // A new system, or one whose stored record has no marker for this field yet (older layout,
    // or the field was absent when it was last saved), needs its record row written too:
    // without the marker its split rows are ignored on the next load.
    if (isRecord(record) && isRecord(record[field.name]) &&
      (!baseline.has(remainder) || !hasSavedMarker(table, remainder, field.name))) {
      out.add(remainder);
    }
    if (chunk.bucket !== WILDCARD) { out.add(key); continue; }
    const prefix = chunkRowKey(chunk.group, chunk.entityKey, field.name, "");
    if (CHUNK_INDEX_ENABLED) {
      const stored = savedChunks.get(table)?.get(prefix);
      if (stored) for (const key of stored) out.add(key);
    } else {
      for (const stored of baseline.keys()) if (stored.startsWith(prefix)) out.add(stored);
    }
    if (isRecord(record) && isRecord(record[field.name])) {
      for (const id of Object.keys(record[field.name])) {
        out.add(chunkRowKey(chunk.group, chunk.entityKey, field.name, bucketOf(field, id)));
      }
    }
  }
  return out;
}

module.exports = {
  SEP, REVISION, MARKER, WILDCARD, SPLITS, setTableDisabled, resetDisabledTables, isTableDisabled,
  specFor, fieldFor, tableHasSplit, bucketOf, chunkRowKey, remainderRowKey, parseChunkRowKey,
  isOlderLayoutRecord, splittable, splitRecord, chunkOf, remainderOf,
  joinRecord, tornError, dirtyKeysForPath, expandTrackedKeys,
  noteSavedRow, forgetSavedRow, resetSavedRows, savedMarkerCount, hasSavedMarker,
  withChunkMemo, savedChunkIndexSize, savedChunkIndexMatches,
};
