"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");
const lu = require("../src/space/npc/ambientTraffic/livingUniverseState");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const { startBusyFlush } = require("./helpers/busyFlush");

const TABLE = "miningRuntimeState";
const request = { transactionID: "cycle:1", eventID: "flight:1", systemID: 30000001, beltID: 40000001,
  allocations: [{ entityID: 91, requestedQuantity: 11 }] };
const execution = { isSystemSceneLoaded: () => false, nowMs: 100 };
function fixture() {
  let rows = { entities: { 91: { entityID: 91, beltID: 40000001, remainingQuantity: 100, revision: 0 } } };
  let journal = structuredClone(rows), blocked = true, sync = 0, reads = 0, writes = 0;
  const repository = {
    read(table, path) { reads++; assert.equal(path, "/systems/30000001"); return { success: true, data: rows }; },
    write(table, path, value) { writes++; rows = structuredClone(value); return { success: true }; },
    flushTableAsync() { if (blocked) return { success: true, blocked: true, pendingDirty: true };
      journal = structuredClone(rows); return { success: true, handedOff: true, pendingDirty: false }; },
    flushTableSync() { sync++; journal = structuredClone(rows); return { success: true }; },
  };
  // Unrelated world rows must never be enumerated or cloned by a blocked fence.
  repository.world = new Proxy(Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [i, {}])), {
    ownKeys() { throw Error("UNRELATED_WORLD_SCAN"); },
  });
  return { repository, service: createVirtualMiningTransactionService({ repository, tableName: TABLE }),
    ack() { blocked = false; }, cold() { rows = structuredClone(journal); },
    counts: () => ({ sync, reads, writes }), journal: () => journal, rows: () => rows };
}

test("blocked mining fence stays pending with zero synchronous reconciles and credits only after handoff", () => {
  const f = fixture(); let credit = 0;
  for (let i = 0; i < 30; i++) {
    const result = f.service.applyPersistedMiningBatch(request, execution);
    if (result.success) credit += result.data.totalAcceptedQuantity;
    assert.equal(result.success, false, "unsaved ore cannot be published");
    assert.equal(result.pending, true);
    assert.equal(credit, 0);
  }
  assert.equal(f.counts().sync, 0, "a blocked fence must do no synchronous disk work");
  assert.equal(f.counts().writes, 1, "retries keep the frozen receipt instead of restaging the system");
  assert.equal(f.journal().entities[91].remainingQuantity, 100);
  f.ack();
  const result = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(result.success, true); credit += result.data.totalAcceptedQuantity;
  assert.equal(credit, 11); assert.equal(f.journal().entities[91].remainingQuantity, 89);
  assert.equal(result.data.results[0].revisionAfter, 1);
  assert.equal(f.service.applyPersistedMiningBatch(request, execution).idempotent, true);
  assert.equal(f.rows().entities[91].remainingQuantity, 89);
});

test("crash before a pending mining handoff and replay after journaling preserve exact results", () => {
  const f = fixture();
  const before = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(before.success, false);
  f.cold(); // A crash drops staged rows; no credit was reported.
  f.ack();
  const after = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(after.success, true); assert.deepEqual(after.data, before.data);
  f.cold();
  const replay = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(replay.idempotent, true); assert.deepEqual(replay.data, after.data);
  assert.equal(f.rows().entities[91].remainingQuantity, 89);
});

test("NPC checkpoint blocked by its in-flight batch returns pending without sync fallback", t => {
  let sync = 0;
  t.mock.method(store, "flushTableAsync", () => ({ success: true, blocked: true, pendingDirty: true }));
  t.mock.method(store, "flushTableSync", () => { sync++; return { success: true }; });
  const result = lu.flushDurably({ queue: true });
  assert.equal(result.success, false); assert.equal(result.pending, true); assert.equal(sync, 0);
});

test("queued fence journals the next batch after ack and retains insert/delete ordering", async t => {
  store.ensureTable(TABLE); assert.equal(store.write(TABLE, "/", {}).success, true);
  startBusyFlush(store, TABLE);
  assert.equal(store.write(TABLE, "/ephemeral", { value: 1 }).success, true);
  const queued = store.flushTableAsync(TABLE, { queue: true });
  assert.equal(queued.blocked, true);
  const original = store.flushTableSync; let sync = 0;
  t.mock.method(store, "flushTableSync", (...args) => { sync++; return original(...args); });
  const deadline = Date.now() + 5000;
  while (store.readPersisted(TABLE, "/ephemeral").data?.value !== 1 && Date.now() < deadline) await delay(10);
  assert.equal(store.readPersisted(TABLE, "/ephemeral").data?.value, 1);
  assert.equal(sync, 0);
  assert.equal(store.remove(TABLE, "/ephemeral").success, true);
  const deletion = store.flushTableAsync(TABLE, { queue: true });
  assert.equal(deletion.success, true);
  while (store.readPersisted(TABLE, "/ephemeral").success && Date.now() < deadline) await delay(10);
  assert.equal(store.readPersisted(TABLE, "/ephemeral").success, false, "the tombstone must survive the earlier insert ack");
});


test("receipt pruning cannot evict another miner's still-pending transaction", () => {
  const f = fixture();
  const first = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(first.pending, true);
  const rows = f.rows();
  for (let i = 0; i < 1023; i++) rows.virtualMiningTransactions["old-" + i] = { completedAtMs: 10000 + i };
  const second = f.service.applyPersistedMiningBatch({ ...request, transactionID: "cycle:2" }, { ...execution, nowMs: 200 });
  assert.equal(second.pending, true);
  assert.ok(f.rows().virtualMiningTransactions[request.transactionID], "the oldest unacknowledged receipt still owns its debit");
  assert.equal(Object.keys(f.rows().virtualMiningTransactions).length, 1024);
  f.ack();
  const replay = f.service.applyPersistedMiningBatch(request, execution);
  assert.equal(replay.idempotent, true); assert.deepEqual(replay.data, first.data);
  assert.equal(f.rows().entities[91].remainingQuantity, 78, "only the two original eleven-unit debits exist");
});


test("a queued NPC intent does not move a mining worker's lock wait to another table", async () => {
  store.ensureTable("npcRuntimeState"); store.ensureTable(TABLE);
  startBusyFlush(store, TABLE);
  store.write("npcRuntimeState", "/crossTableCheckpoint", { losses: 1 });
  const before = { ...store._flushStatsForTests };
  const pending = lu.flushDurably({ queue: true });
  assert.equal(pending.success, false); assert.equal(pending.pending, true);
  assert.equal(store._flushStatsForTests.partial, before.partial, "a blocked journal request does no diff work");
  assert.equal(store._flushStatsForTests.full, before.full);
  await pending.completion;
  assert.equal(store.readPersisted("npcRuntimeState", "/crossTableCheckpoint").data.losses, 1);
});

test("a synchronous fence acknowledges an already queued save of the same table", async () => {
  const table = "npcRuntimeState";
  store.ensureTable(table);
  startBusyFlush(store, table);
  assert.equal(store.write(table, "/syncAcknowledgment", { losses: 1 }).success, true);
  const pending = lu.flushDurably({ queue: true });
  assert.equal(pending.pending, true);
  let acknowledged = false;
  pending.completion.then(() => { acknowledged = true; });
  assert.equal(store.flushTableSync(table).success, true);
  assert.deepEqual(store.readPersisted(table, "/syncAcknowledgment").data, { losses: 1 });
  await Promise.resolve();
  assert.equal(acknowledged, true, "a completed sync fence must release its queued checkpoint waiter");
});

for (const method of ["flushTablesSync", "flushAllSync"]) {
  test(method + " acknowledges a queued checkpoint after saving its dirty rows", async () => {
    const table = "npcRuntimeState";
    store.ensureTable(table);
    startBusyFlush(store, table);
    assert.equal(store.write(table, "/" + method, { losses: 2 }).success, true);
    const pending = lu.flushDurably({ queue: true });
    assert.equal(pending.pending, true);
    let acknowledged = false;
    pending.completion.then(() => { acknowledged = true; });
    assert.equal(store[method]([table]).success, true);
    assert.deepEqual(store.readPersisted(table, "/" + method).data, { losses: 2 });
    await Promise.resolve();
    assert.equal(acknowledged, true);
  });
}

test("a refused or failed synchronous fence leaves the queued checkpoint unacknowledged", async () => {
  const table = "npcRuntimeState";
  store.ensureTable(table);
  startBusyFlush(store, table);
  assert.equal(store.write(table, "/refusedAcknowledgment", { losses: 3 }).success, true);
  const pending = lu.flushDurably({ queue: true });
  assert.equal(pending.pending, true);
  let acknowledged = false;
  pending.completion.then(() => { acknowledged = true; });
  store.suspendTableFlush(table, "TEST_CUSTODY_QUARANTINE");
  try {
    assert.equal(store.flushTableSync(table).errorMsg, "FLUSH_SUSPENDED");
    await Promise.resolve();
    assert.equal(acknowledged, false, "quarantined data cannot be acknowledged");
  } finally {
    store.resumeTableFlush(table);
  }
  const key = "test-refuse-custody";
  store.registerTableFlushPrerequisite(table, key, () => ({ success: false, errorMsg: "TEST_REFUSED" }));
  try {
    assert.equal(store.flushTableSync(table).success, false);
    await Promise.resolve();
    assert.equal(acknowledged, false, "reconciling the earlier worker batch cannot acknowledge unsaved rows");
  } finally {
    store.unregisterTableFlushPrerequisite(table, key);
  }
  assert.equal(store.flushTableSync(table).success, true);
  assert.deepEqual(store.readPersisted(table, "/refusedAcknowledgment").data, { losses: 3 });
  await Promise.resolve();
  assert.equal(acknowledged, true, "the successful retry releases the original checkpoint");
});
