"use strict";

// b23 L6: a table whose save meets a real "database is locked" during the stop is
// retried by the stop and committed. Before the fix the shutdown flush gave it one
// attempt, reported the failure and left the rows behind.
//
// The stop writes its unclean-stop marker BEFORE it starts retrying, so a launcher
// that kills the process mid-retry still leaves the next boot something to report,
// and withdraws it once every table has committed.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const shutdownCommit = require("../src/gameStore/shutdownCommit");
const harness = require("./helpers/b23ShutdownHarness");

const TABLE = "shipKillCounters";

test("a save that meets a held write lock at shutdown is retried and committed; the marker exists only while retrying", async t => {
  store.ensureTable(TABLE);
  assert.equal(store.write(TABLE, "/l6seed", { n: 0 }).success, true);
  assert.equal(store.flushTableSync(TABLE).success, true);

  // One attempt against a held lock blocks ~10 s (5 s owner-row check, 5 s save
  // wait) and fails; the first retry starts ~10.3 s in and gets through at 12 s.
  const lock = harness.holdWriteLockFromAnotherProcess(12_000);
  await lock.ready;
  t.after(() => lock.released);
  const captured = harness.captureStoreLog(t);
  assert.equal(store.write(TABLE, "/l6late", { n: 1 }).success, true);

  const markersWhenRetryStarted = [];
  const realRetry = shutdownCommit.retryFailedTables;
  t.mock.method(shutdownCommit, "retryFailedTables", (options) => {
    markersWhenRetryStarted.push(...harness.markerFiles());
    return realRetry(options);
  });

  const result = await store.shutdown("b23-l6-retry");
  await lock.released;

  assert.deepEqual(markersWhenRetryStarted, [`unclean-shutdown.${store._processRole}.json`],
    "the marker is on disk before the first retry, so a kill mid-retry is still reported at the next boot");
  assert.equal(result.success, true, "the stop is clean once the retry commits");
  assert.deepEqual(result.uncommitted, []);
  assert.equal(harness.savedRowCount(TABLE, "l6%"), 2, "the locked-out row reached the database");
  const entry = result.results.find((row) => row.table === TABLE);
  assert.equal(entry.success, true);
  assert.ok(entry.attempts > 1, "it took more than the single attempt");
  assert.ok(captured.matching(/shutdown flush retry 1 — 1 table\(s\) still NOT committed: shipKillCounters/, "WRN").length === 1,
    "a progress line names the table being retried");
  assert.equal(captured.matching(/shutdown flush result — committed: .*shipKillCounters.*; NOT committed: none/, "LOG").length, 1);
  assert.equal(captured.matching(/shutdown NOT clean/).length, 0);
  assert.equal(captured.matching(/unclean-stop marker was withdrawn/, "LOG").length, 1);
  assert.deepEqual(harness.markerFiles().filter((name) => !name.endsWith(".reported.json")), [],
    "a recovered stop leaves no marker for the next boot");
});
