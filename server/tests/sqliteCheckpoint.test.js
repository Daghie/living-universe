"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { createWalCheckpointer } = require("../src/gameStore/walCheckpoint");

// Poll until `check()` holds or the deadline passes. The deadlines are generous because they only
// matter when the machine is loaded (a parallel suite); an unloaded run leaves in milliseconds.
async function until(check, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (!check() && Date.now() < deadline) await delay(10);
}

// store.close() does not wait for the checkpoint worker to close its own connection, and Windows
// refuses to delete a file somebody still has open. rmSync's own retry does not cover the EPERM
// this raises, so wait it out here -- cleanup only, after every assertion has run.
async function removeWhenReleased(root) {
  const deadline = Date.now() + 10000;
  for (;;) {
    try { fs.rmSync(root, { recursive: true, force: true }); return; }
    catch (error) {
      if (!["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"].includes(error.code) || Date.now() > deadline) throw error;
      await delay(50);
    }
  }
}

test("checkpoint handoff retains the automatic fallback until ready and restores it on failure", async () => {
  const worker = new EventEmitter();
  worker.unref = () => {};
  worker.postMessage = () => {};
  worker.terminate = async () => {};
  const pragmas = [];
  const db = { open: true, pragma: sql => pragmas.push(sql) };
  const checkpointer = createWalCheckpointer(db, "unused", { enabled: true, createWorker: () => worker, warn: () => {} });
  assert.deepEqual(pragmas, []);
  worker.emit("message", { ready: true });
  assert.deepEqual(pragmas, ["wal_autocheckpoint = 0"]);
  worker.emit("error", new Error("worker failed"));
  assert.equal(pragmas.at(-1), "wal_autocheckpoint = 10000");
  await checkpointer.close();
  const count = pragmas.length;
  worker.emit("message", { ready: true });
  assert.equal(pragmas.length, count, "late worker replies cannot disable the fallback");
});

test("a worker checkpoints a real WAL while the writer event loop is blocked", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-checkpoint-"));
  const file = path.join(root, "test.sqlite");
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 10000");
  db.exec("CREATE TABLE data (id INTEGER PRIMARY KEY, value BLOB)");
  let checkpointer;
  t.after(async () => { if (checkpointer) await checkpointer.close(); db.close(); await removeWhenReleased(root); });
  checkpointer = createWalCheckpointer(db, file, { enabled: true, intervalMs: 20, thresholdPages: 1 });
  await until(() => db.pragma("wal_autocheckpoint", { simple: true }) === 0, 20000);
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), 0);
  const insert = db.prepare("INSERT INTO data VALUES (?, ?)");
  db.transaction(() => { for (let n = 0; n < 1000; n++) insert.run(n, Buffer.alloc(4096)); })();
  // No JS callback on the owner can make progress during this wait: it is one
  // synchronous loop that sleeps with Atomics.wait and reads SQLite's NOOP
  // checkpoint counters, which copy nothing. The worker must still finish. The
  // wait ends when the counters say it has, not after a fixed guess at how long
  // a loaded machine takes.
  const blocked = new Int32Array(new SharedArrayBuffer(4));
  const blockedUntil = Date.now() + 20000;
  let state = db.pragma("wal_checkpoint(NOOP)")[0];
  while (state.checkpointed !== state.log && Date.now() < blockedUntil) {
    Atomics.wait(blocked, 0, 0, 20);
    state = db.pragma("wal_checkpoint(NOOP)")[0];
  }
  assert.ok(state.log > 0);
  assert.equal(state.checkpointed, state.log);
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get().n, 1000);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  const reader = new Database(file);
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM data").get();
  insert.run(1001, Buffer.alloc(4096));
  await delay(100);
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get().n, 1001, "passive checkpoints leave writers usable with an active reader");
  reader.exec("ROLLBACK"); reader.close();
  let caughtUp;
  await until(() => {
    caughtUp = db.pragma("wal_checkpoint(NOOP)")[0];
    return caughtUp.checkpointed === caughtUp.log;
  }, 10000);
  assert.equal(caughtUp.checkpointed, caughtUp.log);
  await checkpointer.close();
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), 10000);
});

test("store startup uses the background checkpoint policy only for writable connections", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-checkpoint-store-"));
  const file = path.join(root, "test.sqlite");
  const store = require("../src/gameStore/sqliteStore");
  t.after(async () => { store.close(); await removeWhenReleased(root); });
  const db = store.init(file, { backgroundCheckpoint: true });
  await until(() => store.getStorageFootprint().checkpoint.mode === "worker", 20000);
  assert.equal(store.getStorageFootprint().checkpoint.mode, "worker");
  assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), 0);
  store.close();
  store.init(file, { readOnly: true, backgroundCheckpoint: true });
  assert.equal(store.getStorageFootprint().checkpoint.mode, "read-only");
});

// WAL maintenance is per process, not per connection.
//
// createWalCheckpointer defaults to on for every runtime role, and a worker
// thread inherits EVEJS_GAMESTORE_OWNER_ROLE from its parent. The persistence
// worker opens its own connection to the same file, so leaving the option unset
// started a second checkpointer beside the main thread's: three roles x two
// connections put six pollers on one database, each waking every second. They
// cannot share the work -- one PASSIVE checkpoint holds the checkpointer lock
// and the rest take SQLITE_BUSY and skip -- so the surplus buys nothing and
// competes for the lock that lease renewals and table flushes need.
test("an explicit opt-out beats the role default so one process runs one checkpointer", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-checkpoint-optout-"));
  const file = path.join(root, "test.sqlite");
  const store = require("../src/gameStore/sqliteStore");
  const previousRole = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  const previousSetting = process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT;
  // Without the opt-out this role is exactly what turns the checkpointer on.
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
  delete process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT;
  t.after(async () => {
    store.close();
    if (previousRole === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
    else process.env.EVEJS_GAMESTORE_OWNER_ROLE = previousRole;
    if (previousSetting === undefined) delete process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT;
    else process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT = previousSetting;
    await removeWhenReleased(root);
  });

  const withDefault = store.init(file, { backgroundCheckpoint: true });
  await until(() => store.getStorageFootprint().checkpoint.mode === "worker", 20000);
  assert.equal(store.getStorageFootprint().checkpoint.mode, "worker", "the role default does start one");
  assert.equal(withDefault.pragma("wal_autocheckpoint", { simple: true }), 0);
  store.close();

  // What persistenceWorker.worker.js passes for its own connection.
  const secondary = store.init(file, { backgroundCheckpoint: false });
  await delay(50);
  assert.equal(store.getStorageFootprint().checkpoint.mode, "automatic",
    "the second connection in a process must not start its own checkpointer");
  // b29 perf L2: in a world process SQLite's own checkpoint stays on as a safety net only, just above the
  // world checkpointer's threshold, so it never folds the journal early.
  assert.equal(secondary.pragma("wal_autocheckpoint", { simple: true }), require("../src/gameStore/walCheckpoint").SAFETY_PAGES,
    "and it keeps SQLite's own maintenance (as a safety net) rather than disabling both");
});
