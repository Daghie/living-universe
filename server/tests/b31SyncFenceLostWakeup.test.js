"use strict";

// #430 (b31): lost wakeup in persistenceWorker waitDirect.
//
// The sync waiter read the committed seq, then later read the event counter and slept on that
// value. When the worker committed (stored the seq and bumped the event) between those two
// reads, the waiter slept on the NEW value and missed the wakeup until another batch finished or
// the deadline passed - then found the batch durable. Owner b29 log, 22 Nov 23:29:52: a 5001 ms
// fence that ended durable, with no worker transaction of 250 ms or more in that time.
//
// Deterministic: the fake worker commits exactly inside that window (on the waiter's second
// Date.now() call, the one between the two reads), so the race is a fixed state, not timing.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { performance } = require("node:perf_hooks");
const persistenceWorker = require("../src/gameStore/persistenceWorker");

// Mirrors of the module's shared layouts (persistenceWorker.js / .worker.js).
const PENDING_WRITE_INDEX = 0;
const COMPLETED = 0, EVENT = 2;
const DB_PATH = path.join(__dirname, "b31-sync-fence-lost-wakeup.sqlite");

function scriptedWorker() {
  const handle = { queue: [], worker: null, ds: null, counters: null };
  handle.create = (_path, options) => {
    handle.ds = new BigInt64Array(options.workerData.directBuffer);
    handle.counters = new Int32Array(options.workerData.sharedBuffer);
    const worker = new EventEmitter();
    worker.ref = () => {};
    worker.unref = () => {};
    worker.postMessage = message => {
      if (message.type === "close") { setImmediate(() => worker.emit("message", { type: "closed" })); return; }
      handle.queue.push(message);
    };
    worker.terminate = async () => { worker.emit("exit", 0); return 0; };
    handle.worker = worker;
    return worker;
  };
  // Commit the next direct batch as persistenceWorker.worker.js does: seq, then event + notify.
  handle.step = () => {
    const message = handle.queue.shift();
    if (!message || message.type !== "write-direct") return message || null;
    Atomics.store(handle.ds, COMPLETED, BigInt(message.seq));
    Atomics.add(handle.ds, EVENT, 1n);
    Atomics.notify(handle.ds, EVENT);
    Atomics.sub(handle.counters, PENDING_WRITE_INDEX, 1);
    Atomics.notify(handle.counters, PENDING_WRITE_INDEX);
    setImmediate(() => handle.worker.emit("message", { type: "direct-complete", seq: message.seq, table: message.table, applyMs: 1 }));
    return message;
  };
  return handle;
}

test("a batch committed between the waiter's two reads wakes the waiter at once (#430 lost wakeup)", t => {
  const fake = scriptedWorker();
  const controller = persistenceWorker._createControllerForTests({
    journal: { init() {}, recoverPersistenceOperations: () => [] },
    createWorker: fake.create, exitTimeoutMs: 20, closeTimeoutMs: 200, drainTimeoutMs: 200 });
  t.after(() => controller.shutdown());
  const batch = controller.submitDirect(DB_PATH, "npcRuntimeState", [["row", "{}"]], []);
  const realNow = Date.now;
  let calls = 0, committedInWindow = false;
  t.mock.method(Date, "now", () => {
    calls++;
    // Call 1 sets the deadline (before the committed-seq read); call 2 sits between the reads.
    if (calls === 2) committedInWindow = fake.step() !== null;
    return realNow();
  });
  const started = performance.now();
  const waited = controller.waitDirect(batch.seq, 1000, "test");
  const elapsedMs = performance.now() - started;
  t.mock.restoreAll();
  assert.equal(committedInWindow, true, "the fake worker committed inside the window");
  assert.equal(waited.durable, true, JSON.stringify(waited));
  assert.ok(elapsedMs < 200, `the waiter must wake on the commit, not sleep to the deadline: ${Math.round(elapsedMs)} ms`);
});

// #430 fix 3: the slow-wait WARN read the save queue when the wait ENDED, after the batches it had
// waited for were gone, so the owner's 5 s lines said 'queue 0 batches'. It now also names the batch
// it waited for and what was ahead of it in the worker FIFO, read when the wait STARTED.
test("a slow sync fence WARN names the batch it waited for and the batches ahead at the start (#430)", t => {
  const fake = scriptedWorker();
  const controller = persistenceWorker._createControllerForTests({
    journal: { init() {}, recoverPersistenceOperations: () => [] },
    createWorker: fake.create, exitTimeoutMs: 20, closeTimeoutMs: 200, drainTimeoutMs: 200 });
  t.after(() => controller.shutdown());
  const lines = [];
  t.mock.method(require("../src/utils/logger"), "warn", line => lines.push(String(line)));
  const big = [["k", "x".repeat(2 * 1048576)]];
  controller.submitDirect(DB_PATH, "livingCorporationStock", big, []);         // ahead of ours, never committed here
  const ours = controller.submitDirect(DB_PATH, "achievements", [["a", "{}"], ["b", "{}"]], ["c"]);
  const waited = controller.waitDirect(ours.seq, 600, "test");              // the held worker: gives up after 600 ms
  assert.equal(waited.timedOut, true);
  const line = lines.find(text => text.includes("sync fence on achievements"));
  assert.ok(line, JSON.stringify(lines));
  assert.match(line, /waited for achievements 3 rows\/0\.0 MB, 1 batch\(es\) ahead \(2\.0 MB, oldest \d+ ms\)/);
});
