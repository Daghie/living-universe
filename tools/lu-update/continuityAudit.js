"use strict";

// Offline preserving-migration evidence, never a tick/readiness poll. Capture a
// filename read-only, or a caller-owned DatabaseSync INSIDE its migration
// transaction: a second connection cannot see that transaction's pending edits.
// Callers own writer quiescence, integrity checks and commit/rollback.
//
// captureDatabase(fileOrDb, {
//   jsonColumns?: { table: [names] }, // defaults: json and *_json columns
//   maintenanceLease?: { ownerRole: "maintenance", instanceId },
//   logicalProjections?: [{ id, table, ownsRow(rawSqlRow), records(db) }],
//   exactRows?: true,            // see below
//   onRead?(rowsSoFar)           // called often while rows are read: renew locks, tell progress; a throw stops the read
// }) -> schema/data digests and bounded traversal statistics, no world rows.
// Projection records are sorted, unique { key: string, value } records from an
// INDEPENDENT semantic decoder. The adapter must include every owned business
// field, including unknown extension fields; this helper cannot prove that
// decoder's completeness. Unowned rows remain protected by their raw digest.
//
// compareDatabaseSnapshots(before, after, {
//   bookkeepingTables?: ["_lu_world_level", "_lu_world_steps", "_lu_market_steps", "_lu_world_identity", "_lu_world_upgrades"],
//   logicalProjections?: [id],
//   legacyReceiptHashAdoptions?: { table: [receiptIDs] },
//   schemaTransitions?: [{ table, fromSchemaDigest, toSchemaDigest, logicalProjection }]
// }) -> { ok, differences, allowedChanges }. Default comparison is strict.
// Projection approval never excuses a changed/deleted unowned row or a schema
// change by default. An authored schema transition also needs exact source and
// target schema fingerprints and a single approved projection owning ALL rows
// on both sides. Derive target fingerprints from the reviewed target schema;
// copying the actual post-migration fingerprint into its allowance proves
// nothing. Added/dropped tables and control-table schema transitions are refused.
//
// exactRows is the fast form, for a run in which no step may rewrite a protected row. It is stricter, never looser:
// every value is hashed as it is stored (type, every digit, every byte), in the table's own order, so a lost, added,
// doubled, swapped or changed row changes the digest. Two things the slow form accepts are refused here: the same JSON
// written another way, and the same rows stored in another order. Unreadable JSON is refused as before. Rows of a
// projection's table and the owner rows are always read in the slow form.
//
// JS memory is bounded to a current row/projection record, schema descriptors
// and at most 4096 SMALL migration receipts. SQLite sorts row digests (sortedLines), allowing
// equivalent JSON in no-PK tables without materializing their rows in JS.
// Filename captures configure SQLite's temporary sort storage as FILE. For an
// open handle the caller can do so before BEGIN; its settings are not changed.

const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const FORMAT = "lu.world-continuity.database.v1";
const CONTROL_COLUMNS = Object.freeze({
  _lu_world_level: ["id", "level", "updated_at"],
  _lu_world_steps: ["id", "level", "applied_at"],
  _lu_market_steps: ["id", "description", "applied_at"],
  _lu_world_identity: ["id", "world_id", "created_at"],
  _lu_world_upgrades: ["nonce", "package_hash", "backup_hash", "created_at"],
});
const MAX_CONTROL_ROWS = 4096;
const MAX_CONTROL_ID_BYTES = 1024;
const CHUNK_COLUMNS = 64;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function sha(text) { return crypto.createHash("sha256").update(text).digest("hex"); }
function quote(name) { return `"${String(name).replaceAll('"', '""')}"`; }
function own(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
function map() { return Object.create(null); }

class JsonNumber {
  constructor(source) {
    if (typeof source !== "string") throw failure("LU_CONTINUITY_JSON_NUMBER", "Lossless JSON number source requires Node 24.");
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
    if (!match) throw failure("LU_CONTINUITY_JSON_NUMBER", "Invalid JSON number source.");
    let digits = (match[2] + (match[3] || "")).replace(/^0+/, "");
    let exponent = BigInt(match[4] || "0") - BigInt((match[3] || "").length);
    const zeros = /0+$/.exec(digits);
    if (zeros) { digits = digits.slice(0, -zeros[0].length); exponent += BigInt(zeros[0].length); }
    this.value = digits ? `${match[1]}${digits}e${exponent}` : "0";
  }
}

function canonical(value, { projection = false } = {}) {
  if (value === null) return "null";
  if (value instanceof JsonNumber) return `n:${value.value}`;
  if (typeof value === "bigint") return `i:${value}`;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (typeof value === "number") {
    if (projection && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw failure("LU_CONTINUITY_UNSAFE_NUMBER", "Projection numbers must be finite and integer identities must use BigInt/string when outside the safe range.");
    }
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeDoubleBE(value);
    return `r:${bytes.toString("hex")}`;
  }
  if (value instanceof Uint8Array) return `b:${Buffer.from(value).toString("hex")}`;
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry, { projection })).join(",")}]`;
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key], { projection })}`).join(",")}}`;
  }
  throw failure("LU_CONTINUITY_VALUE", "Only explicit SQL values and plain projection records can be audited.");
}

function jsonValue(text) {
  try {
    return canonical(JSON.parse(text, (_key, value, context) =>
      typeof value === "number" ? new JsonNumber(context && context.source) : value));
  } catch (error) {
    if (error.code) throw error;
    throw failure("LU_CONTINUITY_JSON", `An audited JSON column is unreadable: ${error.message}`);
  }
}

function optionsPolicy(options) {
  const jsonColumns = options.jsonColumns || {};
  for (const [table, columns] of Object.entries(jsonColumns)) {
    if (!Array.isArray(columns) || columns.some((column) => typeof column !== "string")) {
      throw failure("LU_CONTINUITY_OPTIONS", `jsonColumns.${table} must be a column-name array.`);
    }
  }
  const lease = options.maintenanceLease || null;
  if (lease && (lease.ownerRole !== "maintenance" || typeof lease.instanceId !== "string" || !lease.instanceId)) {
    throw failure("LU_CONTINUITY_OPTIONS", "Only an exact maintenance owner role and instance may be normalized.");
  }
  const projections = options.logicalProjections || [];
  const ids = new Set();
  for (const entry of projections) {
    if (!entry || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) ||
        typeof entry.table !== "string" || !entry.table ||
        typeof entry.ownsRow !== "function" || typeof entry.records !== "function") {
      throw failure("LU_CONTINUITY_OPTIONS", "Each projection needs a unique id, exact table, ownsRow and independent records decoder.");
    }
    ids.add(entry.id);
  }
  const normalized = {
    jsonColumns: Object.fromEntries(Object.keys(jsonColumns).sort().map((table) => [table, [...jsonColumns[table]].sort()])),
    maintenanceLease: lease && { ownerRole: lease.ownerRole, instanceId: lease.instanceId },
    ...(options.exactRows ? { exactRows: true } : {}),
    projections: projections.map((entry) => ({ id: entry.id, table: entry.table,
      ownership: String(entry.ownsRow), decoder: String(entry.records) })).sort((a, b) => a.id.localeCompare(b.id)),
  };
  return { jsonColumns, lease, projections, exactRows: options.exactRows === true, onRead: options.onRead || (() => {}),
    digest: sha(canonical(normalized)) };
}

function controlSummary(name, sql, columns, objects, foreignKeys) {
  const expected = own(CONTROL_COLUMNS, name) ? CONTROL_COLUMNS[name] : null;
  if (!expected) return null;
  const names = columns.map((column) => column.name);
  const hasContentHash = ["_lu_world_steps", "_lu_market_steps"].includes(name) && names.join("|") === [...expected, "content_hash"].join("|");
  if (names.join("|") !== expected.join("|") && !hasContentHash) return null;
  const types = name === "_lu_world_upgrades" ? ["TEXT", "TEXT", "TEXT", "TEXT"] :
    name === "_lu_world_identity" ? ["INTEGER", "TEXT", "TEXT"] :
    name === "_lu_world_level" ? ["INTEGER", "INTEGER", "TEXT"] :
    name === "_lu_world_steps" ? ["TEXT", "INTEGER", "TEXT"] : ["TEXT", "TEXT", "TEXT"];
  if (hasContentHash) types.push("TEXT");
  if (columns.some((column, index) => String(column.type).toUpperCase() !== types[index] ||
      Number(column.hidden) !== 0 || Number(column.pk) !== (index === 0 ? 1 : 0) ||
      column.dflt_value !== null || index > 0 && column.name !== "content_hash" && Number(column.notnull) !== 1)) return null;
  if (name === "_lu_world_identity") {
    // New identity metadata has one exact reviewed shape, including its id=1
    // constraint. Column descriptors alone do not reveal arbitrary CHECKs.
    const shape = String(sql).replace(/[\s"`\[\]]/g, "").toLowerCase();
    if (!/^createtable(?:ifnotexists)?_lu_world_identity\(idintegerprimarykeycheck\(id=1\),world_idtextnotnull,created_attextnotnull\)$/.test(shape)) return null;
  } else if (name === "_lu_world_upgrades") {
    const shape = String(sql).replace(/[\s"`\[\]]/g, "").toLowerCase();
    if (!/^createtable(?:ifnotexists)?_lu_world_upgrades\(noncetextprimarykey,package_hashtextnotnull,backup_hashtextnotnull,created_attextnotnull\)$/.test(shape)) return null;
  }
  // Bookkeeping never includes user triggers: receipt and identity writes must
  // not carry hidden business-state side effects.
  if (foreignKeys.length || objects.some((entry) => entry.type !== "index" ||
      entry.sql !== null || !entry.name.startsWith("sqlite_autoindex_"))) return null;
  return { valid: true, rows: map(), contentHashes: map(), level: null, hasContentHash, count: 0 };
}

function addControlRow(control, table, row, digest) {
  if (!control) return;
  if (control.count >= MAX_CONTROL_ROWS) {
    throw failure("LU_CONTINUITY_CONTROL_LIMIT", `Migration bookkeeping exceeds ${MAX_CONTROL_ROWS} receipts.`);
  }
  if (table === "_lu_world_level") {
    if (row.id !== 1n || typeof row.level !== "bigint" || row.level < 0n || typeof row.updated_at !== "string") control.valid = false;
    control.level = typeof row.level === "bigint" ? row.level.toString() : null;
  } else if (table === "_lu_world_identity") {
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
    const stamp = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
    if (row.id !== 1n || typeof row.world_id !== "string" || !uuid.test(row.world_id) ||
        !Number.isFinite(stamp) || new Date(stamp).toISOString() !== row.created_at) control.valid = false;
  } else if (table === "_lu_world_upgrades") {
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
    const hash = /^[a-f0-9]{64}$/i;
    const stamp = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
    if (typeof row.nonce !== "string" || !uuid.test(row.nonce) ||
        typeof row.package_hash !== "string" || !hash.test(row.package_hash) ||
        typeof row.backup_hash !== "string" || !hash.test(row.backup_hash) ||
        !Number.isFinite(stamp) || new Date(stamp).toISOString() !== row.created_at) control.valid = false;
  } else {
    if (typeof row.id !== "string" || !row.id || typeof row.applied_at !== "string" ||
        table === "_lu_world_steps" && (typeof row.level !== "bigint" || row.level < 1n) ||
        table === "_lu_market_steps" && typeof row.description !== "string") control.valid = false;
  }
  const key = String(table === "_lu_world_upgrades" ? row.nonce : row.id);
  if (Buffer.byteLength(key) > MAX_CONTROL_ID_BYTES) { control.valid = false; control.count += 1; return; }
  if (own(control.rows, key)) control.valid = false;
  control.rows[key] = digest;
  if (control.hasContentHash && row.content_hash !== null &&
      (typeof row.content_hash !== "string" || !/^[a-f0-9]{64}$/i.test(row.content_hash))) control.valid = false;
  control.contentHashes[key] = control.hasContentHash ? row.content_hash : null;
  control.count += 1;
}

function tableSchema(db, name, sql, objects) {
  const columns = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all().map((column) => ({
    name: column.name, type: column.type, notnull: column.notnull,
    dflt_value: column.dflt_value, pk: column.pk, hidden: column.hidden,
  }));
  const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all().map((entry) => ({ ...entry }));
  return { columns, objects, foreignKeys, digest: sha(canonical({ sql, columns, objects, foreignKeys })) };
}

function readControl(db, table, control) {
  if (!control) return;
  const controls = db.prepare(`SELECT * FROM ${quote(table)}`);
  controls.setReadBigInts(true);
  for (const row of controls.iterate()) {
    const common = { ...row };
    delete common.content_hash;
    addControlRow(control, table, row, sha(canonical(common)));
  }
}

function captureProjection(db, adapter) {
  const hash = crypto.createHash("sha256");
  let previous = null;
  let records = 0;
  let largestRecordBytes = 0;
  for (const record of adapter.records(db)) {
    if (!record || typeof record.key !== "string" || !own(record, "value")) {
      throw failure("LU_CONTINUITY_PROJECTION", `Projection ${adapter.id} must yield keyed records.`);
    }
    const key = Buffer.from(record.key);
    if (previous && Buffer.compare(previous, key) >= 0) {
      throw failure("LU_CONTINUITY_PROJECTION_ORDER", `Projection ${adapter.id} keys must be unique and sorted in UTF-8 byte order.`);
    }
    previous = key;
    const encoded = canonical({ key: record.key, value: record.value }, { projection: true });
    hash.update(sha(encoded) + "\n");
    largestRecordBytes = Math.max(largestRecordBytes, Buffer.byteLength(encoded));
    records += 1;
  }
  return { table: adapter.table, records, digest: hash.digest("hex"), largestRecordBytes };
}

// Every value with its SQL type, so 1, 1.0 and '1' differ, and with its length, so no two rows read the same.
function exactValue(value) {
  if (value === null) return "n";
  if (typeof value === "string") return `t${value.length}:${value}`;
  if (typeof value === "bigint") return `i${value},`;
  if (typeof value === "number") return Object.is(value, -0) ? "r-0," : `r${value},`;
  return `b${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")},`;
}

// The digests of a table in sorted order. Not with ORDER BY on the statement itself: SQLite then calls our function for
// every row inside one step, and node frees nothing before that step ends (a table of 7.6 million rows ended the tool
// with "out of memory"). The digests are plain ASCII, so both ways of sorting give the same order.
const LINES_IN_MEMORY = 50000;
function* sortedLines(statement) {
  const lines = [];
  let sorter = null, insert = null;
  try {
    for (const { digest } of statement.iterate()) {
      if (lines.length < LINES_IN_MEMORY) { lines.push(digest); continue; }
      if (!sorter) {
        sorter = new DatabaseSync(""); // SQLite's own temporary file: gone with this connection
        sorter.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE lines(line TEXT); BEGIN");
        insert = sorter.prepare("INSERT INTO lines VALUES(?)");
        for (const line of lines) insert.run(line);
      }
      insert.run(digest);
    }
    if (!sorter) { yield* lines.sort(); return; }
    lines.length = 0;
    for (const { line } of sorter.prepare("SELECT line FROM lines ORDER BY line COLLATE BINARY").iterate()) yield line;
  } finally { sorter?.close(); }
}

function exactRows(db, table, columns, expressions, json, rowsBefore, onRead) {
  const badJson = expressions.filter((_, index) => json.has(columns[index]))
    .map((expression) => `(${expression} IS NOT NULL AND NOT (typeof(${expression})='text' AND json_valid(${expression})))`);
  const statement = db.prepare(`SELECT ${[...expressions, badJson.join(" OR ") || "0"].join(",")} FROM ${quote(table)} NOT INDEXED`);
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  const hash = crypto.createHash("sha256");
  const width = expressions.length;
  let rows = 0, largest = 0, text = "";
  for (const row of statement.iterate()) {
    if (row[width]) checkJson(db, table, columns, expressions, json);
    const from = text.length;
    for (let index = 0; index < width; index += 1) text += exactValue(row[index]);
    text += "\n";
    largest = Math.max(largest, text.length - from);
    if (text.length > 65536) { hash.update(text); text = ""; }
    rows += 1;
    if ((rows & 255) === 0) onRead(rowsBefore + rows);
  }
  hash.update(text);
  onRead(rowsBefore + rows);
  return { rows, largest, digest: hash.digest("hex") };
}

// SQLite refused a JSON text of this table. JSON.parse decides, as always: SQLite also refuses very deep nesting.
function checkJson(db, table, columns, expressions, json) {
  for (const [index, column] of columns.entries()) if (json.has(column)) {
    const query = db.prepare(`SELECT ${expressions[index]} AS value FROM ${quote(table)} NOT INDEXED WHERE ${expressions[index]} IS NOT NULL`);
    for (const { value } of query.iterate()) {
      if (typeof value !== "string") throw failure("LU_CONTINUITY_JSON", "A JSON column must contain TEXT or NULL.");
      jsonValue(value);
    }
  }
}

function captureDatabase(fileOrDb, options = {}) {
  const policy = optionsPolicy(options);
  const owned = typeof fileOrDb === "string";
  const db = owned ? new DatabaseSync(fileOrDb, { readOnly: true }) : fileOrDb;
  if (!db || typeof db.prepare !== "function" || typeof db.exec !== "function") {
    throw failure("LU_CONTINUITY_OPTIONS", "captureDatabase needs a filename or open DatabaseSync.");
  }
  const tables = map();
  const projections = map();
  let seen = 0;
  const stats = { tables: 0, rows: 0, largestRowBytes: 0, largestProjectionRecordBytes: 0 };
  try {
    if (owned) {
      db.exec("PRAGMA temp_store = FILE; PRAGMA cache_size = -4096; BEGIN");
    }
    const changesBefore = db.prepare("SELECT total_changes() AS n").get().n;
    const schemaBefore = db.prepare("PRAGMA schema_version").get().schema_version;
    const discovered = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND (lower(substr(name,1,7)) <> 'sqlite_' OR name='sqlite_sequence') ORDER BY name").all();
    if (discovered.some((entry) => entry.name === "_persistence_outbox") &&
        db.prepare('SELECT 1 FROM "_persistence_outbox" LIMIT 1').get()) {
      throw failure("LU_CONTINUITY_OUTBOX_NOT_EMPTY", "Queued persistence operations must be drained before migration; the outbox is not empty.");
    }
    let context = null;
    db.function("__lu_audit_chunk", { deterministic: true, varargs: true, useBigIntArguments: true }, (offset, ...values) => {
      const start = Number(offset);
      if (start === 0) context.row = map();
      const parts = values.map((value, n) => {
        const column = context.columns[start + n];
        context.row[column] = value;
        const encoded = context.json.has(column) && value !== null
          ? (typeof value === "string" ? `j:${jsonValue(value)}` : (() => { throw failure("LU_CONTINUITY_JSON", "A JSON column must contain TEXT or NULL."); })())
          : canonical(value);
        return encoded;
      });
      const encoded = canonical(parts);
      return `${sha(encoded)}:${Buffer.byteLength(encoded)}`;
    });
    db.function("__lu_audit_row", { deterministic: true, varargs: true }, (...chunks) => {
      let bytes = 0;
      if ((++seen & 255) === 0) policy.onRead(seen);
      const digests = chunks.map((chunk) => { const [digest, size] = chunk.split(":"); bytes += Number(size); return digest; });
      stats.largestRowBytes = Math.max(stats.largestRowBytes, bytes);
      let digest = sha(digests.join(""));
      const row = context.row;
      if (context.name === "_persistence_owners" && policy.lease &&
          row.owner_role === policy.lease.ownerRole && row.instance_id === policy.lease.instanceId) {
        const normalized = { ...row };
        for (const field of ["active", "lease_expires_at", "released_at"]) {
          if (own(normalized, field)) normalized[field] = null;
        }
        digest = sha(canonical(normalized));
      }
      let scope = "";
      for (const adapter of context.adapters) {
        const match = adapter.ownsRow(Object.freeze({ ...row }));
        if (typeof match !== "boolean") throw failure("LU_CONTINUITY_PROJECTION", `Projection ${adapter.id} ownsRow must return a boolean.`);
        if (match) {
          if (scope) throw failure("LU_CONTINUITY_PROJECTION", "Projection row ownership overlaps.");
          scope = adapter.id;
        }
      }
      return JSON.stringify([scope, digest]);
    });
    // Read once: asked per table, SQLite walks the whole list of a store with thousands of tables each time.
    const objects = map();
    for (const { tbl_name: table, ...entry } of db.prepare("SELECT tbl_name,type,name,sql FROM sqlite_master WHERE type IN ('index','trigger') ORDER BY type,name").iterate()) {
      (objects[table] ||= []).push(entry);
    }
    for (const entry of discovered) {
      const schema = tableSchema(db, entry.name, entry.sql, objects[entry.name] || []);
      const columns = schema.columns.filter((column) => column.hidden !== 1).map((column) => column.name);
      if (!columns.length) throw failure("LU_CONTINUITY_SCHEMA", `Cannot audit a table without readable columns: ${entry.name}`);
      const expressions = columns.map(quote);
      if (entry.name !== "sqlite_sequence" && !schema.columns.some((column) => Number(column.pk) > 0)) {
        const declared = new Set(columns.map((column) => column.toLowerCase()));
        const rowid = ["rowid", "_rowid_", "oid"].find((alias) => !declared.has(alias));
        if (!rowid) throw failure("LU_CONTINUITY_SCHEMA", `Hidden row identity is inaccessible in ${entry.name}.`);
        // An unknown table can use its implicit rowid as a persistent identity.
        // Protect it when no declared primary key supplies an explicit identity.
        let label = "__lu_hidden_rowid__";
        while (declared.has(label.toLowerCase())) label += "_";
        columns.push(label);
        expressions.push(quote(rowid));
      }
      const json = new Set(own(policy.jsonColumns, entry.name) ? policy.jsonColumns[entry.name] : columns.filter((column) => /^(?:json|.*_json)$/i.test(column)));
      if ([...json].some((column) => !columns.includes(column))) throw failure("LU_CONTINUITY_OPTIONS", `Unknown JSON column in ${entry.name}.`);
      const control = controlSummary(entry.name, entry.sql, schema.columns, schema.objects, schema.foreignKeys);
      context = { name: entry.name, columns, json, control, adapters: policy.projections.filter((adapter) => adapter.table === entry.name) };
      if (policy.exactRows && !context.adapters.length && entry.name !== "_persistence_owners") {
        const read = exactRows(db, entry.name, columns, expressions, json, seen, policy.onRead);
        seen += read.rows;
        readControl(db, entry.name, control);
        // Nothing here belongs to a projection: every row is protected.
        tables[entry.name] = { schemaDigest: schema.digest, columns: schema.columns, rows: read.rows, dataDigest: read.digest,
          unownedRows: read.rows, unownedDigest: read.digest, partitions: map(), control };
        stats.largestRowBytes = Math.max(stats.largestRowBytes, read.largest);
        stats.tables += 1;
        stats.rows += read.rows;
        continue;
      }
      const chunks = [];
      for (let offset = 0; offset < columns.length; offset += CHUNK_COLUMNS) {
        chunks.push(`__lu_audit_chunk(${offset},${expressions.slice(offset, offset + CHUNK_COLUMNS).join(",")})`);
      }
      const statement = db.prepare(`SELECT __lu_audit_row(${chunks.join(",")}) AS digest FROM ${quote(entry.name)}`);
      statement.setReadBigInts(true);
      const hash = crypto.createHash("sha256");
      const unowned = crypto.createHash("sha256");
      const partitionHashes = map();
      const partitions = map();
      for (const adapter of context.adapters) {
        partitionHashes[adapter.id] = crypto.createHash("sha256");
        partitions[adapter.id] = { rows: 0, digest: null };
      }
      let rows = 0;
      let unownedRows = 0;
      for (const line of sortedLines(statement)) {
        const [scope, digest] = JSON.parse(line);
        hash.update(line + "\n");
        if (!scope) { unowned.update(digest + "\n"); unownedRows += 1; }
        else { partitionHashes[scope].update(digest + "\n"); partitions[scope].rows += 1; }
        rows += 1;
        if ((rows & 4095) === 0) policy.onRead(seen);
      }
      for (const id of Object.keys(partitions)) partitions[id].digest = partitionHashes[id].digest("hex");
      readControl(db, entry.name, control);
      tables[entry.name] = { schemaDigest: schema.digest, columns: schema.columns,
        rows, dataDigest: hash.digest("hex"), unownedRows, unownedDigest: unowned.digest("hex"), partitions, control };
      stats.tables += 1;
      stats.rows += rows;
    }
    for (const adapter of policy.projections) {
      projections[adapter.id] = captureProjection(db, adapter);
      stats.largestProjectionRecordBytes = Math.max(stats.largestProjectionRecordBytes, projections[adapter.id].largestRecordBytes);
    }
    if (db.prepare("SELECT total_changes() AS n").get().n !== changesBefore ||
        db.prepare("PRAGMA schema_version").get().schema_version !== schemaBefore) {
      throw failure("LU_CONTINUITY_CAPTURE_MUTATED", "A continuity decoder changed its source connection during capture.");
    }
    return { format: FORMAT, policyDigest: policy.digest, tables, projections, stats };
  } finally {
    if (owned) db.close();
  }
}

function bookkeepingPreserved(name, before, after, adoptionIds) {
  if (!after || !after.control || !after.control.valid || before && (!before.control || !before.control.valid)) return false;
  if (name === "_lu_world_upgrades" && before && before.schemaDigest !== after.schemaDigest) return false;
  if (name === "_lu_world_identity") {
    return after.rows === 1 && (!before || before.rows === 1 &&
      before.schemaDigest === after.schemaDigest && before.control.rows["1"] === after.control.rows["1"]);
  }
  if (name === "_lu_world_level") {
    return after.rows === 1 && after.control.level !== null &&
      (!before || before.rows === 0 || before.rows === 1 && before.control.level !== null && BigInt(after.control.level) >= BigInt(before.control.level));
  }
  const oldRows = before ? before.control.rows : {};
  for (const [id, digest] of Object.entries(oldRows)) {
    if (after.control.rows[id] !== digest) return false;
    const oldHash = before.control.contentHashes[id], newHash = after.control.contentHashes[id];
    if (oldHash !== newHash && !(oldHash === null && newHash !== null && adoptionIds.has(id))) return false;
  }
  // Once the hashed ledger schema exists, every new receipt must carry its hash.
  if (after.control.hasContentHash && Object.keys(after.control.rows).some((id) =>
    !own(oldRows, id) && after.control.contentHashes[id] === null)) return false;
  return true;
}

function schemaTransitionDeclarations(options) {
  const entries = options.schemaTransitions || [];
  if (!Array.isArray(entries)) throw failure("LU_CONTINUITY_OPTIONS", "schemaTransitions must be exact authored schema edges.");
  const seen = new Set();
  return entries.map((entry) => {
    if (!entry || typeof entry.table !== "string" || !entry.table ||
        typeof entry.fromSchemaDigest !== "string" || !/^[a-f0-9]{64}$/i.test(entry.fromSchemaDigest) ||
        typeof entry.toSchemaDigest !== "string" || !/^[a-f0-9]{64}$/i.test(entry.toSchemaDigest) ||
        typeof entry.logicalProjection !== "string" || !entry.logicalProjection ||
        own(CONTROL_COLUMNS, entry.table.toLowerCase()) || ["_persistence_owners", "_persistence_outbox", "_migrations", "sqlite_sequence"].includes(entry.table.toLowerCase())) {
      throw failure("LU_CONTINUITY_OPTIONS", "Schema transitions need exact non-control table/schema fingerprints and a logical projection.");
    }
    const normalized = { ...entry, fromSchemaDigest: entry.fromSchemaDigest.toLowerCase(), toSchemaDigest: entry.toSchemaDigest.toLowerCase() };
    const key = JSON.stringify([normalized.table, normalized.fromSchemaDigest, normalized.toSchemaDigest]);
    if (seen.has(key) || normalized.fromSchemaDigest === normalized.toSchemaDigest) {
      throw failure("LU_CONTINUITY_OPTIONS", "Schema transitions must be unique source-to-target changes.");
    }
    seen.add(key);
    return normalized;
  });
}

function compareDatabaseSnapshots(before, after, options = {}) {
  const differences = [];
  const allowedChanges = [];
  if (!before || !after || !before.tables || !after.tables || !before.projections || !after.projections ||
      before.format !== FORMAT || after.format !== FORMAT || before.policyDigest !== after.policyDigest) {
    return { ok: false, differences: [{ kind: "capture-policy-changed" }], allowedChanges };
  }
  const bookkeeping = new Set(options.bookkeepingTables || []);
  for (const name of bookkeeping) {
    if (!own(CONTROL_COLUMNS, name)) throw failure("LU_CONTINUITY_OPTIONS", `Not migration bookkeeping: ${name}`);
  }
  for (const [table, ids] of Object.entries(options.legacyReceiptHashAdoptions || {})) {
    if (!bookkeeping.has(table) || !Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      throw failure("LU_CONTINUITY_OPTIONS", "Legacy receipt hash adoption needs exact IDs in a declared bookkeeping table.");
    }
  }
  const schemaTransitions = schemaTransitionDeclarations(options);
  const approved = new Set(options.logicalProjections || []);
  const proven = new Set();
  for (const id of approved) {
    const a = before.projections[id], b = after.projections[id];
    if (!a || !b || a.table !== b.table || a.records !== b.records || a.digest !== b.digest) {
      differences.push({ kind: "logical-state-changed", projection: id });
    } else proven.add(id);
  }
  for (const name of [...new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])].sort()) {
    const a = before.tables[name], b = after.tables[name];
    if (a && b && a.schemaDigest === b.schemaDigest && a.rows === b.rows && a.dataDigest === b.dataDigest) continue;
    const adoptions = new Set(options.legacyReceiptHashAdoptions && options.legacyReceiptHashAdoptions[name] || []);
    if (bookkeeping.has(name) && bookkeepingPreserved(name, a, b, adoptions)) {
      allowedChanges.push({ kind: "migration-bookkeeping", table: name });
      continue;
    }
    const schemaEdge = a && b && a.schemaDigest !== b.schemaDigest && schemaTransitions.find((entry) => {
      const id = entry.logicalProjection;
      return entry.table === name && a.schemaDigest === entry.fromSchemaDigest && b.schemaDigest === entry.toSchemaDigest &&
        proven.has(id) && before.projections[id].table === name && after.projections[id].table === name &&
        a.unownedRows === 0 && b.unownedRows === 0 &&
        a.partitions[id] && b.partitions[id] && a.partitions[id].rows === a.rows && b.partitions[id].rows === b.rows;
    });
    if (schemaEdge) {
      allowedChanges.push({ kind: "authored-schema-transition", table: name, projection: schemaEdge.logicalProjection });
      continue;
    }
    const partitionIds = new Set([...Object.keys(a && a.partitions || {}), ...Object.keys(b && b.partitions || {})]);
    const partitionsPreserved = [...partitionIds].every((id) => {
      const x = a && a.partitions[id], y = b && b.partitions[id];
      return x && y && (x.rows === y.rows && x.digest === y.digest || proven.has(id));
    });
    if (a && b && partitionIds.size && partitionsPreserved && a.schemaDigest === b.schemaDigest &&
        a.unownedRows === b.unownedRows && a.unownedDigest === b.unownedDigest) {
      allowedChanges.push({ kind: "representation-changed", table: name });
      continue;
    }
    differences.push({ kind: !a ? "table-added" : !b ? "table-deleted" :
      a.schemaDigest !== b.schemaDigest ? "schema-changed" : "rows-changed", table: name });
  }
  return { ok: differences.length === 0, differences, allowedChanges };
}

module.exports = { captureDatabase, compareDatabaseSnapshots };
