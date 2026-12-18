"use strict";

// Port 261126.2 (conversion-shapes finding): v35 types miningRuntimeState (one row per entity, JSON checked by a view).
// LU's rowSubsplit chunk layout (marker rows + chunk keys) would be refused by that view, so a store opened as the
// shared schema switches the split OFF for every typed split table; a legacy store keeps it ON.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const rowSubsplit = require("../src/gameStore/rowSubsplit");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");

const TABLE = "miningRuntimeState";
function scratch(t, shared) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-subsplit-"));
  const dbPath = path.join(root, "store.sqlite");
  if (shared) {
    const seed = new Database(dbPath);
    seed.pragma(`application_id = ${APPLICATION_ID}`);
    seed.pragma(`user_version = ${SCHEMA_VERSION}`);
    seed.close();
  }
  t.after(() => { sqliteStore.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return dbPath;
}

test("the split switch turns every rowSubsplit function off for the table and back on", () => {
  assert.equal(rowSubsplit.tableHasSplit(TABLE), true);
  assert.ok(rowSubsplit.specFor(TABLE, "systems"));
  rowSubsplit.setTableDisabled(TABLE, true);
  try {
    assert.equal(rowSubsplit.tableHasSplit(TABLE), false);
    assert.equal(rowSubsplit.specFor(TABLE, "systems"), null);
  } finally { rowSubsplit.resetDisabledTables(); }
  assert.equal(rowSubsplit.tableHasSplit(TABLE), true);
});

test("a legacy store keeps the mining split ON", t => {
  sqliteStore.init(scratch(t, false));
  assert.equal(rowSubsplit.tableHasSplit(TABLE), true);
});

test("a shared v35 store turns the mining split OFF, and close turns it back ON", t => {
  sqliteStore.init(scratch(t, true));
  assert.equal(rowSubsplit.tableHasSplit(TABLE), false, "typed table: no chunk layout");
  sqliteStore.close();
  assert.equal(rowSubsplit.tableHasSplit(TABLE), true, "closing resets the switch");
});
