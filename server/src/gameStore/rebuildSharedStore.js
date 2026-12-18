// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// Rebuilds a save in the previous schema (35) as a new file in the current one (36).
// tools/Maintenance/upgrade-legacy-save.js runs it with the server stopped and installs the result; the old
// save is only read.
//
// Schema 36 drops the retired 24.01 AIR career goal tables and columns. A column dropped from a typed table
// moves the presence bits of the columns after it, so the rows are saved again into a fresh schema instead
// of being altered in place:
//   1. each runtime table's rows are read through the old save's own views, in the order the server loads
//      them, with the batch the save journal still holds for that table laid over them the way the server's
//      recovery applies it (upserts, then deletes);
//   2. careerSaveRetirement plans the move of career progress and claims into the achievements, then
//      rewrites or leaves out each row;
//   3. the rows are saved into a new schema 36 file through the store's own write path under the
//      maintenance owner lease, so they get the same text and part fingerprints the server writes, and
//      each table is read back and compared;
//   4. the rows that came from the journal are saved last through the store's journal recovery, which sets
//      a row the schema refuses aside in _persistence_rejected_rows exactly as the server's recovery would;
//   5. the file passes SQLite's integrity and foreign key checks and is published under the output name.
// Tables the new schema no longer has (the career tables) are left out and listed in the result.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");
const { APPLICATION_ID, PREVIOUS_SCHEMA_VERSION, SCHEMA_VERSION, TYPED_TABLES } = require("./shared-schema/version");
const { installSharedSchema } = require("./shared-schema/install");
const { assertOutsideSourceStore } = require("./storeRoot");
const { decodeForVerification, sameAfterConversion } = require("./migrateSharedStore");
const careerSaveRetirement = require("./careerSaveRetirement");

const SIDECARS = ["-wal", "-shm", "-journal"];
// The store's own bookkeeping, handled below rather than copied as runtime tables.
const STORE_TABLES = new Set(["_migrations", "_persistence_owners", "_persistence_outbox", "_persistence_rejected_rows"]);
// About as much as the server saves in one group save of a busy table.
const BATCH_ROWS = 2000;
// The rebuild can take much longer than the default 30 s lease.
const LEASE_MS = 5 * 60_000;
const RENEW_INTERVAL_MS = 30_000;

function objectType(db, name) {
  return db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").pluck().get(name) || null;
}

// A table the store made for a runtime table outside the typed schema: (key, json).
function isPlainTable(db, name) {
  const columns = db.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(name);
  return columns.length === 2 && columns[0] === "key" && columns[1] === "json";
}

function verifySource(db) {
  if (db.pragma("application_id", { simple: true }) !== APPLICATION_ID ||
      db.pragma("user_version", { simple: true }) !== PREVIOUS_SCHEMA_VERSION) {
    throw new Error(`Expected a schema ${PREVIOUS_SCHEMA_VERSION} Eve.js game save`);
  }
  if (objectType(db, "_persistence_owners") === "table" && db.prepare(
    "SELECT 1 FROM _persistence_owners WHERE active = 1 AND lease_expires_at > ? LIMIT 1",
  ).get(Date.now())) {
    throw new Error("The game save has an active writer. Stop Eve.js before upgrading it");
  }
}

// The batch the save journal still holds for each table (at most one per table, applied or not; the
// server's recovery replays both).
function readJournal(db) {
  const batches = new Map();
  if (objectType(db, "_persistence_outbox") !== "table") return batches;
  const rows = db.prepare(
    "SELECT operation_id, table_name, upserts_json, deletes_json FROM _persistence_outbox ORDER BY operation_id",
  ).all();
  for (const row of rows) {
    let upserts = null;
    let deletes = null;
    try {
      upserts = JSON.parse(row.upserts_json);
      deletes = JSON.parse(row.deletes_json);
      for (const entry of upserts) JSON.parse(entry[1]);
    } catch (_) {
      upserts = null;
    }
    if (!Array.isArray(upserts) || !Array.isArray(deletes) ||
        upserts.some(entry => !Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== "string" || typeof entry[1] !== "string") ||
        deletes.some(key => typeof key !== "string")) {
      throw new Error(`The save journal's batch ${row.operation_id} for ${row.table_name} cannot be read`);
    }
    batches.set(row.table_name, { upserts, deletes });
  }
  return batches;
}

// A table's rows as the server would hold them after recovering the journal, in load order, and the keys
// the journal batch wrote.
function readTable(db, table, journal) {
  const rows = new Map();
  if (objectType(db, table)) {
    for (const { key, json } of db.prepare(`SELECT key, json FROM "${table}"`).iterate()) rows.set(key, json);
  }
  const fromJournal = new Set();
  const batch = journal.get(table);
  if (batch) {
    for (const [key, json] of batch.upserts) {
      rows.set(key, json);
      fromJournal.add(key);
    }
    for (const key of batch.deletes) {
      rows.delete(key);
      fromJournal.delete(key);
    }
  }
  return { rows: Array.from(rows, ([key, json]) => ({ key, json })), fromJournal };
}

// The fresh schema 36 file, with the old save's table bookkeeping and set-aside rows copied over.
function createTarget(staged, sourceDb) {
  const db = new Database(staged);
  try {
    db.pragma("foreign_keys = ON");
    installSharedSchema(db);
    db.transaction(() => {
      if (objectType(sourceDb, "_migrations") === "table") {
        const insert = db.prepare("INSERT OR IGNORE INTO _migrations(table_name, migrated_at) VALUES (?, ?)");
        for (const row of sourceDb.prepare("SELECT table_name, migrated_at FROM _migrations").all()) {
          insert.run(row.table_name, row.migrated_at);
        }
      }
      if (objectType(sourceDb, "_persistence_rejected_rows") === "table") {
        db.exec(sourceDb.prepare("SELECT sql FROM sqlite_schema WHERE name = '_persistence_rejected_rows'").pluck().get());
        const rows = sourceDb.prepare("SELECT * FROM _persistence_rejected_rows ORDER BY rejection_id").all();
        if (rows.length > 0) {
          const columns = Object.keys(rows[0]);
          const insert = db.prepare(`INSERT INTO _persistence_rejected_rows(${columns.join(", ")})
            VALUES (${columns.map(() => "?").join(", ")})`);
          for (const row of rows) insert.run(columns.map(column => row[column]));
        }
      }
    }).immediate();
    return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all());
  } finally {
    db.close();
  }
}

function assertSameRows(reader, table, expected, label) {
  const saved = new Map(reader.prepare(`SELECT key, json FROM "${table}"`).all()
    .map(row => [row.key, decodeForVerification(row.json)]));
  if (saved.size !== expected.size) throw new Error(`${table} differs after the rebuild (${label})`);
  for (const [key, json] of expected) {
    if (!saved.has(key) || !sameAfterConversion(json, saved.get(key))) {
      throw new Error(`${table}[${key}] differs after the rebuild (${label})`);
    }
  }
}

function rebuildSharedStore(sourcePath, outputPath, { getAgentByID, nowMs = Date.now() } = {}) {
  const source = assertOutsideSourceStore(sourcePath);
  const output = assertOutsideSourceStore(outputPath);
  if ([output, ...SIDECARS.map(suffix => output + suffix)].some(file => fs.existsSync(file))) {
    throw new Error("The output database and its SQLite sidecars must be absent");
  }
  const sqliteStore = require("./sqliteStore");
  const dir = fs.mkdtempSync(path.join(path.dirname(output), ".rebuilt-game-store-"));
  const staged = path.join(dir, "gamestore.sqlite");
  const sourceDb = new Database(source, { readonly: true, fileMustExist: true });
  let reader = null;
  let fence = null;
  let storeOpen = false;
  try {
    // One read snapshot for everything below.
    sourceDb.exec("BEGIN");
    verifySource(sourceDb);
    const journal = readJournal(sourceDb);
    const read = table => readTable(sourceDb, table, journal).rows;
    const plan = careerSaveRetirement.prepare(read, { getAgentByID, nowMs });

    const targetTables = createTarget(staged, sourceDb);
    const sourceTables = sourceDb.prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).pluck().all();
    const plainTables = [...new Set([
      ...sourceTables.filter(name => !STORE_TABLES.has(name) && !targetTables.has(name) && isPlainTable(sourceDb, name)),
      ...[...journal.keys()].filter(name => !TYPED_TABLES.has(name) && !STORE_TABLES.has(name)),
    ])].sort();
    const leftOutTables = sourceTables
      .filter(name => !STORE_TABLES.has(name) && !targetTables.has(name) && !plainTables.includes(name))
      .map(name => ({ name, rows: sourceDb.prepare(`SELECT count(*) FROM "${name}"`).pluck().get() }));

    sqliteStore.init(staged);
    storeOpen = true;
    const stagedPath = sqliteStore.getDatabasePath();
    if (stagedPath !== path.resolve(staged)) throw new Error("The rebuild opened the wrong file");
    fence = sqliteStore.acquirePersistenceOwner(
      "maintenance", `rebuild-shared-store:${process.pid}:${crypto.randomUUID()}`, { leaseMs: LEASE_MS });
    let lastRenewal = Date.now();
    const renewIfNeeded = () => {
      if (Date.now() - lastRenewal >= RENEW_INTERVAL_MS) {
        fence = sqliteStore.renewPersistenceOwner(fence, { leaseMs: LEASE_MS });
        lastRenewal = Date.now();
      }
    };
    // Nothing the conversion loads may move the store to another file (such as the live save).
    const assertOnTarget = () => {
      if (sqliteStore.getDatabasePath() !== stagedPath) throw new Error("The rebuild lost its connection to the new save");
    };
    reader = new Database(staged, { readonly: true, fileMustExist: true });

    const converted = {};
    const journaled = [];
    for (const table of [...TYPED_TABLES.keys(), ...plainTables]) {
      // A plain table is made even when it holds no rows: the server loads such a table at boot
      // (an empty state), and a missing table fails that load.
      if (!TYPED_TABLES.has(table)) sqliteStore.ensureSqlTable(table);
      const { rows, fromJournal } = readTable(sourceDb, table, journal);
      const next = [];
      for (const row of rows) {
        const result = careerSaveRetirement.transformRow(table, row, plan);
        if (result) next.push(result);
      }
      if (table === "achievements") next.push(...careerSaveRetirement.newAchievementRows(plan));
      const saved = next.filter(row => !fromJournal.has(row.key));
      const fromBatch = next.filter(row => fromJournal.has(row.key));
      for (let start = 0; start < saved.length; start += BATCH_ROWS) {
        renewIfNeeded();
        assertOnTarget();
        sqliteStore.applyChanges(table, saved.slice(start, start + BATCH_ROWS).map(row => [row.key, row.json]), [], fence);
      }
      // Read back every table the rebuild writes, empty or not: a typed table is a view that always
      // exists, a plain table was made above, and a table the rebuild failed to make throws here.
      assertSameRows(reader, table, new Map(saved.map(row => [row.key, row.json])), "saved rows");
      if (fromBatch.length > 0) journaled.push({ table, saved, rows: fromBatch });
      converted[table] = next.length;
    }

    // The journal's rows, through the store's own recovery: a row the schema refuses is set aside.
    const setAside = [];
    if (journaled.length > 0) {
      renewIfNeeded();
      assertOnTarget();
      sqliteStore.enqueuePersistenceOperations(journaled.map(({ table, rows }) => ({
        table, upserts: rows.map(row => [row.key, row.json]), deletes: [],
      })), fence);
      const recovered = sqliteStore.recoverPersistenceOperations(fence);
      const operationIDs = recovered.map(operation => operation.operationId);
      const rejected = objectType(reader, "_persistence_rejected_rows") === "table"
        ? reader.prepare(`SELECT operation_id, table_name, row_key, error FROM _persistence_rejected_rows
            WHERE operation_id IN (${operationIDs.map(() => "?").join(", ")})`).all(...operationIDs)
        : [];
      sqliteStore.acknowledgeRecoveredPersistenceOperations(operationIDs, fence);
      for (const { table, saved, rows } of journaled) {
        const refused = new Set(rejected.filter(row => row.table_name === table).map(row => row.row_key));
        for (const row of rejected) if (row.table_name === table) setAside.push({ table, key: row.row_key, error: row.error });
        const expected = new Map(saved.map(row => [row.key, row.json]));
        for (const row of rows) if (!refused.has(row.key)) expected.set(row.key, row.json);
        assertSameRows(reader, table, expected, "journal rows");
        converted[table] -= refused.size;
      }
    }

    sqliteStore.releasePersistenceOwner(fence);
    fence = null;
    reader.close();
    reader = null;
    sqliteStore.close();
    storeOpen = false;

    const check = new Database(staged, { fileMustExist: true });
    try {
      check.pragma("wal_checkpoint(TRUNCATE)");
      check.pragma("journal_mode = DELETE");
      if (check.pragma("application_id", { simple: true }) !== APPLICATION_ID ||
          check.pragma("user_version", { simple: true }) !== SCHEMA_VERSION ||
          check.pragma("integrity_check", { simple: true }) !== "ok" ||
          check.pragma("foreign_key_check").length > 0) {
        throw new Error("The rebuilt database failed integrity checks");
      }
    } finally {
      check.close();
    }

    // Link a closed database on the same volume. Publishing fails atomically if the output name was taken.
    fs.linkSync(staged, output);
    return { schemaVersion: SCHEMA_VERSION, output, converted, leftOutTables, setAside, career: plan.report };
  } finally {
    try {
      if (fence) sqliteStore.releasePersistenceOwner(fence);
    } catch (_) { /* the lease runs out by itself */ }
    if (reader) reader.close();
    if (storeOpen) sqliteStore.close();
    if (sourceDb.inTransaction) sourceDb.exec("COMMIT");
    sourceDb.close();
    for (const suffix of ["", ...SIDECARS]) fs.rmSync(staged + suffix, { force: true });
    fs.rmdirSync(dir);
  }
}

module.exports = { rebuildSharedStore };
