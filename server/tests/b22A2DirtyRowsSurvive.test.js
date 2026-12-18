"use strict";

// b22 A2 step 1 (Test Orch ruling #3): the retirement checkpoint no longer queues a
// whole-population rewrite after a failed fence, because the store keeps the rows
// of a failed journal INSERT dirty. Prove it for a NON-busy error (errcode 19),
// on the synchronous fence and on the queued handoff, against the real store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { tapJournal } = require("./helpers/journalTap");

const TABLE = "npcRuntimeState";
const constraintError = () => Object.assign(new Error("UNIQUE constraint failed"), { code: "ERR_SQLITE_ERROR", errcode: 19 });

function seed(prefix) {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(store.write(TABLE, `/${prefix}${index}`, { index, settled: true }).success, true);
  }
}

// Fail the journal INSERT once, then let the real one through while recording its batch.
function failOnceThenRecord(t) {
  const batches = [];
  let failed = false;
  // legacy lane: the journal INSERT fails; direct lane: the submit to the worker fails
  tapJournal(t, (table, upserts, deletes) => {
    if (!failed) { failed = true; throw constraintError(); }
    batches.push({ table, upserts: upserts.map(([key]) => key), deletes });
  });
  return batches;
}

// The retry must re-diff only the tracked rows. If the keys were dropped the store
// would still land the rows, but through a full-table diff: the O(world) cost.
function stats() { return { ...store._flushStatsForTests }; }
function assertPartialRetry(before) {
  const after = stats();
  assert.equal(after.full, before.full, "no full-table diff to recover a failed fence");
  assert.equal(after.partial > before.partial, true, "the retry was a partial diff of the touched rows");
}

function assertLandedAndInDiff(prefix, batches) {
  assert.equal(batches.length >= 1, true, "the retry journaled a batch");
  const keys = batches.flatMap(batch => batch.upserts);
  for (let index = 0; index < 5; index += 1) {
    assert.equal(keys.some(key => key.includes(`${prefix}${index}`)), true, `diff holds ${prefix}${index}`);
    assert.deepEqual(store.readPersisted(TABLE, `/${prefix}${index}`).data, { index, settled: true });
  }
}

test("errcode 19 on flushTableSync: the same rows land on the next flush and are in its diff", t => {
  seed("e19sync");
  const batches = failOnceThenRecord(t);
  const before = stats();
  const failed = store.flushTableSync(TABLE);
  assert.equal(failed.success, false);
  assert.notEqual(failed.busy, true);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assertLandedAndInDiff("e19sync", batches);
  assertPartialRetry(before);
});

test("errcode 19 on the queued handoff: the same rows land on the next flush and are in its diff", t => {
  seed("e19queue");
  const batches = failOnceThenRecord(t);
  const before = stats();
  const failed = store.flushTableAsync(TABLE, { queue: true });
  assert.equal(failed.success, false);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assertLandedAndInDiff("e19queue", batches);
  assertPartialRetry(before);
});
