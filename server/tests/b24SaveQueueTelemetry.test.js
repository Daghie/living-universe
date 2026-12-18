"use strict";

// b24: the save-queue readout. Each runtime-performance window says how many
// batches waited for the persistence worker, how old the oldest was, and how long
// the worker's commits took; a slow sync fence's WARN carries the same queue, and
// names the helper process when the fence is not on the game thread (the b23 soak
// logged the scheduler helper's 1.9 s fence as "blocked the game thread").
// Measurement only: no save result changes. Controller-level, real worker thread.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const logger = require("../src/utils/logger");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-savequeue-"));
  const dbPath = path.join(root, "queue.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000 });
  const readers = [];
  t.after(async () => {
    for (const reader of readers) { try { reader.close(); } catch (error) { /* closed */ } }
    await controller.shutdown();
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const reader = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, reader };
}
const rows = (prefix, count, size = 40) =>
  Array.from({ length: count }, (_, i) => [`${prefix}${i}`, JSON.stringify({ i, pad: "x".repeat(size) })]);

function holdWriteLock(db, ms) {
  db.exec("BEGIN IMMEDIATE");
  return delay(ms).then(() => db.exec("ROLLBACK"));
}

test("the window reports queue depth, oldest age, ack and commit time, then resets", async t => {
  const f = scratch(t);
  const warm = f.controller.submitDirect(f.dbPath, "queueA", rows("w", 1), []);
  assert.equal(f.controller.waitDirect(warm.seq, 8000).durable, true);
  await delay(100);
  f.controller.takeSaveQueueWindow();                       // start a clean window

  const release = holdWriteLock(f.reader(), 400);
  const ops = [
    f.controller.submitDirect(f.dbPath, "queueA", rows("a", 50), []),
    f.controller.submitDirect(f.dbPath, "queueB", rows("b", 50), []),
    f.controller.submitDirect(f.dbPath, "queueC", rows("c", 50), []),
  ];
  await delay(150);
  const during = f.controller.saveQueueNow();
  assert.equal(during.depth, 3, "three batches wait behind the held lock");
  assert.ok(during.bytes > 3 * 50 * 40, `queued bytes counted (${during.bytes})`);
  assert.ok(during.oldestAgeMs >= 100, `oldest batch age shown (${during.oldestAgeMs} ms)`);

  await release;
  for (const op of ops) assert.equal(f.controller.waitDirect(op.seq, 8000).durable, true);
  await delay(200);                                          // the worker's complete messages carry commit ms
  const window = f.controller.takeSaveQueueWindow();
  assert.equal(window.depth, 0, "nothing waits after the acks");
  assert.equal(window.oldestAgeMs, 0);
  assert.equal(window.peakDepth, 3, "the window kept its peak");
  assert.ok(window.peakBytes >= during.bytes);
  assert.equal(window.acks, 3);
  assert.ok(window.ackMsMax >= 200, `submit-to-ack includes the queue wait (${window.ackMsMax} ms)`);
  assert.equal(window.commits, 3, "one commit time per batch, also for seqs a sync waiter settled");
  assert.ok(window.commitMsMax >= 0 && window.commitMsMax < window.ackMsMax + 1);

  const next = f.controller.takeSaveQueueWindow();
  assert.deepEqual(
    [next.acks, next.commits, next.peakDepth, next.ackMsMax, next.commitMsMax],
    [0, 0, 0, 0, 0],
    "taking the window resets it",
  );
});

test("a slow fence WARN carries the queue and names a helper process instead of the game thread", async t => {
  const f = scratch(t);
  const warm = f.controller.submitDirect(f.dbPath, "fenceWarm", rows("w", 1), []);
  assert.equal(f.controller.waitDirect(warm.seq, 8000).durable, true);
  const warn = t.mock.method(logger, "warn");
  const previousRole = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  t.after(() => {
    if (previousRole === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
    else process.env.EVEJS_GAMESTORE_OWNER_ROLE = previousRole;
  });
  const lines = table => warn.mock.calls.map(c => String(c.arguments[0])).filter(l => l.includes(`sync fence on ${table}`));

  async function slowFence(table, caller) {
    const release = holdWriteLock(f.reader(), 800);
    const op = f.controller.submitDirect(f.dbPath, table, rows("s", 5), []);
    // The wait blocks this thread, so the lock's release timer cannot run during it: the wait
    // reaches its 600 ms deadline (over the 500 ms WARN bar) and the batch commits after release.
    const waited = await new Promise(resolve => setImmediate(() => resolve(f.controller.waitDirect(op.seq, 600, caller))));
    await release;
    return waited;
  }

  delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  const game = await slowFence("fenceGame", "economy.checkpoint-438");
  assert.equal(game.timedOut, true, "the wait gave up at its deadline (lock still held)");
  assert.equal(lines("fenceGame").length, 1);
  assert.match(lines("fenceGame")[0], /blocked the game thread \d+ ms/);
  assert.match(lines("fenceGame")[0], /caller=economy\.checkpoint-438/);
  assert.match(lines("fenceGame")[0], /queue 1 batches\/\d+\.\d MB, oldest \d+ ms/);

  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";
  await slowFence("fenceHelper", "scheduler.commit");
  assert.equal(lines("fenceHelper").length, 1);
  assert.match(lines("fenceHelper")[0], /blocked the scheduler helper process \(not the game thread\) \d+ ms/);
  assert.match(lines("fenceHelper")[0], /caller=scheduler\.commit/);
});
