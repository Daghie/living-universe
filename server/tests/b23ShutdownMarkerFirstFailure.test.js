"use strict";

// b23 L6: the unclean-stop marker is on disk at the FIRST failed save, before the
// stop attempts its other unsaved tables. Against a locked database one attempt
// blocks about 10 s, so a stop with a few unsaved tables is still in its first
// pass when the launcher's 30 s grace ends; a marker written only after that pass
// would never be written, and the next boot would say nothing.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const shutdownCommit = require("../src/gameStore/shutdownCommit");
const harness = require("./helpers/b23ShutdownHarness");

const FAILS = "shipKillCounters";
const NEXT = "shipDirt";

test("the marker is written at the first failed save, before the next table is attempted", async t => {
  store.ensureTable(FAILS);
  store.ensureTable(NEXT);
  assert.equal(store.write(FAILS, "/l6seed", { n: 0 }).success, true);
  assert.equal(store.flushTableSync(FAILS).success, true);

  harness.refuseSaves(FAILS);
  t.after(harness.allowSaves);
  harness.captureStoreLog(t);
  // Dirty in this order, so the stop attempts FAILS first and NEXT second.
  assert.equal(store.write(FAILS, "/l6lost", { n: 1 }).success, true);
  assert.equal(store.write(NEXT, "/l6fine", { n: 2 }).success, true);

  // A flush prerequisite runs on this thread just before NEXT is saved: the one
  // place a test can look at the disk in the middle of the first pass.
  let markerBeforeNextTable;
  store.registerTableFlushPrerequisite(NEXT, "b23-l6-observe", () => {
    if (markerBeforeNextTable === undefined) markerBeforeNextTable = harness.readMarker(store._processRole);
    return true;
  });
  t.after(() => store.unregisterTableFlushPrerequisite(NEXT, "b23-l6-observe"));

  const result = await store.shutdown("b23-l6-first-failure");

  assert.ok(markerBeforeNextTable, "the marker exists while the first pass is still running");
  assert.equal(markerBeforeNextTable.phase, "retrying");
  assert.deepEqual(markerBeforeNextTable.tables.map((entry) => entry.table), [FAILS]);
  assert.deepEqual(markerBeforeNextTable.notAttempted, [NEXT], "it names the tables the stop had not reached");
  assert.match(shutdownCommit.formatBootLine(markerBeforeNextTable),
    /NOT clean \(it ended while its failed saves were still being retried\): 1 table\(s\) were NOT committed: shipKillCounters .*1 other table\(s\) had not been attempted yet: shipDirt/);

  // The finished stop replaces it with the verdict, which has nothing left unattempted.
  assert.equal(result.success, false);
  const verdict = harness.readMarker(store._processRole);
  assert.equal(verdict.phase, "final");
  assert.deepEqual(verdict.tables.map((entry) => entry.table), [FAILS]);
  assert.equal(verdict.notAttempted, undefined);
  assert.equal(harness.savedRowCount(NEXT, "l6%"), 1, "the table after the failed one was still saved");
});
