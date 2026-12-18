"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
const { startBusyFlush } = require("./helpers/busyFlush");
const { waitForSave } = require("./helpers/finishPending");

// #272: the periodic X-Eve handoff counted only a handoff that landed AT the
// call. Queued (d5a0a23f), a handoff is held while ANY table's batch is in
// flight, which on a busy world is nearly every call, while the queue journals
// the rows in between unseen. After two durability intervals it reported
// X_EVE_DURABLE_HANDOFF_STALLED and marked persistence unhealthy (ingest and
// scheduler then refuse) although the state was durable. It now also counts a
// journal of its table completed after a blocked attempt.
const T0 = 1800000000000;

function runtimeWith(journal, extra = {}) {
  const blocked = () => ({ success: true, flushed: false, handedOff: false, blocked: true, pendingDirty: true });
  const stateStore = { ...createStateStore({ repo: createMemoryRepository() }),
    // b24 epoch-ack window: a blocked attempt stores journalMark(). The spread memory store's mark is
    // null, so the fake that moves the epoch must give the mark too (idle table: mark == epoch).
    requestDurableHandoff: blocked, journalEpoch: () => journal.epoch, journalMark: () => journal.epoch, ...extra };
  let nowMs = T0;
  const runtime = new XEveRuntime({ stateStore, clock: () => nowMs, monotonicClock: () => 0,
    options: { enabled: true, schedulerIntervalMs: 1000, durabilityIntervalMs: 2000 } });
  assert.equal(runtime.start().success, true);
  return { runtime, stop: () => runtime.stop() };
}

test("a busy world's X-Eve handoff is not stalled while its table keeps reaching the journal", t => {
  // Every call finds another batch in flight; between calls the queued flush
  // journals the table (the epoch moves), as on the played world.
  const journal = { epoch: 10 };
  const harness = runtimeWith(journal);
  t.after(harness.stop);
  for (let at = T0 + 2000; at <= T0 + 12000; at += 1000) {
    const result = harness.runtime.maintainPersistence(at);
    assert.equal(result.success, true, `${at - T0} ms: ${result.errorMsg}`);
    assert.equal(harness.runtime.persistenceHealthy, true);
    journal.epoch += 1;
  }
});

test("a handoff whose table never reaches the journal still stalls at the unchanged bound", t => {
  const journal = { epoch: 10 };
  const harness = runtimeWith(journal);
  t.after(harness.stop);
  assert.equal(harness.runtime.maintainPersistence(T0 + 2000).success, true);
  assert.equal(harness.runtime.maintainPersistence(T0 + 3000).success, true);
  assert.equal(harness.runtime.maintainPersistence(T0 + 3999).success, true);
  const stalled = harness.runtime.maintainPersistence(T0 + 4000);
  assert.equal(stalled.success, false);
  assert.equal(stalled.errorMsg, "X_EVE_DURABLE_HANDOFF_STALLED");
});

test("on the real store a blocked queued X-Eve handoff moves its journal epoch once it lands", async () => {
  const store = createStateStore();
  store.ensureInitialized(T0);
  store.flushDurably();
  startBusyFlush(database, "npcRuntimeState");
  assert.equal(store.saveReceipt({ operationID: "epoch-handoff", accountID: "acct", amount: 1,
    currency: "ISK", recordedAtMs: T0, detail: { kind: "fixture" } }).success, true);
  const before = store.journalEpoch();
  assert.ok(Number.isFinite(before), "the X-Eve store reports its table's journal epoch");
  assert.equal(store.requestDurableHandoff({ queue: true }).blocked, true);
  await waitForSave("npcRuntimeState", store.TABLE_NAME);
  assert.ok(store.journalEpoch() > before, "the queued handoff journaled the receipt in the background");
  assert.ok(database.readPersisted(store.TABLE_NAME, "/receiptsByOperationID/epoch-handoff").data);
});

// b24 belt-and-braces (coordinator 15 Nov): a store whose mark is unusable (null, NaN, missing)
// falls back to the epoch, so a blocked handoff is still recorded and a busy world never stalls.
for (const [name, mark] of [["null", () => null], ["NaN", () => NaN], ["missing", undefined]]) {
  test(`a ${name} journal mark falls back to the epoch: the busy-world handoff is not stalled`, t => {
    const journal = { epoch: 10 };
    const harness = runtimeWith(journal, { journalMark: mark });
    t.after(harness.stop);
    for (let at = T0 + 2000; at <= T0 + 12000; at += 1000) {
      const result = harness.runtime.maintainPersistence(at);
      assert.equal(result.success, true, `${at - T0} ms: ${result.errorMsg}`);
      assert.equal(harness.runtime.persistenceHealthy, true);
      journal.epoch += 1;
    }
  });
}
