"use strict";

// Port 261126.2 P2a, R23 ruling (28 Nov): the LU direct lane stays STRICT. A row the schema
// refuses fails the whole batch (nothing of it commits: LU split saves are rows + manifest and a
// partial write is refused as torn at boot), and the error names table, row key and schema error.
// The stock set-aside (row by row + _persistence_rejected_rows) applies to the legacy lane only.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const sqliteStore = require("../src/gameStore/sqliteStore");

function scratch(t) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-strict-"));
  const dbPath = path.join(root, "strict.sqlite");
  const seed = new Database(dbPath);
  // A table whose schema refuses any json containing REFUSED (stands in for a v35 view trigger).
  seed.exec(`CREATE TABLE "strictLaneTable" (key TEXT PRIMARY KEY, json TEXT NOT NULL CHECK (json NOT LIKE '%REFUSED%'))`);
  seed.close();
  sqliteStore.init(dbPath);
  t.after(() => { sqliteStore.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return dbPath;
}
const count = (dbPath) => {
  const db = new Database(dbPath, { readonly: true });
  try { return db.prepare('SELECT count(*) AS n FROM "strictLaneTable"').get().n; } finally { db.close(); }
};

test("direct lane: a refused row fails the whole batch and the error names table, key and schema error", t => {
  const dbPath = scratch(t);
  const batch = [["good1", JSON.stringify({ a: 1 })], ["bad1", JSON.stringify({ a: "REFUSED" })], ["good2", JSON.stringify({ a: 2 })]];
  assert.throws(
    () => sqliteStore.applyDirectBatch("strictLaneTable", batch, []),
    (error) => /save refused upsert of strictLaneTable row "bad1"/.test(error.message) &&
      /CHECK constraint/.test(error.message) && error.rowKey === "bad1",
  );
  assert.equal(count(dbPath), 0, "strict: the good rows of a refused batch did not commit");
});

test("direct lane: a clean batch still commits", t => {
  const dbPath = scratch(t);
  sqliteStore.applyDirectBatch("strictLaneTable", [["ok", JSON.stringify({ a: 1 })]], []);
  assert.equal(count(dbPath), 1);
});
