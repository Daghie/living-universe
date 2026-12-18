"use strict";

// A persistence worker that overstays its exit window is not a shutdown failure.
//
// The symptom was an intermittent SIGINT log:
//
//   GameStore shutdown finalization failed: persistence worker did not exit
//   after close acknowledgment
//
// followed by the world, scheduler and wallet roles all exiting code 1. Nothing
// was lost -- `shutdown flush complete` had already logged -- because the order
// of the shutdown is drain, then close, then wait for exit. By the time the
// exit wait can time out, every write has been journaled and acknowledged, and
// performShutdown goes on to terminate() the thread anyway.
//
// buildShutdownResult nonetheless pushed a `worker-exit-timeout` error, and
// gameStore's persistenceWorkerShutdownSucceeded() treats any error as fatal,
// so a reaped thread failed the whole finalization. That is the same shape the
// exit-code branch beside it already handles: a non-zero code is not reported
// when the termination was forced, because forcing it is what produced the
// code. These tests pin both halves -- the reaped worker is clean, the one that
// survives terminate() still reports.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { EventEmitter } = require("node:events");

const repoRoot = path.join(__dirname, "..", "..");
const persistenceWorker = require(path.join(
  repoRoot,
  "server/src/gameStore/persistenceWorker",
));
const { OWNER_RENEWAL_ACTIVE, OWNER_RENEWAL_STOP } = require(path.join(
  repoRoot,
  "server/src/gameStore/persistenceOwnerRenewal",
));

// Mirrors of the module's own shared-counter layout. The fake worker has to
// decrement the in-flight count the same way the real one does, or drain()
// blocks for its full timeout.
const PENDING_WRITE_INDEX = 0;

const DB_PATH = path.join(__dirname, "persistence-exit-timeout.sqlite");
const TABLE = "characters";
const UPSERTS = [["140000005", "{}"]];

// An in-memory stand-in for sqliteStore. Deliberately omits
// acquirePersistenceOwner/releasePersistenceOwner so the controller takes its
// ownership-free path and no lease has to be brokered for a unit test.
function makeJournal() {
  const rows = new Map();
  let nextOperationId = 1;
  return {
    init() {},
    recoverPersistenceOperations: () => [],
    enqueuePersistenceOperation(table, upserts, deletes) {
      const operation = {
        operationId: nextOperationId++,
        table,
        upserts,
        deletes,
        state: "pending",
      };
      rows.set(operation.operationId, operation);
      return operation;
    },
    getPersistenceOperation: (operationId) => rows.get(operationId) || null,
    acknowledgePersistenceOperation(operationId) {
      const operation = rows.get(operationId);
      rows.delete(operationId);
      return { ...operation, state: "applied" };
    },
    markApplied(operationId) {
      rows.get(operationId).state = "applied";
    },
  };
}

/**
 * A worker that applies its writes and acknowledges close like the real one,
 * then simply never emits "exit" -- which is exactly the state the intermittent
 * bug leaves the real worker in. `terminateResolves: false` makes terminate()
 * reject too, standing in for a thread that cannot be reaped at all.
 */
function makeStuckWorker(journal, { terminateResolves = true } = {}) {
  return function createWorker(_workerPath, workerOptions) {
    const counters = new Int32Array(workerOptions.workerData.sharedBuffer);
    const worker = new EventEmitter();
    worker.ref = () => {};
    worker.unref = () => {};
    worker.postMessage = (message) => {
      if (message.type === "write") {
        journal.markApplied(message.operationId);
        Atomics.sub(counters, PENDING_WRITE_INDEX, 1);
        Atomics.notify(counters, PENDING_WRITE_INDEX);
        setImmediate(() => {
          worker.emit("message", {
            type: "write-complete",
            operationId: message.operationId,
            table: message.table,
          });
        });
        return;
      }
      if (message.type === "close") {
        setImmediate(() => worker.emit("message", { type: "closed" }));
      }
    };
    worker.terminate = async () => {
      if (!terminateResolves) {
        throw new Error("thread is wedged in a native call");
      }
      worker.emit("exit", 1);
      return 1;
    };
    return worker;
  };
}

async function shutdownWithStuckWorker(options) {
  const journal = makeJournal();
  const controller = persistenceWorker._createControllerForTests({
    journal,
    createWorker: makeStuckWorker(journal, options),
    // Short enough that the exit wait times out inside the test rather than
    // after the module's production-sized default.
    exitTimeoutMs: 20,
    closeTimeoutMs: 200,
    drainTimeoutMs: 200,
  });
  controller.submitWrite(DB_PATH, TABLE, UPSERTS, []);
  // Let the write-complete message land before shutdown starts draining.
  await new Promise((resolve) => setImmediate(resolve));
  return controller.shutdown();
}

test("shutdown stops renewal before closing or terminating the worker", async () => {
  const journal = makeJournal();
  let control, nativeCall = true, closed = false, terminated = false;
  const createWorker = makeStuckWorker(journal);
  const controller = persistenceWorker._createControllerForTests({
    journal, exitTimeoutMs: 20, closeTimeoutMs: 200, drainTimeoutMs: 200,
    createWorker(workerPath, options) {
      control = new Int32Array(options.workerData.ownerRenewalBuffer);
      const worker = createWorker(workerPath, options);
      const post = worker.postMessage;
      worker.postMessage = message => {
        if (message.type === "close") {
          assert.equal(nativeCall, false);
          assert.equal(control[0], 2, "keeper stopped before close");
          closed = true;
        }
        return post(message);
      };
      const terminate = worker.terminate;
      worker.terminate = () => {
        assert.equal(nativeCall, false);
        assert.equal(control[0], 2);
        terminated = true;
        return terminate();
      };
      return worker;
    },
  });
  controller.submitWrite(DB_PATH, TABLE, UPSERTS, []);
  await new Promise(resolve => setImmediate(resolve));
  Atomics.store(control, 0, OWNER_RENEWAL_ACTIVE); // A lease call is still inside native SQLite.
  const stopping = controller.shutdown();
  assert.equal(control[0], OWNER_RENEWAL_ACTIVE | OWNER_RENEWAL_STOP,
    "stop request is visible without servicing messages");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(closed, false);
  assert.equal(terminated, false);
  nativeCall = false;
  Atomics.and(control, 0, ~1);
  const result = await stopping;
  assert.equal(result.error, null);
  assert.equal(terminated, true);
});

test("a worker reaped by terminate() after a slow exit is a clean shutdown", async () => {
  const result = await shutdownWithStuckWorker({ terminateResolves: true });

  assert.equal(result.worker.exitTimedOut, true, "the exit wait did time out");
  assert.equal(result.termination.completed, true, "terminate() reaped it");
  assert.deepEqual(result.errors, [], "and that is not a shutdown error");
  assert.equal(result.error, null);
  assert.deepEqual(result.writeErrors, []);
  assert.equal(result.terminated, true);
});

test("a worker that survives terminate() still reports the exit timeout", async () => {
  const result = await shutdownWithStuckWorker({ terminateResolves: false });

  assert.equal(result.worker.exitTimedOut, true);
  assert.equal(result.termination.completed, false);
  assert.ok(
    result.errors.some((entry) => entry.type === "worker-exit-timeout"),
    "a thread nothing could reap is still a shutdown failure: " +
      JSON.stringify(result.errors),
  );
});
