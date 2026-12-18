"use strict";

// b23 L6: the healthy stop is unchanged (no retry, no sleep, no new lines, no
// marker), and a boot after an unclean stop reports it in one line, once.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const shutdownCommit = require("../src/gameStore/shutdownCommit");

const STORE_ROOT = process.env.EVEJS_TEST_STORE_ROOT;
const A = "shipDirt";
const B = "shipKillCounters";

test("boot: one line when the previous stop left uncommitted tables, then never again", t => {
  // Written before the store is first opened, as the previous process would have.
  const role = require("../src/gameStore/persistenceRoles").configuredRole();
  shutdownCommit.writeMarker(STORE_ROOT, role, {
    reason: "SIGINT",
    tables: [{ table: "npcRuntimeState", reason: "FLUSH_ERROR: database is locked" }],
  });
  const harness = require("./helpers/b23ShutdownHarness");
  const captured = harness.captureStoreLog(t);
  const store = require("../src/gameStore");
  store.ensureTable(A);
  store.read(A, "/");
  store.read(A, "/");

  const lines = captured.matching(/previous stop/, "ERR");
  assert.equal(lines.length, 1, "exactly one line");
  assert.match(lines[0].message, /NOT clean: 1 table\(s\) were NOT committed: npcRuntimeState \(FLUSH_ERROR: database is locked\)/);
  assert.equal(fs.existsSync(path.join(STORE_ROOT, `unclean-shutdown.${role}.json`)), false,
    "the marker is consumed, so the boot after this one stays quiet");
});

test("a healthy stop: same lines as before, no retry, no sleep, no marker", async t => {
  const harness = require("./helpers/b23ShutdownHarness");
  const store = require("../src/gameStore");
  store.ensureTable(A);
  store.ensureTable(B);
  assert.equal(store.write(A, "/l6a", { n: 1 }).success, true);
  assert.equal(store.write(B, "/l6b", { n: 2 }).success, true);

  const captured = harness.captureStoreLog(t);
  const retry = t.mock.method(shutdownCommit, "retryFailedTables");
  const sleep = t.mock.method(shutdownCommit, "sleepSync");
  const result = await store.shutdown("b23-l6-healthy");

  assert.equal(result.success, true);
  assert.equal(retry.mock.callCount(), 0, "no retry pass on a healthy stop");
  assert.equal(sleep.mock.callCount(), 0, "no waiting on a healthy stop");
  assert.equal(harness.savedRowCount(A, "l6%"), 1);
  assert.equal(harness.savedRowCount(B, "l6%"), 1);

  const flushLines = captured.lines.map((line) => line.message.replace(/^\[GameStore\] role=\S+ pid=\d+ /, ""))
    .filter((message) => !/^persistence drained /.test(message));
  assert.deepEqual(flushLines, [
    "received b23-l6-healthy, flushing cache to disk...",
    "shutdown flush — writing 2 dirty table(s)...",
    `  ${A} flushed`,
    `  ${B} flushed`,
    "shutdown flush complete",
  ], "the healthy stop logs exactly what it logged before");
  assert.equal(captured.lines.filter((line) => line.level !== "LOG").length, 0);
  assert.deepEqual(harness.markerFiles().filter((name) => !name.endsWith(".reported.json")), []);
  assert.deepEqual(result.uncommitted, []);
});
