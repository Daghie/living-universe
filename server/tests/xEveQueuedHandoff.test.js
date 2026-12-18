"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const database = require("../src/gameStore");
const { tapJournal } = require("./helpers/journalTap");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
const { waitForSave } = require("./helpers/finishPending");

// #272: the X-Eve periodic handoff journaled xEveRuntime on the game thread
// while the persistence worker applied another table's batch, so the INSERT
// waited on the shared SQLite writer lock (1.13 s at 14:09:33 and 1.23 s at
// 14:16:37 UTC in the bundle 14 log). It now queues behind that batch once,
// and only while the retry still falls inside the unchanged stall bound.
const T0 = 1800000000000;
const BUSY = "npcRuntimeState";

function runtimeWith(handoff) {
  const calls = [];
  const requestDurableHandoff = options => { calls.push(options); return handoff(options); };
  const stateStore = { ...createStateStore({ repo: createMemoryRepository() }), requestDurableHandoff };
  let nowMs = T0;
  const runtime = new XEveRuntime({ stateStore, clock: () => nowMs, monotonicClock: () => 0,
    options: { enabled: true, schedulerIntervalMs: 1000, durabilityIntervalMs: 2000 } });
  const started = runtime.start();
  assert.equal(started.success, true, JSON.stringify(started).slice(0, 400));
  return { runtime, calls, stop: () => runtime.stop(), setNow: value => { nowMs = value; } };
}

const blocked = () => ({ success: true, flushed: false, handedOff: false, blocked: true, pendingDirty: true });

test("the periodic X-Eve handoff queues once, inside the unchanged stall bound", t => {
  const harness = runtimeWith(blocked);
  t.after(harness.stop);
  harness.calls.length = 0;
  let result = harness.runtime.maintainPersistence(T0 + 2000);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(harness.calls, [{ queue: true }], "the first periodic attempt queues");
  result = harness.runtime.maintainPersistence(T0 + 3000);
  assert.equal(result.success, true);
  assert.equal(harness.calls[1], undefined, "the retry hands off immediately, as before");
  result = harness.runtime.maintainPersistence(T0 + 3999);
  assert.equal(result.success, true, "not stalled before the old bound");
  result = harness.runtime.maintainPersistence(T0 + 4000);
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "X_EVE_DURABLE_HANDOFF_STALLED", "the stall bound is unchanged");
});

test("a forced X-Eve handoff never queues", t => {
  const harness = runtimeWith(() => ({ success: true, flushed: true, handedOff: true }));
  t.after(harness.stop);
  harness.calls.length = 0;
  const forced = harness.runtime.maintainPersistence(T0 + 100, { force: true });
  assert.equal(forced.success, true, JSON.stringify(forced));
  assert.deepEqual(harness.calls, [undefined]);
});

function countJournalInserts(t, table) {
  const started = [];
  // b22 A2: the legacy journal INSERT or the direct lane's submit.
  tapJournal(t, name => { if (name === table) started.push({ whileBusy: database.isTableFlushInFlight(BUSY) }); });
  return started;
}

function holdBusyBatch(sequence) {
  assert.equal(database.write(BUSY, "/xEveHandoffFixture", { sequence }).success, true);
  const handoff = database.flushTableAsync(BUSY);
  assert.equal(handoff.success, true);
  assert.equal(handoff.handedOff, true, "the busy table's batch is in flight");
}

async function settle() {
  const deadline = Date.now() + 10000;
  while (database.isTableFlushInFlight() || database.getShutdownNeeds().unflushedWrites) {
    if (Date.now() > deadline) throw new Error("X-Eve save stayed pending past the fixture deadline");
    await delay(10);
  }
}

test("a queued X-Eve handoff makes no journal INSERT while another batch is in flight", async t => {
  const store = createStateStore();
  store.ensureInitialized(T0);
  store.flushDurably();
  assert.equal(database.flushTableSync(BUSY).success, true);
  const started = countJournalInserts(t, store.TABLE_NAME);
  holdBusyBatch(1);
  assert.equal(store.saveReceipt({ operationID: "queued-handoff", accountID: "acct", amount: 1,
    currency: "ISK", recordedAtMs: T0, detail: { kind: "fixture" } }).success, true);
  const handoff = store.requestDurableHandoff({ queue: true });
  assert.equal(handoff.success, true);
  assert.equal(handoff.blocked, true, "the runtime retries a blocked handoff");
  assert.equal(started.filter(entry => entry.whileBusy).length, 0, "no INSERT behind the writer lock");
  await waitForSave(BUSY);
  await settle();
  assert.equal(started.length, 1, "the queued handoff lands once after the acknowledgment");
  assert.equal(store.requestDurableHandoff({ queue: true }).blocked, false);
  assert.ok(database.readPersisted(store.TABLE_NAME, "/receiptsByOperationID/queued-handoff").data);
});
