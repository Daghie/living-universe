"use strict";

// BOOTBUSY (port 261130.2, 5 Dec 2026): the owner-size rehearsal boot died ~3 min in with
// '[Startup] Failed while starting production owners: database is locked'. The scheduler child's
// FIRST persistence-owner acquire (one BEGIN IMMEDIATE, 5 s busy_timeout) met the world worker's
// boot mining backlog holding the write lock and threw SQLITE_BUSY. The acquire loop already waits
// out a held LEASE inside a bounded deadline; it now waits out a held WRITE LOCK inside that same
// deadline. A wait of 0 (non-production roles) still throws at once.
//
//   cd server && node --test tests/portBootBusyOwnerAcquire.test.js
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { Worker } = require("node:worker_threads");
const sqliteStore = require("../src/gameStore/sqliteStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");
const logger = require("../src/utils/logger");

const HOLD_MS = 6_500; // longer than the 5 s busy_timeout of one BEGIN IMMEDIATE

// Another "server process" holding the write lock: a thread with its own connection, so it keeps
// holding while the main thread blocks inside the acquire.
function holdWriteLock(dbPath, holdMs) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const Database = require(workerData.driver);
    const db = new Database(workerData.dbPath);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("held");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
    db.exec("COMMIT");
    db.close();
  `, { eval: true, workerData: { dbPath, holdMs, driver: require.resolve("better-sqlite3") } });
  const done = new Promise((resolve, reject) => { worker.once("exit", resolve); worker.once("error", reject); });
  const held = new Promise((resolve, reject) => {
    worker.once("message", (message) => (message === "held" ? resolve() : reject(new Error(String(message)))));
    worker.once("error", reject);
  });
  return { held, done };
}

function setup(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `evejs-bootbusy-${name}-`));
  const dbPath = path.join(root, "busy.sqlite");
  sqliteStore.init(dbPath);
  const notes = [];
  t.mock.method(logger, "warn", (text) => { notes.push(String(text)); });
  const controller = persistenceWorker._createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 1000 });
  t.after(async () => {
    try { await controller.shutdown(); } catch (_error) { /* test teardown */ }
    sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  controller.configureOwner({ role: "scheduler", instanceId: `scheduler-supervisor:991955:${name}` });
  return { dbPath, notes, controller };
}

test("BOOTBUSY: a production owner whose first acquire meets a write lock held > busy_timeout waits it out and takes the lease", async (t) => {
  const { dbPath, notes, controller } = setup(t, "wait");
  const holder = holdWriteLock(dbPath, HOLD_MS);
  await holder.held;
  const startedAt = Date.now();
  let fence = null;
  let thrown = null;
  try {
    fence = controller.acquireOwner(dbPath, { leaseMs: 3_000, waitForAvailableMs: 20_000 });
  } catch (error) {
    thrown = error;
  }
  const waited = Date.now() - startedAt;
  await holder.done;
  assert.equal(thrown, null, `the acquire must not fail on a held write lock: ${thrown && thrown.code} ${thrown && thrown.message}`);
  assert.ok(fence && fence.ownerRole === "scheduler" && fence.epoch >= 1, "the scheduler took the lease");
  // Not vacuous: the first BEGIN IMMEDIATE really timed out (>= 5 s) before the retry won.
  assert.ok(waited >= 5_000, `it really met the busy write lock (${waited} ms)`);
  const busyNotes = notes.filter((text) => /database write lock is held by another server process/.test(text));
  assert.equal(busyNotes.length, 1, `one busy note in a wait shorter than 10 s, got: ${JSON.stringify(notes)}`);
  assert.match(busyNotes[0], /^\[DATABASE\] scheduler persistence owner: .* retrying for up to \d+ s more$/);
});

test("BOOTBUSY: with no wait budget (non-production roles) a held write lock still fails the acquire at once", async (t) => {
  const { dbPath, notes, controller } = setup(t, "nowait");
  const holder = holdWriteLock(dbPath, HOLD_MS);
  await holder.held;
  let thrown = null;
  try {
    controller.acquireOwner(dbPath, { leaseMs: 3_000, waitForAvailableMs: 0 });
  } catch (error) {
    thrown = error;
  }
  await holder.done;
  assert.ok(thrown, "the acquire failed");
  assert.match(String(thrown.code), /^SQLITE_BUSY/);
  assert.equal(notes.filter((text) => /write lock/.test(text)).length, 0, "no retry, no note");
});
