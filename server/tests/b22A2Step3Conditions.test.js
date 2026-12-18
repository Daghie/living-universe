"use strict";

// b22 A2 step 3, Perf conditions C1-C3 (09 Nov) on the real store + real worker, direct lane.
//  C1  a SYNC fence behind a stalled lane gives up at 5 s: {success:false, busy:true, timedOut:true},
//      the batch stays in the FIFO and commits later, NO main-connection fallback.
//  C2  the lane is capped at 8 ops / 16 MB; the 9th op keeps its rows dirty.
//  C3  ledger labels persistence.waitDirect:<table> and persistence.leaseRenew; one WARN a minute per
//      table when a sync fence blocks the game thread > 500 ms.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Database = require("better-sqlite3");
const { foreignWriteLock } = require("./helpers/foreignLock");

const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");
const ledger = require("../src/utils/mainThreadBlockLedger");
const logger = require("../src/utils/logger");
const { handoffOrSync } = require("../src/gameStore/durableHandoff");

const DB_PATH = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const open = () => { const db = new Database(DB_PATH); db.pragma("busy_timeout = 5000"); return db; };
const count = (db, table, like) => { try { return db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(like).n; } catch (e) { return 0; } };
const settle = async (table) => { await store.waitForTableFlush(table); };

test("C1: a sync fence behind a stalled lane gives up at 5 s (busy + timedOut), the batch commits later, no main-connection write", async t => {
  const T = "shipKillCounters";
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  const lock = await foreignWriteLock(DB_PATH, 60000);
  const enqueue = t.mock.method(sqliteStore, "enqueuePersistenceOperation");
  const apply = t.mock.method(sqliteStore, "applyDirectBatch");
  assert.equal(store.write(T, "/c1", { n: 1 }).success, true);
  const started = Date.now();
  const result = store.flushTableSync(T);
  const elapsed = Date.now() - started;
  assert.equal(result.success, false);
  assert.equal(result.busy, true, "treated like a busy flush");
  assert.equal(result.timedOut, true);
  assert.equal(result.errorMsg, "FLUSH_ERROR");
  assert.ok(elapsed >= 4800 && elapsed <= 5300, `gave up after ${elapsed} ms, wanted ~5000`);
  assert.equal(enqueue.mock.callCount(), 0, "no main-connection journal write");
  assert.equal(apply.mock.callCount(), 0, "no main-connection apply (no fallback)");
  assert.equal(store._isTableDirtyForTests(T), true, "the table stays dirty");
  const check = open();
  assert.equal(count(check, T, "c1"), 0, "not on disk while the lock is held");
  lock.release(); await lock.done;
  await settle(T);
  assert.equal(count(check, T, "c1"), 1, "the queued batch committed once the lane moved");
  assert.equal(store.write(T, "/c1b", { n: 2 }).success, true);
  assert.equal(store.flushTableSync(T).success, true, "the next fence is durable");
  assert.equal(count(check, T, "c1b"), 1);
  check.close();
});

test("C1 caller level: a durable-handoff caller sees busy+timedOut and never a false 'durable'", async () => {
  const T = "shipDirt";
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  const lock = await foreignWriteLock(DB_PATH, 60000);
  store.write(T, "/caller", { n: 1 });
  const fenced = handoffOrSync(store, T);
  assert.equal(fenced.success, false);
  assert.equal(fenced.durable, undefined, "not durable");
  assert.equal(fenced.busy, true);
  assert.equal(fenced.timedOut, true, "the caller can tell 'retry later' from a real failure");
  lock.release(); await lock.done;
  await settle(T);
  const retry = handoffOrSync(store, T);
  assert.equal(retry.success, true);
  assert.equal(retry.durable, true, "the retry is durable");
});

test("C2: the lane is capped at 8 ops - the 9th op keeps its rows dirty and lands after the stall", async () => {
  // nine independent SQLite tables (one op in flight per table): none of them LU-owned
  const tables = ["bookmarkFolders", "bookmarkGroups", "calendarEvents", "calendarResponses", "killRights", "playerBounties", "savedFittings", "shipCosmetics", "structurePaintwork"];
  for (const table of tables) { store.ensureTable(table); store.write(table, "/seed", { seed: 1 }); assert.equal(store.flushTableSync(table).success, true); }
  const lock = await foreignWriteLock(DB_PATH, 60000);
  const skipsBefore = store.getPersistenceCounters().backpressureSkips;
  for (let i = 0; i < 8; i++) {
    assert.equal(persistenceWorker.directSaturated(), false, `${i} ops in flight: not saturated`);
    store.write(tables[i], "/r", { i });
    assert.equal(store._flushTableAsyncForTests(tables[i]).success, true);
  }
  assert.equal(persistenceWorker.directSaturated(), true, "8 ops = saturated");
  const submitted = store.getPersistenceCounters().direct.submitted;
  store.write(tables[8], "/r", { i: 8 });
  store._flushTableAsyncForTests(tables[8]);
  assert.equal(store.getPersistenceCounters().direct.submitted, submitted, "the 9th op was not posted");
  assert.equal(store.getPersistenceCounters().backpressureSkips, skipsBefore + 1);
  assert.equal(store._isTableDirtyForTests(tables[8]), true, "its rows stay dirty");
  lock.release(); await lock.done;
  for (const table of tables) { await settle(table); }
  assert.equal(store.flushTableSync(tables[8]).success, true);
  const check = open();
  for (const table of tables) assert.equal(count(check, table, "r"), 1, `${table} landed`);
  check.close();
});

test("C2 bytes: 16 MB saturates the lane even with two ops, and a sync waiter behind it is bounded by the 5 s deadline", async t => {
  const fs = require("node:fs"), os = require("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-cap-"));
  const dbPath = path.join(root, "cap.sqlite");
  sqliteStore.init(dbPath);
  const controller = persistenceWorker._createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000 });
  t.after(async () => { await controller.shutdown(); sqliteStore.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  controller.submitDirect(dbPath, "warm", [["w", "{}"]], []);
  await new Promise(r => setTimeout(r, 300));
  const lock = await foreignWriteLock(dbPath, 60000);
  const big = (p) => Array.from({ length: 9 }, (_, i) => [`${p}${i}`, JSON.stringify({ pad: "x".repeat(1024 * 1024) })]);   // ~9 MB
  controller.submitDirect(dbPath, "bigA", big("a"), []);
  assert.equal(controller.directSaturated(), false, "9 MB: below 16 MB");
  const last = controller.submitDirect(dbPath, "bigB", big("b"), []);
  assert.equal(controller.directSaturated(), true, "two 9 MB ops = 18 MB >= 16 MB: saturated");
  const started = Date.now();
  const waited = controller.waitDirect(last.seq);
  const elapsed = Date.now() - started;
  assert.equal(waited.durable, false);
  // The worker's own busy_timeout is also 5 s and its wait started earlier than ours: it may fail the
  // batch a hair before our deadline (error, not timedOut). Both are "gave up in about 5 s".
  assert.ok(waited.timedOut === true || /failed|blocked/.test(String(waited.error)), JSON.stringify(waited));
  assert.ok(elapsed <= 6500, `a sync waiter behind a full lane gave up in ${elapsed} ms`);
  lock.release(); await lock.done;
  // The worker's own busy timeout (5 s) may expire before the release under load: then its batches
  // fail (and the store would re-dirty them). Either way the lane must not stay wedged.
  controller.waitDirect(last.seq, 20000);
  assert.equal(controller.directBacklog().ops, 0, "the full lane drains once the lock is gone");
  // an empty backlog also fits "every batch failed": prove the lane still WORKS with one new op
  await new Promise(r => setTimeout(r, 100));                // let a failed lane's direct-reset land
  const after = controller.submitDirect(dbPath, "afterRelease", [["k", "{}"]], []);
  assert.equal(controller.waitDirect(after.seq, 20000).durable, true, "a new op after the release is durable");
});

test("C3: the sync wait is labelled waitDirect:<table> and the main-thread lease renewal persistence.leaseRenew", () => {
  const T = "shipDirt";
  store.write(T, "/label", { n: 1 });
  assert.equal(store.flushTableSync(T).success, true);
  store._renewPersistenceOwnerForTests();
  const phases = ledger.summarizeWindow().phases.map(row => row.label);
  assert.ok(phases.includes(`waitDirect:${T}`), phases.join(","));
  const labels = ledger.summarize().byLabel.map(row => row.label);
  assert.ok(labels.includes("persistence.leaseRenew"), labels.join(","));
});

test("C3: a sync fence that blocks the game thread > 500 ms logs ONE WARN a minute naming the table", async t => {
  const T = "shipCosmetics";                       // its own table: the WARN is rate-limited per table
  store.ensureTable(T); store.write(T, "/seed", { seed: 1 });
  assert.equal(store.flushTableSync(T).success, true);
  const warn = t.mock.method(logger, "warn");
  const slow = async () => {
    store.write(T, "/slow", { n: Math.random() });
    const lock = await foreignWriteLock(DB_PATH, 900);       // the child lets go on its own timer
    assert.equal(store.flushTableSync(T).success, true);
    await lock.done;
  };
  await slow();
  const lines = () => warn.mock.calls.map(c => String(c.arguments[0])).filter(line => line.includes(`sync fence on ${T}`));
  assert.equal(lines().length, 1, "one WARN, naming the table");
  assert.match(lines()[0], /blocked the game thread \d+ ms/);
  await slow();
  assert.equal(lines().length, 1, "no second WARN inside the minute");
  store.write("shipDirt", "/fast", { n: 1 });
  assert.equal(store.flushTableSync("shipDirt").success, true);
  assert.equal(warn.mock.calls.map(c => String(c.arguments[0])).filter(l => l.includes("sync fence on shipDirt")).length, 0, "a fast fence is silent");
});
