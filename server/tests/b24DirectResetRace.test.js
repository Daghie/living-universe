"use strict";

// b24: direct-lane reset race (found by the flaky-test builder, 15 Nov 2026).
//
// After batch A fails, failDirect() posts "direct-reset" and returns. The worker
// clears DIRECT_FAILED_SLOT only when it processes that message. A sync fence that
// submits batch B and calls waitDirect(B) before then read the stale slot (A <= B)
// and failed B on the main thread ("blocked behind failed batch A"), re-dirtying its
// rows, while the worker then committed B. At shutdown that reads as a table not
// committed.
//
// Deterministic: the fake worker below processes its messages only when the test
// says so, so "reset still queued" is a fixed state, not a timing window.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const persistenceWorker = require("../src/gameStore/persistenceWorker");

// Mirrors of the module's shared layouts (persistenceWorker.js / .worker.js).
const PENDING_WRITE_INDEX = 0;
const COMPLETED = 0, FAILED = 1, EVENT = 2;
const DB_PATH = path.join(__dirname, "b24-direct-reset-race.sqlite");

function makeJournal() {
  return { init() {}, recoverPersistenceOperations: () => [] };
}

// A worker with the real direct-lane rules (first failure blocks every later seq until
// "direct-reset"), whose queue runs only when step() is called.
function scriptedWorker() {
  const handle = { queue: [], worker: null, ds: null, counters: null, failedSeq: 0, failNext: new Set() };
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
  const event = () => { Atomics.add(handle.ds, EVENT, 1n); Atomics.notify(handle.ds, EVENT); };
  const done = () => { Atomics.sub(handle.counters, PENDING_WRITE_INDEX, 1); Atomics.notify(handle.counters, PENDING_WRITE_INDEX); };
  // Process the next queued message, as persistenceWorker.worker.js does.
  handle.step = () => {
    const message = handle.queue.shift();
    if (!message) return null;
    if (message.type === "direct-reset") {
      handle.failedSeq = 0;
      Atomics.store(handle.ds, FAILED, 0n);
      return message;
    }
    if (message.type !== "write-direct") return message;
    if (handle.failedSeq === 0 && !handle.failNext.has(message.seq)) {
      Atomics.store(handle.ds, COMPLETED, BigInt(message.seq));
      event();
      setImmediate(() => handle.worker.emit("message", { type: "direct-complete", seq: message.seq, table: message.table, applyMs: 1 }));
    } else {
      if (handle.failedSeq === 0) handle.failedSeq = message.seq;
      Atomics.store(handle.ds, FAILED, BigInt(handle.failedSeq));
      event();
      setImmediate(() => handle.worker.emit("message", { type: "direct-error", seq: message.seq, table: message.table,
        error: `direct write ${message.seq} failed (failed batch ${handle.failedSeq})` }));
    }
    done();
    return message;
  };
  return handle;
}

function setup(t) {
  const fake = scriptedWorker();
  const controller = persistenceWorker._createControllerForTests({
    journal: makeJournal(), createWorker: fake.create, exitTimeoutMs: 20, closeTimeoutMs: 200, drainTimeoutMs: 200 });
  const acks = [], fails = [];
  controller.onDirectAcknowledged(op => acks.push(op.operationId));
  controller.onDirectFailed(op => fails.push(op.operationId));
  t.after(() => controller.shutdown());
  return { fake, controller, acks, fails };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const rows = name => [[name, "{}"]];

async function failFirstBatch(f) {
  const a = f.controller.submitDirect(DB_PATH, "tableA", rows("a"), []);
  f.fake.failNext.add(a.seq);
  f.fake.step();                                   // A fails in the worker
  await turn();                                    // main: failDirect(A) posts direct-reset
  assert.deepEqual(f.fails, [a.seq]);
  assert.deepEqual(f.fake.queue.map(m => m.type), ["direct-reset"], "the reset is queued, not yet processed");
  return a;
}

test("RACE: B submitted while A's reset is still queued is not failed on the main thread", async t => {
  const f = setup(t);
  const a = await failFirstBatch(f);
  const b = f.controller.submitDirect(DB_PATH, "tableB", rows("b"), []);
  // The worker has not run the reset yet: the failed slot still says A, and A <= B.
  assert.equal(Number(Atomics.load(f.fake.ds, FAILED)), a.seq);
  const early = f.controller.waitDirect(b.seq, 50, "test");
  assert.notEqual(early.durable === false && /blocked behind failed batch/.test(early.error || ""), true,
    `B must not be failed by A's stale slot: ${JSON.stringify(early)}`);
  assert.equal(early.timedOut, true, "B waits (bounded) for its own outcome");
  assert.deepEqual(f.fails, [a.seq], "B was not failed or re-dirtied");
  f.fake.step();                                   // the reset
  f.fake.step();                                   // B commits
  assert.equal(f.controller.waitDirect(b.seq, 50, "test").durable, true, "B is durable");
  await turn();
  assert.ok(f.acks.includes(b.seq), "B acknowledged once the worker committed it");
});

test("a REAL failure of B after the reset is still reported", async t => {
  const f = setup(t);
  await failFirstBatch(f);
  f.fake.step();                                   // the reset lands first this time
  const b = f.controller.submitDirect(DB_PATH, "tableB", rows("b"), []);
  f.fake.failNext.add(b.seq);
  f.fake.step();                                   // B itself fails
  const waited = f.controller.waitDirect(b.seq, 50, "test");
  assert.equal(waited.durable, false);
  assert.notEqual(waited.timedOut, true, "failed at once, not timed out");
  assert.ok(f.fails.includes(b.seq));
});

test("a REAL failure of B while the reset is still queued is reported once the worker gets to it", async t => {
  const f = setup(t);
  await failFirstBatch(f);
  const b = f.controller.submitDirect(DB_PATH, "tableB", rows("b"), []);
  f.fake.failNext.add(b.seq);
  f.fake.step();                                   // reset
  f.fake.step();                                   // B fails on its own
  const waited = f.controller.waitDirect(b.seq, 50, "test");
  assert.equal(waited.durable, false, JSON.stringify(waited));
  assert.notEqual(waited.timedOut, true);
  assert.ok(f.fails.includes(b.seq));
});

test("B posted BEFORE A's failure was handled still fails behind A (no reset was sent)", async t => {
  const f = setup(t);
  const a = f.controller.submitDirect(DB_PATH, "tableA", rows("a"), []);
  const b = f.controller.submitDirect(DB_PATH, "tableB", rows("b"), []);
  f.fake.failNext.add(a.seq);
  f.fake.step();                                   // A fails
  f.fake.step();                                   // B fails behind A in the worker
  const waited = f.controller.waitDirect(b.seq, 50, "test");
  assert.equal(waited.durable, false);
  assert.match(waited.error, /blocked behind failed batch/);
  assert.ok(f.fails.includes(b.seq));
});
