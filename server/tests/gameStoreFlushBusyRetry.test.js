"use strict";

// #272 b20 R2 (store half): a synchronous flush that meets 'database is locked'
// (SQLITE_BUSY, the live b19 11:51:53 failure) is retryable. It keeps the rows
// it could not write dirty, so the next successful flush lands them unchanged,
// and it says it was busy, so a caller does not pay for a whole-population
// rewrite (markFullRewrite) to recover rows the store never dropped.

// LEGACY LANE ONLY (b22 A2): these three cases mock the main-thread journal INSERT
// (enqueuePersistenceOperation) and the main-connection reconcile, which the direct lane
// (the default) does not run. Direct-lane equivalents: b22A2DirectLane "1+5" (a held writer lock
// never reaches the game thread), b22A2DirectStore "a failed worker batch is re-dirtied by
// exact row", b22A2DirtyRowsSurvive (a non-busy error keeps the rows, partial diff).
require("./helpers/testEnv")({ persistenceDirect: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");

const TABLE = "npcRuntimeState";

function lockedError() {
  return Object.assign(new Error("database is locked"), {
    code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked",
  });
}

function seed(prefix) {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(store.write(TABLE, `/${prefix}${index}`, { index, settled: true }).success, true);
  }
}

function assertLanded(prefix) {
  for (let index = 0; index < 5; index += 1) {
    assert.deepEqual(store.readPersisted(TABLE, `/${prefix}${index}`).data, { index, settled: true },
      `row ${prefix}${index} landed unchanged`);
  }
}

test("R2 a busy journal insert keeps the rows dirty and reports busy", t => {
  seed("busyInsert");
  const insert = t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => { throw lockedError(); });
  const failed = store.flushTableSync(TABLE);
  assert.equal(failed.success, false);
  assert.equal(failed.busy, true, "SQLITE_BUSY is reported as retryable");
  insert.mock.restore();
  assert.equal(store.flushTableSync(TABLE).success, true);
  assertLanded("busyInsert");
});

test("R2 a busy reconcile keeps its journaled batch and reports busy", t => {
  seed("busyReconcile");
  const reconcile = t.mock.method(sqliteStore, "reconcilePersistenceOperation", () => { throw lockedError(); });
  const failed = store.flushTableSync(TABLE);
  assert.equal(failed.success, false);
  assert.equal(failed.busy, true, "SQLITE_BUSY is reported as retryable");
  reconcile.mock.restore();
  assert.equal(store.flushTableSync(TABLE).success, true);
  assertLanded("busyReconcile");
});

test("R2 a real data error is not reported as busy", t => {
  seed("dataError");
  const insert = t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => {
    throw Object.assign(new Error("UNIQUE constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 19 });
  });
  const failed = store.flushTableSync(TABLE);
  assert.equal(failed.success, false);
  assert.notEqual(failed.busy, true);
  insert.mock.restore();
  assert.equal(store.flushTableSync(TABLE).success, true);
});
