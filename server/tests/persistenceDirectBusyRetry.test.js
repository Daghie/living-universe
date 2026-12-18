"use strict";

// Port 261126.2 (R26 BLOCKING, market ON): 'database is locked' on the direct lane is TRANSIENT (another role's long
// transaction held the one writer lock past busy_timeout). The worker retries the SAME batch (same seq, lane order kept)
// with a short back-off; only when the budget runs out does the batch fail loudly as before. A non-busy error never retries.
// The worker file runs in a vm over a fake sqliteStore (as persistenceKeeperStall.test.js).
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const source = fs.readFileSync(require.resolve("../src/gameStore/persistenceWorker.worker"), "utf8");
const renewal = require("../src/gameStore/persistenceOwnerRenewal");

function worker(failures, { delays = [1], budget = 10000, error = () => Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" }) } = {}) {
  const messages = [], counters = new Int32Array(new SharedArrayBuffer(16));
  const control = new Int32Array(new SharedArrayBuffer(4));
  const directBuffer = new SharedArrayBuffer(64);
  const directState = new BigInt64Array(directBuffer);
  let handle, applied = [], attempts = 0, left = failures; const timeouts = [];
  const sqlite = {
    init() {}, close() {}, onRejectedRows() {}, setBusyTimeoutMs(ms) { timeouts.push(ms); return ms; },
    applyDirectBatch(table, upserts) {
      attempts += 1;
      if (left > 0) { left -= 1; throw error(); }
      applied.push(table);
    },
  };
  vm.runInNewContext(source, {
    require(name) {
      if (name === "worker_threads") return { parentPort: { postMessage: x => messages.push(x), on: (_n, fn) => { handle = fn; }, close() {} },
        workerData: { sharedBuffer: counters.buffer, ownerRenewalBuffer: control.buffer, directBuffer, directBusyRetryDelaysMs: delays, directBusyRetryBudgetMs: budget,
          ownerFence: { ownerRole: "world", epoch: 1, instanceId: "i", leaseExpiresAt: Date.now() + 60000 } } };
      if (name === "./sqliteStore") return sqlite;
      if (name === "../utils/workerMemoryProbe") return { attachReporter() {} };
      if (name === "./persistenceOwnerRenewal") return renewal;
      throw Error(`unexpected dependency ${name}`);
    },
    Int32Array, BigInt64Array, Atomics, SharedArrayBuffer, performance, Date,
    setInterval: () => ({ unref() {} }), clearInterval() {},
  }, { filename: "persistenceWorker.worker.js" });
  const send = (seq, table = "t") => handle({ type: "write-direct", seq, table, upserts: [["k", "{}"]], deletes: [] });
  return { send, messages, directState, timeouts, attempts: () => attempts, applied: () => applied };
}

test("a busy batch is retried and lands: same seq, no direct-error, the lane does not block", () => {
  const w = worker(2);
  w.send(1);
  const last = w.messages.at(-1);
  assert.equal(last.type, "direct-complete");
  assert.equal(last.seq, 1);
  assert.equal(last.busyRetries, 2);
  assert.equal(w.attempts(), 3);
  assert.equal(typeof last.busyWaitMs, "number", "the wait is reported with the count");
  assert.equal(w.directState[0], 1n, "committed seq advanced");
  assert.equal(w.directState[1], 0n, "no failed seq");
  w.send(2, "u");
  assert.equal(w.messages.at(-1).type, "direct-complete", "the next batch is not blocked");
});

test("busy beyond the TOTAL budget fails loudly exactly as before (lane held, busy flag set); every attempt stays inside the budget", () => {
  const w = worker(1e9, { delays: [5], budget: 60 });
  const started = Date.now();
  w.send(1);
  const spent = Date.now() - started;
  const last = w.messages.at(-1);
  assert.equal(last.type, "direct-error");
  assert.match(last.error, /database is locked/);
  assert.ok(w.attempts() >= 3, "retried several times first: " + w.attempts());
  assert.ok(spent >= 55 && spent < 1500, "gave up when the 60 ms budget was spent, not before and not long after: " + spent);
  assert.equal(w.directState[1], 1n, "lane blocked at seq 1");
  assert.equal(w.directState[3], 1n, "busy flag set for the main thread");
  w.send(2);
  assert.match(w.messages.at(-1).error, /blocked behind failed batch 1/);
});

test("each attempt's lock wait is capped at what is LEFT of the budget, and the 5 s default is restored", () => {
  const w = worker(2, { delays: [1], budget: 3000 });
  w.send(1);
  assert.equal(w.messages.at(-1).type, "direct-complete");
  assert.ok(w.timeouts.length >= 4, "set per attempt + restore: " + w.timeouts.join(","));
  assert.ok(Math.max(...w.timeouts.slice(0, -1)) <= 3000, "no attempt may wait longer than the total budget: " + w.timeouts.join(","));
  assert.ok(w.timeouts.slice(0, -1).every((ms, i, all) => i === 0 || ms <= all[i - 1]), "the cap only shrinks: " + w.timeouts.join(","));
  assert.equal(w.timeouts.at(-1), 5000, "the connection's default busy_timeout is back after the batch");
  assert.equal(w.messages.at(-1).busyWaitMs >= 0, true);
});

test("a non-busy error is never retried", () => {
  const w = worker(1, { error: () => Object.assign(Error("CHECK constraint failed"), { code: "SQLITE_CONSTRAINT_CHECK" }) });
  w.send(1);
  assert.equal(w.messages.at(-1).type, "direct-error");
  assert.equal(w.attempts(), 1);
  assert.equal(w.directState[3], 0n);
});

// THU#1 (17 Dec, owner session: npc/dungeon txns held the writer lock 20-53 s, scheduledJobs/walletAuthorityState direct writes
// failed 'database is locked' after the old 10 s budget). Simulated clock: Atomics.wait advances it, so 30 s of lock cost no real time.
function clocked(lockedForMs, { budget } = {}) {
  let now = 1000000;
  const FakeDate = { now: () => now };
  const messages = [], counters = new Int32Array(new SharedArrayBuffer(16)), control = new Int32Array(new SharedArrayBuffer(4));
  const directBuffer = new SharedArrayBuffer(64), directState = new BigInt64Array(directBuffer);
  let handle; const lockedUntil = now + lockedForMs;
  const sqlite = { init() {}, close() {}, onRejectedRows() {}, setBusyTimeoutMs(ms) { return ms; },
    applyDirectBatch() { if (now < lockedUntil) { now += 5000; throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" }); } } };
  const wd = { sharedBuffer: counters.buffer, ownerRenewalBuffer: control.buffer, directBuffer,
    ownerFence: { ownerRole: "world", epoch: 1, instanceId: "i", leaseExpiresAt: now + 600000 } };
  if (budget !== undefined) wd.directBusyRetryBudgetMs = budget;
  vm.runInNewContext(source, {
    require(name) {
      if (name === "worker_threads") return { parentPort: { postMessage: x => messages.push(x), on: (_n, fn) => { handle = fn; }, close() {} }, workerData: wd };
      if (name === "./sqliteStore") return sqlite;
      if (name === "../utils/workerMemoryProbe") return { attachReporter() {} };
      if (name === "./persistenceOwnerRenewal") return renewal;
      throw Error(`unexpected dependency ${name}`);
    },
    Int32Array, BigInt64Array, Atomics: Object.assign(Object.create(Atomics), { wait: (_a, _i, _v, ms) => { now += ms; return "timed-out"; } }),
    SharedArrayBuffer, performance, Date: FakeDate, setInterval: () => ({ unref() {} }), clearInterval() {},
  }, { filename: "persistenceWorker.worker.js" });
  return { send: seq => handle({ type: "write-direct", seq, table: "scheduledJobs", upserts: [["k", "{}"]], deletes: [] }), messages, directState };
}

test("THU#1: a lock held 30 s (> the old 10 s budget) is waited out with the default budget: the batch lands, no direct-error", () => {
  const w = clocked(30000);
  w.send(1);
  assert.equal(w.messages.at(-1).type, "direct-complete", JSON.stringify(w.messages.at(-1)));
  assert.ok(w.messages.at(-1).busyRetries > 0);
  assert.equal(w.directState[1], 0n, "no failed seq");
});

test("THU#1: a lock held past the new 60 s default budget still fails cleanly (lane held, busy flag), strict save check not loosened", () => {
  const w = clocked(90000);
  w.send(1);
  assert.equal(w.messages.at(-1).type, "direct-error");
  assert.match(w.messages.at(-1).error, /database is locked/);
  assert.equal(w.directState[1], 1n);
  assert.equal(w.directState[3], 1n);
});
