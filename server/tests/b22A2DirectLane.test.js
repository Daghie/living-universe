"use strict";

// b22 A2 step 3: the persistence worker commits journal + apply in one transaction,
// in submission order, for every table. Controller-level tests on a scratch SQLite
// file with the real worker thread (spec tests 1, 2, 4, 5, 9, 10 + write-after-close).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-lane-"));
  const dbPath = path.join(root, "lane.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000 });
  const acks = [], fails = [];
  controller.onDirectAcknowledged(op => acks.push(op.operationId));
  controller.onDirectFailed(op => fails.push(op.operationId));
  const readers = [];
  t.after(async () => {
    for (const reader of readers) { try { reader.close(); } catch (error) { /* closed */ } }
    await controller.shutdown();
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const reader = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  const rowCount = (db, table) => { try { return db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n; } catch (error) { return 0; } };
  return { controller, dbPath, acks, fails, reader, rowCount };
}
const rows = (prefix, count, size = 40) =>
  Array.from({ length: count }, (_, i) => [`${prefix}${i}`, JSON.stringify({ i, pad: "x".repeat(size) })]);

// Main-thread CPU time (ms), not wall time: the persistence worker is another thread, and a loaded
// host descheduling this thread for 50+ ms is not a cost the submit path pays (#343). Blocking on the
// worker is caught separately, by events (the lock is still held when submit returns).
const mainCpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };

// Holds the database write lock like the WAL checkpointer: the worker waits, the main thread does not.
function holdWriteLock(db, ms) {
  db.exec("BEGIN IMMEDIATE");
  return delay(ms).then(() => db.exec("ROLLBACK"));
}

test("1+5: a stalled worker costs the main thread nothing; durable only after the ack", async t => {
  const f = scratch(t);
  f.controller.submitDirect(f.dbPath, "warmA", rows("w", 1), []);       // creates the worker + table
  await delay(300);
  const holder = f.reader();
  let lockReleased = false;
  const release = holdWriteLock(holder, 1500).then(() => { lockReleased = true; });
  const batch = rows("actor", 5000, 400);                                // a 5k-actor batch
  const t0 = mainCpuMs();
  const w0 = performance.now();
  const op = f.controller.submitDirect(f.dbPath, "bigLU", batch, []);
  const submitMs = mainCpuMs() - t0;
  // A submit that waited on the stalled worker is held for the whole 1500 ms lock; half of it is a
  // 15x margin over the old 50 ms wall bar that still cannot pass a blocked submit.
  assert.ok(performance.now() - w0 < 750, "submit did not wait on the stalled worker");
  assert.equal(lockReleased, false, "submit returned while the worker was still stalled (it did not wait for the lock)");
  assert.ok(submitMs < 50, `submit took ${submitMs.toFixed(1)} ms of main-thread CPU with the worker stalled`);
  assert.equal(f.rowCount(f.reader(), "bigLU"), 0, "not durable before the ack");
  await release;
  const waited = f.controller.waitDirect(op.seq, 8000);
  assert.equal(waited.durable, true);
  assert.equal(f.rowCount(f.reader(), "bigLU"), 5000);
  assert.ok(f.acks.includes(op.seq));
});

test("2: FIFO prefix - a failed batch blocks every later batch, across tables", async t => {
  const f = scratch(t);
  const a = f.controller.submitDirect(f.dbPath, "fifoA", rows("a", 3), []);
  const bad = f.controller.submitDirect(f.dbPath, "bad table name!", rows("b", 3), []);   // fails in the worker
  const c = f.controller.submitDirect(f.dbPath, "fifoC", rows("c", 3), []);
  assert.equal(f.controller.waitDirect(a.seq, 8000).durable, true);
  assert.equal(f.controller.waitDirect(c.seq, 8000).durable, false, "C never commits behind a failed B");
  const db = f.reader();
  assert.equal(f.rowCount(db, "fifoA"), 3, "A is applied");
  assert.equal(f.rowCount(db, "fifoC"), 0, "C is absent: never a later batch without the earlier one");
  assert.ok(f.fails.includes(bad.seq) || f.fails.includes(c.seq));
  // the lane recovers after the failed batches were re-dirtied (direct-reset)
  await delay(100);
  const again = f.controller.submitDirect(f.dbPath, "fifoC", rows("c", 3), []);
  assert.equal(f.controller.waitDirect(again.seq, 8000).durable, true);
  assert.equal(f.rowCount(f.reader(), "fifoC"), 3);
});

test("4: a stale owner epoch is rejected inside the worker transaction; nothing applied", async t => {
  const f = scratch(t);
  f.controller.configureOwner({ role: "world", instanceId: "lane-test-a", leaseMs: 600000 });
  f.controller.acquireOwner(f.dbPath);
  const ok = f.controller.submitDirect(f.dbPath, "ownerT", rows("o", 2), []);
  assert.equal(f.controller.waitDirect(ok.seq, 8000).durable, true);
  const other = f.reader();
  other.prepare("UPDATE _persistence_owners SET epoch = epoch + 1, instance_id = 'someone-else' WHERE owner_role = 'world'").run();
  const stale = f.controller.submitDirect(f.dbPath, "ownerT", rows("late", 4), []);
  assert.equal(f.controller.waitDirect(stale.seq, 8000).durable, false, "stale epoch refused");
  assert.equal(f.rowCount(other, "ownerT"), 2, "the stale batch applied nothing");
});

test("9: backpressure - a stalled worker saturates the lane at 8 ops; it frees after the release", async t => {
  const f = scratch(t);
  f.controller.submitDirect(f.dbPath, "bpWarm", rows("w", 1), []);
  await delay(300);
  const release = holdWriteLock(f.reader(), 1200);
  let last;
  for (let i = 0; i < 8; i++) last = f.controller.submitDirect(f.dbPath, "bp", rows(`r${i}-`, 5), []);
  assert.equal(f.controller.directSaturated(), true, "8 ops in flight = saturated");
  assert.equal(f.controller.directBacklog().ops >= 8, true);
  await release;
  assert.equal(f.controller.waitDirect(last.seq, 8000).durable, true);
  assert.equal(f.controller.directSaturated(), false);
  assert.equal(f.controller.directBacklog().ops, 0);
});

test("10: a 3 MB batch commits atomically (a reader sees none or all) at bounded main-thread cost", async t => {
  const f = scratch(t);
  f.controller.submitDirect(f.dbPath, "atomWarm", rows("w", 1), []);
  await delay(300);
  const big = rows("big", 6000, 480);                                    // ~3 MB
  const reader = f.reader();
  const t0 = mainCpuMs();
  const w0 = performance.now();
  const op = f.controller.submitDirect(f.dbPath, "atom", big, []);
  const submitMs = mainCpuMs() - t0;
  // CPU time cannot see a blocking wait (Atomics.wait, sync I/O); wall <= 500 ms and "not acked yet" can.
  assert.ok(performance.now() - w0 <= 500, "submit did not block on the worker");
  assert.equal(f.acks.includes(op.seq), false, "the worker had not acked when submit returned");
  assert.ok(submitMs < 50, `3 MB submit took ${submitMs.toFixed(1)} ms`);
  const seen = new Set();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    seen.add(f.rowCount(reader, "atom"));
    if (f.controller.getDirectStats().acknowledged >= 2 || seen.has(6000)) break;
    await delay(1);
  }
  f.controller.waitDirect(op.seq, 8000);
  seen.add(f.rowCount(reader, "atom"));
  for (const n of seen) assert.ok(n === 0 || n === 6000, `reader saw a partial batch of ${n} rows`);
  assert.equal(f.rowCount(reader, "atom"), 6000);
});

test("write after close throws and logs the caller stack", async t => {
  const f = scratch(t);
  const op = f.controller.submitDirect(f.dbPath, "closeT", rows("c", 2), []);
  assert.equal(f.controller.waitDirect(op.seq, 8000).durable, true);
  await f.controller.shutdown();
  assert.throws(() => f.controller.submitDirect(f.dbPath, "closeT", rows("late", 1), []),
    error => error.code === "PERSISTENCE_WRITE_AFTER_CLOSE");
});
