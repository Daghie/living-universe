"use strict";

// b23 L6: a save that fails the same way every time (here an ABORT trigger, as a
// code bug or a bad row would). Waiting cannot help, so the stop does not retry
// it: it names the table in an ERROR at once, reports a non-clean result (the
// owner process turns that into a non-zero exit code) and leaves a marker for the
// next boot.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const store = require("../src/gameStore");
const shutdownCommit = require("../src/gameStore/shutdownCommit");
const { installOwnerProcessShutdown } = require("../src/gameStore/ownerProcessShutdown");
const harness = require("./helpers/b23ShutdownHarness");

const TABLE = "shipKillCounters";
const HEALTHY = "shipDirt";

test("a deterministically failing table: no retry wait, ERROR names it, non-clean result, marker for the next boot", async t => {
  store.ensureTable(TABLE);
  store.ensureTable(HEALTHY);
  assert.equal(store.write(TABLE, "/l6seed", { n: 0 }).success, true);
  assert.equal(store.flushTableSync(TABLE).success, true);

  harness.refuseSaves(TABLE);
  t.after(harness.allowSaves);
  const captured = harness.captureStoreLog(t);
  assert.equal(store.write(TABLE, "/l6lost", { n: 1 }).success, true);
  assert.equal(store.write(HEALTHY, "/l6fine", { n: 2 }).success, true);

  // The real exit-code path: the owner process exits with what the store reports.
  const exits = [];
  const processRef = { on() {}, exit: (code) => exits.push(code), exitCode: undefined };
  const owner = installOwnerProcessShutdown(store, { processRef, signals: [] });

  const startedAt = Date.now();
  await owner.shutdownAndExit("SIGINT");
  const elapsedMs = Date.now() - startedAt;
  const result = (await store.shutdownForSignal("SIGINT")).store;

  assert.deepEqual(exits, [1], "the process exits non-zero");
  assert.equal(result.success, false, "never a clean stop");
  assert.ok(elapsedMs < shutdownCommit.DEFAULT_RETRY_BUDGET_MS,
    `a failure that is not a storage failure is not waited on (${elapsedMs} ms)`);
  assert.equal(captured.matching(/shutdown flush retr(y|ied) /).length, 0, "no retry round");
  assert.deepEqual(result.uncommitted.map((entry) => entry.table), [TABLE]);
  assert.equal(harness.savedRowCount(HEALTHY, "l6%"), 1, "the healthy table was still committed");

  const verdict = captured.matching(/shutdown NOT clean — 1 table\(s\) NOT committed: shipKillCounters/, "ERR");
  assert.equal(verdict.length, 1, "one ERROR names the uncommitted table");
  assert.match(verdict[0].message, /not confirmed committed/);
  assert.equal(captured.matching(/shutdown flush result — committed: shipDirt; NOT committed: shipKillCounters/, "ERR").length, 1);
  assert.equal(captured.matching(/shutdown flush complete/).length, 0, "it never claims a complete flush");

  const marker = path.join(harness.STORE_ROOT, `unclean-shutdown.${store._processRole}.json`);
  const record = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert.equal(record.phase, "final", "the final verdict replaced the marker written before the retry");
  assert.deepEqual(record.tables.map((entry) => entry.table), [TABLE]);
  assert.match(shutdownCommit.formatBootLine(record), /previous stop .* was NOT clean: 1 table\(s\) were NOT committed: shipKillCounters/);
});
