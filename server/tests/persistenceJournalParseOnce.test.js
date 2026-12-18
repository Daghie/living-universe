"use strict";

// A journaled batch is parsed where it is applied, not where it is only checked.
//
// Every lost Living Universe pilot used to write the LU state through an async
// flush followed by a sync one. Before the sync flush could journal its own
// batch it reconciled the async batch, and the main thread parsed that batch's
// whole JSON three times on the way: once when submitWrite matched the journal
// row, once when reconcileWrite checked the row still existed, and once to
// apply it. A worker-side completion parsed it twice more on the main thread
// (existence check, then acknowledgment). These tests pin the cheaper protocol
// and that every owner, epoch and table fence still refuses the same writes.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TABLE = "npcRuntimeState";
const PENDING_WRITE_INDEX = 0;

function scratchStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-journal-parse-"));
  const store = require("../src/gameStore/sqliteStore");
  const dbPath = path.join(root, "test.sqlite");
  store.init(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { store, dbPath };
}

function batch(label, rows = 64) {
  const upserts = [];
  for (let index = 0; index < rows; index += 1) {
    upserts.push([`/${label}/${index}`, JSON.stringify({ label, index, cargo: "x".repeat(256) })]);
  }
  return upserts;
}

// Counts main-thread parses of one journaled batch: the outer payload, and one
// distinctive row value (validation parses every row value again).
function countParses(t, upserts) {
  const payload = JSON.stringify(upserts);
  const probe = upserts[upserts.length - 1][1];
  const counts = { payload: 0, row: 0 };
  let paused = false;
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", function countedParse(text, reviver) {
    if (!paused && text === payload) counts.payload += 1;
    if (!paused && text === probe) counts.row += 1;
    return parse.call(JSON, text, reviver);
  });
  // The real worker parses in its own thread; a fake worker pauses the count.
  counts.offThread = action => {
    paused = true;
    try { return action(); } finally { paused = false; }
  };
  return counts;
}

// Holds every write, as a worker busy with an earlier batch would.
function holdingWorker(posted) {
  return function createWorker(_workerPath, workerOptions) {
    const counters = new Int32Array(workerOptions.workerData.sharedBuffer);
    const worker = new EventEmitter();
    worker.ref = () => {};
    worker.unref = () => {};
    worker.release = message => {
      Atomics.sub(counters, PENDING_WRITE_INDEX, 1);
      Atomics.notify(counters, PENDING_WRITE_INDEX);
      worker.emit("message", { type: "write-complete", operationId: message.operationId,
        table: message.table, reconciled: true });
    };
    worker.postMessage = message => {
      posted.push({ worker, message });
      if (message.type === "close") setImmediate(() => worker.emit("message", { type: "closed" }));
    };
    worker.terminate = async () => { worker.emit("exit", 0); return 0; };
    return worker;
  };
}

// Applies each write like the real worker, then reports completion.
function applyingWorker(store, counts, fenceFor) {
  return function createWorker(_workerPath, workerOptions) {
    const counters = new Int32Array(workerOptions.workerData.sharedBuffer);
    const worker = new EventEmitter();
    worker.ref = () => {};
    worker.unref = () => {};
    worker.postMessage = message => {
      if (message.type === "write") {
        counts.offThread(() => store.applyPersistenceOperation(message.operationId, message.table, fenceFor()));
        Atomics.sub(counters, PENDING_WRITE_INDEX, 1);
        Atomics.notify(counters, PENDING_WRITE_INDEX);
        setImmediate(() => worker.emit("message", { type: "write-complete",
          operationId: message.operationId, table: message.table }));
      }
      if (message.type === "close") setImmediate(() => worker.emit("message", { type: "closed" }));
    };
    worker.terminate = async () => { worker.emit("exit", 0); return 0; };
    return worker;
  };
}

function controllerFor(t, store, createWorker) {
  const persistenceWorker = require("../src/gameStore/persistenceWorker");
  const controller = persistenceWorker._createControllerForTests({
    journal: store, createWorker, exitTimeoutMs: 50, closeTimeoutMs: 500, drainTimeoutMs: 500,
  });
  t.after(() => controller.shutdown());
  return controller;
}

test("an async flush reconciled by the next sync flush parses its batch once on the main thread", t => {
  const { store, dbPath } = scratchStore(t);
  const posted = [];
  const controller = controllerFor(t, store, holdingWorker(posted));
  const fence = controller.acquireOwner(dbPath);
  const upserts = batch("reconcile");
  const counts = countParses(t, upserts);

  // gameStore.flushSqliteTable: journal, hand off to the worker.
  const receipt = store.enqueuePersistenceOperation(TABLE, upserts, [], fence);
  controller.submitWrite(dbPath, TABLE, upserts, [], { operationId: receipt.operationId, receipt });
  const atSubmit = counts.payload;
  // gameStore.reconcileInFlightFlush: the next sync flush of the same table.
  const reconciled = controller.reconcileWrite(dbPath, receipt.operationId);

  // submitWrite matches the journal row without parsing it; reconciliation
  // parses the batch once, to apply it.
  assert.deepEqual({ atSubmit, total: counts.payload }, { atSubmit: 0, total: 1 });
  assert.ok(counts.row <= 2, `enqueue validation plus the apply, got ${counts.row}`);
  assert.deepEqual(reconciled.upserts, upserts, "the reconciled operation still carries its exact batch");
  assert.equal(store.listPersistenceOperations(fence).length, 0);
  assert.equal(JSON.parse(store.loadRows(TABLE).find(row => row.key === "/reconcile/63").json).index, 63);
  // The busy worker later finds the row gone; the controller ignores it.
  const write = posted.find(entry => entry.message.type === "write");
  write.worker.release(write.message);
});

test("a worker-applied flush is acknowledged without parsing its batch on the main thread", async t => {
  const { store, dbPath } = scratchStore(t);
  let fence = null;
  const upserts = batch("acknowledge");
  const counts = countParses(t, upserts);
  const controller = controllerFor(t, store, applyingWorker(store, counts, () => fence));
  fence = controller.acquireOwner(dbPath);
  const acknowledged = [];
  controller.onAcknowledged(operation => acknowledged.push(operation));

  const receipt = store.enqueuePersistenceOperation(TABLE, upserts, [], fence);
  controller.submitWrite(dbPath, TABLE, upserts, [], { operationId: receipt.operationId, receipt });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(acknowledged.length, 1, "the worker completion was acknowledged");
  assert.deepEqual(acknowledged[0].upserts, upserts, "the baseline callback still receives the exact batch");
  assert.equal(acknowledged[0].state, "applied");
  assert.equal(counts.payload, 0, "submit and acknowledgment read status only");
  assert.equal(store.listPersistenceOperations(fence).length, 0);
});

test("stale owners, other roles and wrong tables are still refused", t => {
  const { store, dbPath } = scratchStore(t);
  const first = store.acquirePersistenceOwner("world", "world-a", { leaseMs: 60_000 });
  const upserts = batch("fence", 4);
  const receipt = store.enqueuePersistenceOperation(TABLE, upserts, [], first);

  // Status and batch matching keep the owner-role fence.
  const other = store.acquirePersistenceOwner("scheduler", "scheduler-a", { leaseMs: 60_000 });
  assert.throws(() => store.getPersistenceOperationStatus(receipt.operationId, other),
    { code: "PERSISTENCE_OPERATION_OWNER_MISMATCH" });
  assert.throws(() => store.matchPersistenceOperationBatch(receipt.operationId, upserts, [], receipt, other),
    { code: "PERSISTENCE_OPERATION_OWNER_MISMATCH" });
  assert.throws(() => store.acknowledgePersistenceOperation(receipt.operationId, TABLE, other),
    { code: "PERSISTENCE_OPERATION_OWNER_MISMATCH" });

  // A superseded epoch of the same role is stale everywhere.
  const second = store.acquirePersistenceOwner("world", "world-b", { leaseMs: 60_000, forceTakeover: true });
  assert.ok(second.epoch > first.epoch);
  for (const read of [
    () => store.getPersistenceOperationStatus(receipt.operationId, first),
    () => store.matchPersistenceOperationBatch(receipt.operationId, upserts, [], receipt, first),
    () => store.applyPersistenceOperation(receipt.operationId, TABLE, first, { upserts, deletes: [] }),
    () => store.acknowledgePersistenceOperation(receipt.operationId, TABLE, first),
    () => store.reconcilePersistenceOperation(receipt.operationId, TABLE, first),
  ]) {
    assert.throws(read, error => /^PERSISTENCE_OWNER_/.test(error.code), "stale epoch refused");
  }

  // The status of the current owner carries no batch, and the right table.
  const status = store.getPersistenceOperationStatus(receipt.operationId, second);
  assert.equal(status.table, TABLE);
  assert.equal(status.state, "pending");
  assert.equal(status.upserts, undefined);
  assert.equal(store.getPersistenceOperationStatus(receipt.operationId + 1000, second), null);

  // A batch that differs by one row, or a receipt whose rows were changed
  // afterwards, never matches the journaled text.
  const changed = upserts.map(([key, json], index) => [key, index === 2 ? JSON.stringify({ changed: true }) : json]);
  assert.equal(store.matchPersistenceOperationBatch(receipt.operationId, upserts, [], receipt, second).batchMatches, true);
  assert.equal(store.matchPersistenceOperationBatch(receipt.operationId, upserts, [], null, second).batchMatches, true);
  assert.equal(store.matchPersistenceOperationBatch(receipt.operationId, changed, [], null, second).batchMatches, false);
  assert.equal(store.matchPersistenceOperationBatch(receipt.operationId, upserts, ["/x"], receipt, second).batchMatches, false);
  receipt.upserts[2][1] = JSON.stringify({ changed: true });
  assert.equal(store.matchPersistenceOperationBatch(receipt.operationId, changed, [], receipt, second).batchMatches, false,
    "a mutated receipt cannot vouch for another batch");

  // The worker's exact-message check and the expected-table checks.
  assert.throws(() => store.applyPersistenceOperation(receipt.operationId, TABLE, second, { upserts: changed, deletes: [] }),
    /payload mismatch/);
  assert.throws(() => store.applyPersistenceOperation(receipt.operationId, "characters", second, { upserts, deletes: [] }),
    /table mismatch/);
  assert.throws(() => store.applyPersistenceOperation(receipt.operationId, "characters", second), /targets npcRuntimeState, not characters/);
  assert.equal(store.getPersistenceOperationStatus(receipt.operationId, second).state, "pending", "refusals roll back");
  assert.throws(() => store.reconcilePersistenceOperation(receipt.operationId, "characters", second), /not characters/);

  const applied = store.applyPersistenceOperation(receipt.operationId, TABLE, second, { upserts, deletes: [] });
  assert.equal(applied.state, "applied");
  assert.throws(() => store.acknowledgePersistenceOperation(receipt.operationId, "characters", second), /not characters/);
  const acknowledged = store.acknowledgePersistenceOperation(receipt.operationId, TABLE, second);
  assert.equal(acknowledged.operationId, receipt.operationId);
  assert.equal(acknowledged.state, "applied");
  assert.equal(store.listPersistenceOperations(second).length, 0);
  assert.throws(() => store.acknowledgePersistenceOperation(receipt.operationId, TABLE, second), /does not exist/);
});

test("submitWrite refuses a pre-journaled identity whose row holds another batch", t => {
  const { store, dbPath } = scratchStore(t);
  const posted = [];
  const controller = controllerFor(t, store, holdingWorker(posted));
  const fence = controller.acquireOwner(dbPath);
  const upserts = batch("submit", 4);
  const receipt = store.enqueuePersistenceOperation(TABLE, upserts, [], fence);
  const changed = upserts.slice(0, 3);

  assert.throws(() => controller.submitWrite(dbPath, TABLE, changed, [], { operationId: receipt.operationId, receipt }),
    { code: "PERSISTENCE_OPERATION_MISMATCH" });
  assert.throws(() => controller.submitWrite(dbPath, TABLE, changed, [], { operationId: receipt.operationId }),
    { code: "PERSISTENCE_OPERATION_MISMATCH" });
  assert.throws(() => controller.submitWrite(dbPath, "characters", upserts, [], { operationId: receipt.operationId, receipt }),
    { code: "PERSISTENCE_OPERATION_MISMATCH" });
  assert.throws(() => controller.submitWrite(dbPath, TABLE, upserts, [], { operationId: receipt.operationId + 1000 }),
    { code: "PERSISTENCE_OPERATION_NOT_FOUND" });
  assert.equal(posted.filter(entry => entry.message.type === "write").length, 0, "nothing reached the worker");
  assert.equal(store.getPersistenceOperationStatus(receipt.operationId, fence).state, "pending");
});
