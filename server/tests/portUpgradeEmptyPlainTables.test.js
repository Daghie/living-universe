"use strict";
require("./helpers/isolatedGameStore");

// Port 261130.2 P12: a schema 35 save rebuilt by rebuildSharedStore must keep the untyped (key, json) tables it
// holds even when one is empty. The server loads such a table at boot (gameStore/index.js loadSqliteTable ->
// sqliteStore.loadExistingRows) and a missing table throws SQLITE_TABLE_NOT_FOUND; the 261130.2 smoke boot died
// on exactly that for securityTagExchanges. The fabricated source is the current shared schema stamped
// user_version 35 plus two untyped tables (luEmptyPlain with 0 rows, luPlainRows with 2) and their _migrations
// rows. RED on 6917318eb, where the rebuild left the empty table out of the target. The last row pins the loader
// guard itself: a table the save does not have still throws (the guard stays, only the rebuild changed).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
const { APPLICATION_ID, PREVIOUS_SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { rebuildSharedStore } = require("../src/gameStore/rebuildSharedStore");

const PLAIN_ROWS = [["alpha", { value: 1 }], ["beta", { value: 2 }]];

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portP12-"));
let rebuilt = null;
let storeOpen = false;

// A schema 35 save: the shared schema, its version lowered to 35, and the untyped tables the server reads back.
function fabricateSource() {
  const source = path.join(root, "source.sqlite");
  fs.rmSync(source, { force: true });
  const db = new Database(source);
  try {
    db.pragma("foreign_keys = ON");
    installSharedSchema(db);
    db.exec(`CREATE TABLE "luEmptyPlain" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
    db.exec(`CREATE TABLE "luPlainRows" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
    const insert = db.prepare(`INSERT INTO "luPlainRows"(key, json) VALUES (?, ?)`);
    for (const [key, value] of PLAIN_ROWS) insert.run(key, JSON.stringify(value));
    const migration = db.prepare(`INSERT INTO _migrations(table_name, migrated_at) VALUES (?, ?)`);
    migration.run("luEmptyPlain", "2026-12-04T00:00:00.000Z");
    migration.run("luPlainRows", "2026-12-04T00:00:00.000Z");
    db.pragma(`user_version = ${PREVIOUS_SCHEMA_VERSION}`);
    assert.equal(db.pragma("application_id", { simple: true }), APPLICATION_ID);
  } finally {
    db.close();
  }
  return source;
}

function rebuildOnce() {
  if (rebuilt) return rebuilt;
  const source = fabricateSource();
  const output = path.join(root, "rebuilt.sqlite");
  const result = rebuildSharedStore(source, output);
  rebuilt = { source, output, result };
  return rebuilt;
}

function openStore(output) {
  sqliteStore.init(output);
  storeOpen = true;
}

test.after(() => {
  if (storeOpen) sqliteStore.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test("the rebuilt save keeps an empty plain table and a plain table with rows", () => {
  const { output, result } = rebuildOnce();
  const db = new Database(output, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all();
    assert.ok(tables.includes("luEmptyPlain"), "luEmptyPlain is a table in the rebuilt save");
    assert.ok(tables.includes("luPlainRows"), "luPlainRows is a table in the rebuilt save");
    assert.deepEqual(db.prepare(`SELECT key, json FROM "luEmptyPlain" ORDER BY key`).all(), []);
    const rows = db.prepare(`SELECT key, json FROM "luPlainRows" ORDER BY key`).all()
      .map(row => [row.key, JSON.parse(row.json)]);
    assert.deepEqual(rows, PLAIN_ROWS);
  } finally {
    db.close();
  }
  assert.deepEqual(result.leftOutTables.filter(({ name }) => name === "luEmptyPlain" || name === "luPlainRows"), []);
  assert.equal(result.converted.luEmptyPlain, 0);
  assert.equal(result.converted.luPlainRows, PLAIN_ROWS.length);
});

test("the server's boot load of the kept empty plain table does not throw SQLITE_TABLE_NOT_FOUND", () => {
  const { output } = rebuildOnce();
  openStore(output);
  assert.deepEqual(sqliteStore.loadExistingRows("luEmptyPlain"), []);
  assert.deepEqual(sqliteStore.loadExistingTableObject("luEmptyPlain"), {});
  assert.deepEqual(sqliteStore.loadExistingTableObject("luPlainRows"), { alpha: { value: 1 }, beta: { value: 2 } });
});

test("the loader still refuses a table the rebuilt save does not have", () => {
  const { output } = rebuildOnce();
  if (!storeOpen) openStore(output);
  assert.throws(
    () => sqliteStore.loadExistingRows("luMissingPlain"),
    error => error.code === "SQLITE_TABLE_NOT_FOUND" && error.table === "luMissingPlain",
  );
});
