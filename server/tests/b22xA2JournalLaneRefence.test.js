"use strict";
// b22.x A2 (#410, TO CRITERIA "journal control"): the false-durable fix is for the DIRECT lane only.
// persistenceDirect: false on purpose: this file pins the LEGACY main-thread journal lane, where a handoff
// is durable once the journal INSERT ran (the journal row is replayed on restart), even while the worker
// is still applying it. A re-fence of that clean table with its journaled batch still in flight stays
// durable. The direct-lane equivalent (pending until the ack) is
// b22A2DirectStore.test.js "a re-fence of a clean table with an unacknowledged batch is pending".
require("./helpers/testEnv")({ persistenceDirect: false, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const { handoffFence } = require("../src/gameStore/durableHandoff");

test("journal lane control: a re-fence of a clean table whose journaled batch is still in flight stays durable", async () => {
  const T = "shipKillCounters";
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  assert.equal(handoffFence(store, T).durable, true, "control: a clean idle table is durable");
  const epochBefore = store.getTableJournalEpoch(T);
  assert.equal(store.write(T, "/journalRefence", { n: 1 }).success, true);
  // No event-loop turn from here on: the worker's acknowledgment cannot be processed yet.
  const first = handoffFence(store, T);
  assert.equal(first.durable, true, "the journal took the batch: durable");
  assert.ok(store.getTableJournalEpoch(T) > epochBefore, "the journal epoch moved on the INSERT, not on the ack");
  assert.equal(store.isTableFlushInFlight(T), true, "the journaled batch is still in flight (worker apply not acked)");
  for (let i = 0; i < 3; i++) {
    const again = handoffFence(store, T);
    assert.equal(again.durable, true, `re-fence ${i + 1}: a journaled in-flight batch is durable (replayed on restart)`);
    assert.equal(store.flushTableAsync(T, { queue: true }).pendingDirty, false, "the store reports nothing pending");
  }
  await store.waitForTableFlush(T);
  assert.equal(store.isTableFlushInFlight(T), false, "acknowledged");
  assert.equal(handoffFence(store, T).durable, true);
});
