"use strict";

// b22 A2 step 3, store level (real gameStore, real worker, direct lane on):
// sync callers = submit + wait on their own seq (spec 3, non-LU tables), no main
// connection write on a sync fence, exact-row re-dirty after a failed batch, the
// flush diff is the touched rows only.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { spawn } = require("node:child_process");

const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");

const DB_PATH = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const A = "shipDirt", B = "shipKillCounters";            // non-LU tables
const open = () => { const db = new Database(DB_PATH); db.pragma("busy_timeout = 5000"); return db; };
// Another PROCESS holds the write lock (like the WAL checkpointer): a timer on this
// thread could not release it while a sync fence is blocked in Atomics.wait.
async function lockFromAnotherProcess(ms) {
  const script = `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});const db=new D(${JSON.stringify(DB_PATH)});` +
    `db.pragma("busy_timeout=5000");db.exec("BEGIN IMMEDIATE");console.log("locked");const end=()=>{try{db.exec("ROLLBACK")}catch(e){}process.exit(0)};` +
    `setTimeout(end,${ms});process.stdin.on("data",end);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
  // release(): let go now (a test that must not race a timer under suite load)
  return { done: new Promise(resolve => child.once("exit", resolve)), release: () => child.stdin.write("x") };
}
const count = (db, table, like) => { try { return db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(like).n; } catch (error) { return 0; } };

test("spec 3 (non-LU tables): an async X then a sync Y - Y returns durable only after its seq is acked, X committed first", async t => {
  store.ensureTable(A); store.ensureTable(B);
  assert.equal(store.flushTableSync(A).success, true);
  assert.equal(store.flushTableSync(B).success, true);
  const order = [];
  const submit = persistenceWorker.submitDirect;
  t.mock.method(persistenceWorker, "submitDirect", (dbPath, table, ...rest) => { order.push(table); return submit(dbPath, table, ...rest); });
  let released = false;
  const lock = await lockFromAnotherProcess(700);     // the worker has to wait for this
  lock.done.then(() => { released = true; });
  assert.equal(store.write(A, "/ordered/x", { n: 1 }).success, true);
  const asyncResult = store.flushTableAsync(A);
  assert.equal(asyncResult.success, true);
  assert.equal(store.write(B, "/ordered/y", { n: 2 }).success, true);
  const t0 = performance.now();
  const sync = store.flushTableSync(B);
  const waitedMs = performance.now() - t0;
  assert.equal(sync.success, true);
  await lock.done;
  assert.ok(waitedMs >= 300, "the sync caller returned only after the worker got through the lock");
  assert.ok(waitedMs >= 400, `sync waited for its seq (${waitedMs.toFixed(0)} ms)`);
  assert.deepEqual(order.slice(-2), [A, B], "X was submitted, then Y");
  const check = open();
  assert.equal(count(check, B, "ordered%"), 1, "Y is durable on return");
  assert.equal(count(check, A, "ordered%"), 1, "X (earlier on the FIFO) is committed too");
  check.close();
});

test("a sync fence writes nothing on the main connection (no outbox row, no main reconcile)", t => {
  store.ensureTable(A);
  const enqueue = t.mock.method(sqliteStore, "enqueuePersistenceOperation");
  const reconcile = t.mock.method(sqliteStore, "reconcilePersistenceOperation");
  assert.equal(store.write(A, "/mainconn/z", { n: 1 }).success, true);
  assert.equal(store.flushTableSync(A).success, true);
  assert.equal(enqueue.mock.callCount(), 0);
  assert.equal(reconcile.mock.callCount(), 0);
  const check = open();
  assert.equal(count(check, A, "mainconn%"), 1);
  check.close();
});

test("the flush diff is the touched rows only: partial, no full-table diff", () => {
  store.ensureTable(A);
  for (let i = 0; i < 300; i++) store.write(A, `/bulk/r${i}`, { i });
  assert.equal(store.flushTableSync(A).success, true);
  const before = { ...store._flushStatsForTests };
  assert.equal(store.write(A, "/bulk/r7", { i: 7, touched: true }).success, true);
  assert.equal(store.flushTableSync(A).success, true);
  const after = store._flushStatsForTests;
  assert.equal(after.full, before.full, "no full diff");
  assert.equal(after.partial, before.partial + 1, "one partial diff");
});

test("a failed worker batch is re-dirtied by exact row and lands on the next flush (partial, no full diff)", async t => {
  store.ensureTable(B);
  assert.equal(store.write(B, "/retrySeed", { n: 0 }).success, true);
  assert.equal(store.flushTableSync(B).success, true);
  const saboteur = open();
  saboteur.exec(`CREATE TRIGGER b22_fail BEFORE INSERT ON "${B}" BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  const before = { ...store._flushStatsForTests };
  assert.equal(store.write(B, "/retryNew", { n: 1 }).success, true);
  assert.equal(store.flushTableAsync(B).success, true);
  for (let i = 0; i < 200 && persistenceWorker.getDirectStats().failed === 0; i++) await delay(10);
  assert.ok(persistenceWorker.getDirectStats().failed >= 1, "the worker reported the failed batch");
  await delay(50);
  saboteur.exec("DROP TRIGGER b22_fail");
  assert.equal(store.flushTableSync(B).success, true, "the same row lands on the next flush");
  const check = open();
  assert.equal(count(check, B, "retry%"), 2);
  assert.equal(store._flushStatsForTests.full, before.full, "recovered by exact rows, not a full diff");
  saboteur.close(); check.close();
});

test("fullDiffs.<table>: a partial flush does not raise it, a forced full rewrite raises it by exactly 1", () => {
  const T = "shipKillCounters";
  store.ensureTable(T);
  for (let i = 0; i < 20; i++) store.write(T, `/fd${i}`, { i });
  assert.equal(store.flushTableSync(T).success, true);
  const base = store.getPersistenceCounters().fullDiffs[T] || 0;
  store.write(T, "/fd3", { i: 3, touched: 1 });
  assert.equal(store.flushTableSync(T).success, true);
  assert.equal(store.getPersistenceCounters().fullDiffs[T] || 0, base, "partial flush: unchanged");
  store.write(T, "/", { ...store.read(T, "/").data, fd4: { i: 4, root: true } });   // a root write cannot be localized
  assert.equal(store.flushTableSync(T).success, true);
  assert.equal(store.getPersistenceCounters().fullDiffs[T], base + 1, "forced full rewrite: +1");
});

// The step-3 finding the knownSpaceIceDestruction crash test exposed: on the legacy lane a
// handoff the journal took WAS durable (the journal row is replayed after a crash). On the
// direct lane a handoff is only posted: durable means the worker acknowledged it. Every
// "handoff is durable" inference in the code base reads blocked/pendingDirty, so the
// store must report an unacknowledged direct batch as pending, and the journal epoch
// (the resumable fences' "my rows are durable") must move on the ACK, not on the submit.
test("direct lane: a posted-but-unacknowledged handoff is pending, not durable; the epoch moves on the ack", async () => {
  const T = "shipKillCounters";
  const { handoffFence } = require("../src/gameStore/durableHandoff");
  const repo = require("../src/gameStore/tableRepository").createTableRepository("in-space", { strict: false });
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  const lock = await lockFromAnotherProcess(30000);       // released explicitly below, never by a timer under load
  const epochBefore = store.getTableJournalEpoch(T);
  assert.equal(store.write(T, "/ackFirst", { n: 1 }).success, true);
  const handed = store.flushTableAsync(T, { queue: true });
  assert.equal(handed.success, true);
  assert.equal(handed.pendingDirty, true, "posted to the worker is not durable yet");
  assert.equal(store.getTableJournalEpoch(T), epochBefore, "the epoch has not moved: nothing is acknowledged");
  const check = open();
  assert.equal(count(check, T, "ackFirst"), 0, "and the row is indeed not on disk");
  assert.equal(store.write(T, "/ackSecond", { n: 2 }).success, true);
  const fence = handoffFence(store, T);
  assert.equal(fence.durable, false, "a fence over an unacknowledged batch is pending");
  lock.release();
  await lock.done;
  await store.waitForTableFlush(T);
  assert.ok(store.getTableJournalEpoch(T) > epochBefore, "the epoch moved on the acknowledgment");
  assert.equal(count(check, T, "ackFirst"), 1);
  check.close();
});

// b22.x A2 (ITEM-b22x-A2-false-durable-fence): a SECOND fence on a table whose only batch is posted but not
// acknowledged, with no new write in between (the table is not dirty). This is capsuleerRecovery's
// settleAwaiting -> storage.fence() retry, and any second fencer of the same rows. It must stay pending until
// the ack, never durable: a kill before the ack loses the batch. The sync fence on such a table must wait for
// the ack (inside the 5 s sync deadline) and never report success early. No DB file is opened.
test("direct lane: a re-fence of a clean table with an unacknowledged batch is pending until the ack, then durable", async () => {
  const T = "shipKillCounters";
  const { handoffFence } = require("../src/gameStore/durableHandoff");
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  // Control (unchanged behaviour): nothing in flight, nothing dirty -> durable.
  assert.equal(store.isTableFlushInFlight(T), false);
  const control = handoffFence(store, T);
  assert.equal(control.durable, true, "control: a clean table with no in-flight batch is durable");
  assert.equal(store.flushTableAsync(T, { queue: true }).pendingDirty, false, "control: the store reports it clean");
  const lock = await lockFromAnotherProcess(30000);       // released explicitly below, never by a timer under load
  let released = false;
  const release = async () => { if (!released) { released = true; lock.release(); await lock.done; } };
  try {
  const epochBefore = store.getTableJournalEpoch(T);
  assert.equal(store.write(T, "/refence", { n: 1 }).success, true);
  const first = handoffFence(store, T);
  assert.equal(first.durable, false, "the first fence posts the batch: pending");
  assert.equal(store.isTableFlushInFlight(T), true, "the batch is in flight");
  for (let i = 0; i < 3; i++) {
    const again = handoffFence(store, T);                  // no write in between: the table is clean
    assert.equal(again.success, true, "a re-fence is not a failure");
    assert.equal(again.durable, false, `re-fence ${i + 1} before the ack is not durable`);
    assert.equal(again.pending, true, `re-fence ${i + 1} before the ack is pending (retry later)`);
    const raw = store.flushTableAsync(T, { queue: true });
    assert.equal(raw.success, true);
    assert.equal(raw.pendingDirty, true, "the store reports the unacknowledged batch as pending");
  }
  assert.equal(store.getTableJournalEpoch(T), epochBefore, "nothing acknowledged yet");
  await release();
  await store.waitForTableFlush(T);
  assert.equal(store.isTableFlushInFlight(T), false, "acknowledged");
  assert.ok(store.getTableJournalEpoch(T) > epochBefore, "the epoch moved on the acknowledgment");
  const after = handoffFence(store, T);
  assert.equal(after.durable, true, "after the ack the same fence is durable");
  } finally { await release(); await store.waitForTableFlush(T); }
});

test("direct lane: a sync fence on a clean table with an unacknowledged batch waits for the ack (bounded), never succeeds early", async () => {
  const T = "shipKillCounters";
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  // Held 1.2 s by another process: the sync fence must wait for the worker's commit, inside the 5 s deadline.
  const lock = await lockFromAnotherProcess(1200);
  const epochBefore = store.getTableJournalEpoch(T);
  assert.equal(store.write(T, "/refenceSync", { n: 1 }).success, true);
  assert.equal(store.flushTableAsync(T, { queue: true }).pendingDirty, true, "posted, pending");
  const t0 = performance.now();
  const sync = store.flushTableSync(T);
  const waitedMs = performance.now() - t0;
  if (sync.success === true) {
    assert.equal(store.isTableFlushInFlight(T), false, "a successful sync fence left no batch in flight");
    assert.ok(store.getTableJournalEpoch(T) > epochBefore, "a successful sync fence moved the epoch (acked)");
  } else {
    assert.equal(sync.busy, true, "a sync fence that could not wait it out says busy");
    assert.equal(sync.timedOut, true, "and timed out at the deadline");
  }
  assert.ok(waitedMs <= 5500, `bounded by the 5 s sync deadline (${waitedMs.toFixed(0)} ms)`);
  await lock.done;
  await store.waitForTableFlush(T);
});

// Main-thread cost of one save of a 5k-row batch (diff + clone + post), the number the
// accept bar quotes: p99 <= 50 ms, max <= 200 ms. The figures go to the test output.
test("main-thread per-call time for a 5,000-actor batch: p50/p99/max", async () => {
  const T = "shipDirt";
  store.ensureTable(T);
  for (let i = 0; i < 5000; i++) store.write(T, `/actor${i}`, { actorID: i, pad: "x".repeat(300), v: 0 });
  assert.equal(store.flushTableSync(T).success, true);
  const samples = [];
  for (let round = 1; round <= 20; round++) {
    for (let i = 0; i < 5000; i++) store.write(T, `/actor${i}`, { actorID: i, pad: "x".repeat(300), v: round });
    const t0 = performance.now();
    const result = store.flushTableAsync(T);
    samples.push(performance.now() - t0);
    assert.equal(result.success, true);
    await new Promise(resolve => setTimeout(resolve, 60));     // let the worker acknowledge before the next batch
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length * 0.5)], p99 = samples[samples.length - 1], max = samples[samples.length - 1];
  console.log(`PERF-5K lane=${process.env.EVEJS_PERSISTENCE_DIRECT} n=${samples.length} p50=${p50.toFixed(1)}ms p99=${p99.toFixed(1)}ms max=${max.toFixed(1)}ms`);
  assert.ok(max <= 200, `max ${max.toFixed(1)} ms`);
});

test("write after close: a late flush is refused with the thrown caller stack, nothing is applied", async () => {
  const stats = persistenceWorker.getDirectStats();
  assert.equal(stats.closed, false);
  await persistenceWorker.shutdown();
  assert.equal(persistenceWorker.getDirectStats().closed, true);
  assert.throws(() => persistenceWorker.submitDirect(DB_PATH, "shipDirt", [["late", "{}"]], []),
    error => error.code === "PERSISTENCE_WRITE_AFTER_CLOSE" && /after close/.test(error.message));
});
