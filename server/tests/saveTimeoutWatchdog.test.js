"use strict";

// Save-timeout fix: a sync fence that gave up after 5 s leaves its batch queued in the worker. The stuck-save watchdog
// (persistenceWorker noteFenceGaveUp) logs ERR if that batch is still not durable after the stuck window, logs one LOG
// line if it commits before, and stays silent for a batch that failed (its own ERR path owns that). Controller-level,
// real worker thread, real SQLite write lock held by a second connection; synthetic rows only.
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

function scratch(t, fenceStuckMs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-savetimeout-"));
  const dbPath = path.join(root, "t.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000, fenceStuckMs });
  const readers = [], errors = [], logs = [];
  t.mock.method(logger, "error", message => { errors.push(String(message)); });
  t.mock.method(logger, "writeServerLog", (level, message) => { logs.push(`${level} ${message}`); });
  t.after(async () => {
    for (const reader of readers) { try { reader.close(); } catch (error) { /* closed */ } }
    await controller.shutdown();
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const warm = controller.submitDirect(dbPath, "warmT", [["w", "{}"]], []);
  assert.equal(controller.waitDirect(warm.seq, 8000).durable, true, "worker started and owner acquired before any lock is held");
  const reader = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, reader, errors, logs };
}
const rows = (prefix, count) => Array.from({ length: count }, (_, i) => [`${prefix}${i}`, JSON.stringify({ i })]);
function holdWriteLock(db, ms) {
  db.exec("BEGIN IMMEDIATE");
  return delay(ms).then(() => db.exec("ROLLBACK"));
}
const stuckErrors = f => f.errors.filter(line => line.includes("still not durable"));
const committedLogs = f => f.logs.filter(line => line.startsWith("LOG ") && line.includes("committed") && line.includes("after its fence gave up"));

test("R2: a fenced batch never durable past the stuck window -> exactly one ERR naming table and operation", async t => {
  const f = scratch(t, 300);
  const release = holdWriteLock(f.reader(), 1500);
  const op = f.controller.submitDirect(f.dbPath, "stuckT", rows("s", 3), []);
  const waited = f.controller.waitDirect(op.seq, 60, "unit.caller");
  assert.equal(waited.timedOut, true);
  assert.equal(f.controller.noteFenceGaveUp(op.seq, "unit.caller"), true);
  assert.equal(f.controller.noteFenceGaveUp(op.seq, "unit.caller"), false, "armed once per batch");
  await delay(150);
  assert.deepEqual(stuckErrors(f), [], "no ERR before the stuck window");
  await delay(400);
  const errs = stuckErrors(f);
  assert.equal(errs.length, 1, errs.join("\n"));
  assert.ok(errs[0].includes("stuckT") && errs[0].includes(`operation ${op.seq}`) && errs[0].includes("caller=unit.caller"), errs[0]);
  await release;
  assert.equal(f.controller.waitDirect(op.seq, 8000).durable, true, "the batch still commits afterwards");
});

test("R3: a slow commit that lands inside the window -> no ERR, one LOG 'committed ... after its fence gave up'", async t => {
  const f = scratch(t, 1200);
  const release = holdWriteLock(f.reader(), 250);
  const op = f.controller.submitDirect(f.dbPath, "slowT", rows("s", 3), []);
  assert.equal(f.controller.waitDirect(op.seq, 60).timedOut, true);
  f.controller.noteFenceGaveUp(op.seq);
  await release;
  assert.equal(f.controller.waitDirect(op.seq, 8000).durable, true);
  await delay(1500); // past the stuck window: the cleared watchdog must stay silent
  assert.deepEqual(stuckErrors(f), [], "the watchdog clears after the commit");
  assert.equal(committedLogs(f).length, 1, f.logs.join("\n"));
  assert.ok(committedLogs(f)[0].includes("slowT"));
});

test("R5: a batch that FAILED after its fence gave up -> no watchdog ERR, no 'committed' LOG (the failure path owns the ERR)", async t => {
  const f = scratch(t, 300);
  const failures = [];
  f.controller.onDirectFailed(info => failures.push(info));
  const release = holdWriteLock(f.reader(), 200);
  // A good batch is queued first (blocked by the lock), so the bad one waits behind it in the FIFO and the fence times out.
  f.controller.submitDirect(f.dbPath, "aheadT", rows("a", 1), []);
  const op = f.controller.submitDirect(f.dbPath, "bad table name!", rows("b", 2), []);
  assert.equal(f.controller.waitDirect(op.seq, 60).timedOut, true);
  f.controller.noteFenceGaveUp(op.seq);
  await release;
  assert.equal(f.controller.waitDirect(op.seq, 8000).durable, false, "the failed write is still reported as failed");
  await delay(700);
  assert.deepEqual(stuckErrors(f), []);
  assert.deepEqual(committedLogs(f), []);
  assert.equal(f.controller.getDirectStats().failed >= 1, true);
});

test("R6: helper-process role (wallet) -> same watchdog, names the role", async t => {
  const was = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "wallet";
  t.after(() => { if (was === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE; else process.env.EVEJS_GAMESTORE_OWNER_ROLE = was; });
  const f = scratch(t, 250);
  const release = holdWriteLock(f.reader(), 1200);
  const op = f.controller.submitDirect(f.dbPath, "walletT", rows("w", 1), []);
  assert.equal(f.controller.waitDirect(op.seq, 60).timedOut, true);
  f.controller.noteFenceGaveUp(op.seq, "wallet.helper");
  await delay(600);
  const errs = stuckErrors(f);
  assert.equal(errs.length, 1);
  assert.ok(errs[0].includes("role=wallet") && errs[0].includes("walletT"));
  await release;
  assert.equal(f.controller.waitDirect(op.seq, 8000).durable, true);
});
