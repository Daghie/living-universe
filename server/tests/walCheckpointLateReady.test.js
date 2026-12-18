"use strict";

// Port 261126.2 save speed F1 (G1-B2 diag, DIAG-B12-save-speed-2): the WAL checkpoint worker startup timer (60 s) fires BEFORE the worker's
// 'ready' message is delivered when the main thread is busy for a long time at boot (cache load), so a healthy worker was thrown away and the
// game thread folded the WAL itself ('automatic fallback' in server.out.log). Rows:
//  r1 a worker that is ready (it set the shared flag) but whose 'ready' MESSAGE is still undelivered when the startup timer fires is ADOPTED:
//     mode 'worker', main autocheckpoint 0 (RED on 303a88b57: mode 'automatic')
//  r2 a worker that really fails: the fallback keeps the main connection's automatic checkpoint at least at the worker connection's threshold
//     (SAFETY_PAGES 30,000) for the covered 'world' role, so the game thread never folds first (RED on 303a88b57: 10,000); standalone is unchanged
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { Worker } = require("node:worker_threads");
const Database = require("better-sqlite3");
const { createWalCheckpointer, FALLBACK_PAGES, AUTO_PAGES } = require("../src/gameStore/walCheckpoint");

function scratchDb(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-walready-"));
  const file = path.join(root, "t.sqlite");
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 10000");
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY)");
  t.after(() => { try { db.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  return { db, file };
}

// A real worker whose messages the main thread has not processed yet (the main thread is "busy"): they are held until release().
function heldWorker(settings, file) {
  const real = new Worker(path.join(__dirname, "../src/gameStore/walCheckpoint.worker.js"), settings);
  const proxy = new EventEmitter();
  const held = [];
  let holding = true;
  real.on("message", message => { if (holding) held.push(message); else proxy.emit("message", message); });
  real.on("error", error => proxy.emit("error", error));
  real.on("exit", code => proxy.emit("exit", code));
  proxy.unref = () => real.unref();
  proxy.ref = () => real.ref();
  proxy.postMessage = message => real.postMessage(message);
  proxy.terminate = () => real.terminate();
  proxy.heldReady = () => held.some(message => message.ready);
  proxy.release = () => { holding = false; for (const message of held.splice(0)) proxy.emit("message", message); };
  return proxy;
}

test("r1: a ready worker whose ready message is still undelivered when the startup timer fires is adopted, not thrown away", { timeout: 60000 }, async t => {
  const { db, file } = scratchDb(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let worker;
  const warnings = [];
  const checkpointer = createWalCheckpointer(db, file, { enabled: true, intervalMs: 20, warn: error => warnings.push(error.message),
    createWorker: (workerFile, settings) => (worker = heldWorker(settings, workerFile)) });
  // the worker thread is up and has posted ready; the main thread has not looked at its messages (busy at boot)
  const deadline = Date.now() + 20000;
  while (!worker.heldReady() && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  assert.ok(worker.heldReady(), "the worker reached ready");
  t.mock.timers.tick(60000); // the 60 s startup timer fires first, as it does after a long boot block
  assert.deepEqual(warnings, [], "no 'automatic fallback' for a worker that is ready");
  assert.equal(checkpointer.getStatus().mode, "worker", "the late-ready worker is adopted");
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), 0, "the main connection leaves checkpointing to the worker");
  worker.release();
  t.mock.timers.reset();
  await checkpointer.close();
});

test("r2: after a real worker failure the main connection keeps at least the worker connection's threshold for the world role (the game thread never folds first)", async t => {
  const { db } = scratchDb(t);
  const previous = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
  t.after(() => { if (previous === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE; else process.env.EVEJS_GAMESTORE_OWNER_ROLE = previous; });
  const worker = new EventEmitter();
  worker.unref = () => {}; worker.postMessage = () => {}; worker.terminate = async () => {};
  const checkpointer = createWalCheckpointer(db, "unused", { enabled: true, createWorker: () => worker, warn: () => {} });
  worker.emit("error", new Error("worker failed"));
  assert.equal(checkpointer.getStatus().mode, "automatic");
  // r2' (F1c): the fallback keeps FALLBACK_PAGES (30,000), independent of the worker connections' runaway cap
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), FALLBACK_PAGES, "fallback threshold");
  assert.equal(FALLBACK_PAGES, 30_000);
  await checkpointer.close();
});

test("r2b: a role the checkpointer does not cover keeps SQLite's own threshold in the fallback (unchanged)", async t => {
  const { db } = scratchDb(t);
  const previous = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  t.after(() => { if (previous !== undefined) process.env.EVEJS_GAMESTORE_OWNER_ROLE = previous; });
  const worker = new EventEmitter();
  worker.unref = () => {}; worker.postMessage = () => {}; worker.terminate = async () => {};
  createWalCheckpointer(db, "unused", { enabled: true, createWorker: () => worker, warn: () => {} });
  worker.emit("error", new Error("worker failed"));
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), AUTO_PAGES);
});
