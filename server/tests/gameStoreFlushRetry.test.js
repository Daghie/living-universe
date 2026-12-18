"use strict";

// Port 261115.2: stock's flush retry, routed through Living Universe's flush gate.
// A failed debounce flush used to leave its table dirty with no timer until some later
// write touched it. Now it retries with a doubling backoff (4 s, 8 s, ... capped at 60 s),
// except for tables LU's gate keeps out of the debounce: a suspended table and a
// manual-flush table. A successful save starts the backoff over.
//
// LEGACY LANE: the failure is injected at the main-thread journal INSERT
// (enqueuePersistenceOperation), as gameStoreFlushBusyRetry does.
require("./helpers/testEnv")({ persistenceDirect: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { setTimeout: delay } = require("node:timers/promises");

const TABLE = "npcRuntimeState";

function diskError() {
  return Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 10 });
}

function seed(prefix) {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, `/${prefix}`, { prefix, settled: true }).success, true);
}

function settle(t) {
  // Leave the table clean and without a retry for the next case.
  t.mock.restoreAll();
  assert.equal(store._flushTableAsyncForTests(TABLE).success, true);
  assert.deepEqual(store._flushRetryStateForTests(TABLE), { delayMs: 0, armed: false, timer: false });
}

test.after(() => store._closeSqliteForTests());

test("a failed flush arms a retry; the backoff doubles up to 60 s; success clears it", async t => {
  seed("backoff");
  t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => { throw diskError(); });
  const seen = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const failed = store._flushTableAsyncForTests(TABLE);
    assert.equal(failed.success, false);
    assert.equal(store._isTableDirtyForTests(TABLE), true, "the rows stay dirty");
    const state = store._flushRetryStateForTests(TABLE);
    assert.equal(state.armed, true, `attempt ${attempt}: a retry timer is armed`);
    seen.push(state.delayMs);
  }
  assert.deepEqual(seen, [4000, 8000, 16000, 32000, 60000, 60000]);
  settle(t);
  // The journaled batch is applied by the persistence worker after the flush returns.
  const deadline = Date.now() + 5_000;
  while (!store.readPersisted(TABLE, "/backoff").data && Date.now() < deadline) await delay(10);
  assert.deepEqual(store.readPersisted(TABLE, "/backoff").data, { prefix: "backoff", settled: true });
});

test("a write while a retry waits replaces it with the ordinary debounce", t => {
  seed("replaced");
  t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => { throw diskError(); });
  assert.equal(store._flushTableAsyncForTests(TABLE).success, false);
  assert.equal(store._flushRetryStateForTests(TABLE).armed, true);
  assert.equal(store.write(TABLE, "/replaced2", { more: true }).success, true);
  const state = store._flushRetryStateForTests(TABLE);
  assert.equal(state.armed, false, "the retry timer was replaced");
  assert.equal(state.timer, true, "a debounce timer is armed");
  settle(t);
});

test("a suspended table is never retried, and suspension cancels a waiting retry", t => {
  seed("suspended");
  t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => { throw diskError(); });
  assert.equal(store._flushTableAsyncForTests(TABLE).success, false);
  assert.equal(store._flushRetryStateForTests(TABLE).armed, true);
  store.suspendTableFlush(TABLE, "TEST_SUSPENDED");
  try {
    assert.equal(store._flushRetryStateForTests(TABLE).timer, false, "suspension cleared the retry");
    // The gate itself refuses: a retry asked for while suspended is not armed.
    store._armFlushRetryForTests(TABLE);
    assert.equal(store._flushRetryStateForTests(TABLE).timer, false, "no timer for a suspended table");
    const refused = store._flushTableAsyncForTests(TABLE);
    assert.equal(refused.errorMsg, "FLUSH_SUSPENDED");
    assert.equal(store._flushRetryStateForTests(TABLE).timer, false);
  } finally {
    store.resumeTableFlush(TABLE);
  }
  settle(t);
});

test("a manual-flush table that is not owed a fence is never retried", t => {
  seed("manual");
  store.setTableAutoFlush(TABLE, false);
  try {
    t.mock.method(sqliteStore, "enqueuePersistenceOperation", () => { throw diskError(); });
    assert.equal(store._flushTableAsyncForTests(TABLE).success, false);
    const state = store._flushRetryStateForTests(TABLE);
    assert.equal(state.timer, false, "manual tables keep their own durability barrier");
    store._armFlushRetryForTests(TABLE);
    assert.equal(store._flushRetryStateForTests(TABLE).timer, false);
  } finally {
    store.setTableAutoFlush(TABLE, true);
  }
  settle(t);
});
