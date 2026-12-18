"use strict";

// SHUT-XEVE: a failed table flush pass during shutdown must not re-open the
// store. Before the fix the pass's `finally` reset shutdownInProgress, so a
// timer that fired between that pass and the process "exit" hook wrote a row
// after the shutdown flush had already run; the exit hook then handed that row
// to the closed persistence worker ("persistence write after close").
//
// The failed pass is still retryable (the exit hook gets its last synchronous
// chance), but the store stays closed for writers from the first pass on.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const xEveState = require("../src/services/xEve/xEveState");
const harness = require("./helpers/b23ShutdownHarness");

const TABLE = "shipKillCounters";
const HEALTHY = "shipDirt";

test("a failed shutdown flush pass keeps the store closed; no write lands after it and the failed table is reported", async (t) => {
  store.ensureTable(TABLE);
  store.ensureTable(HEALTHY);
  assert.equal(store.write(TABLE, "/shutx-seed", { n: 0 }).success, true);
  assert.equal(store.flushTableSync(TABLE).success, true);

  // A live writer from before the stop: the X-Eve state store over the same
  // game store, exactly as the scheduler timer would use it.
  const xEve = xEveState.createStateStore();
  xEve.ensureInitialized(1_700_000_000_000);
  assert.equal(xEve.flushDurably().success, true);
  assert.equal(store.isShutdownInProgress(), false);

  harness.refuseSaves(TABLE);
  t.after(harness.allowSaves);
  const captured = harness.captureStoreLog(t);
  assert.equal(store.write(TABLE, "/shutx-lost", { n: 1 }).success, true);
  assert.equal(store.write(HEALTHY, "/shutx-fine", { n: 2 }).success, true);

  const first = store.flushDirtyTablesForShutdown("SHUTX-SIGTERM");
  assert.equal(first.success, false, "the pass cannot commit the refused table");
  assert.deepEqual(
    first.results.filter((row) => !row.success).map((row) => row.table),
    [TABLE],
  );

  // R1: once shutdown starts it stays started -- a failed pass never re-opens
  // the store, so a timer firing now is refused instead of writing after close.
  assert.equal(store.isShutdownInProgress(), true, "a failed pass never re-opens the store");
  assert.throws(
    () => store.write(HEALTHY, "/shutx-after", { n: 3 }),
    /shutdown is in progress/,
  );
  const xEveWriteRefused = (() => {
    try {
      xEve.saveMeta({ ...xEve.getMeta(), updatedAtMs: 1_700_000_001_000 });
      return false;
    } catch (error) {
      return /shutdown is in progress/.test(error.message);
    }
  })();
  assert.equal(xEveWriteRefused, true, "the X-Eve writer is refused after the failed pass");
  assert.equal(store.isShutdownInProgress(), true, "a refused write does not clear it either");

  // R3: the failed table is named, with what did and did not commit.
  const failedLine = captured.matching(/shutdown flush FAILED for shipKillCounters: /, "ERR");
  assert.equal(failedLine.length, 1);
  assert.equal(
    captured.matching(/shutdown flush result — committed: shipDirt; NOT committed: shipKillCounters/, "ERR").length,
    1,
  );
  assert.equal(captured.matching(/shutdown flush incomplete — unresolved durable state remains/, "ERR").length, 1);

  // The exit hook's last synchronous chance still runs after a failed pass --
  // the retry is of the flush, never of the write gate.
  harness.allowSaves();
  const retried = store.flushDirtyTablesForShutdown("exit");
  assert.equal(retried.success, true, "a later pass still retries the failed table");
  assert.equal(store.isShutdownInProgress(), true, "the retry does not re-open the store either");
  assert.equal(harness.savedRowCount(TABLE, "shutx-lost"), 1, "the refused row landed on the retry");
  assert.throws(
    () => store.write(TABLE, "/shutx-later", { n: 4 }),
    /shutdown is in progress/,
  );
});
