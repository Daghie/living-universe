"use strict";

// The persistence worker opens its own SQLite connection as it starts, and it
// is unref'd, so a process can reach its exit hooks while that open is still
// running. The test lane's scratch-store cleanup deletes the database
// directory in an exit hook; when the open failed under it during worker
// teardown, better-sqlite3 aborted the whole process. waitForStartup is the
// synchronous wait that cleanup now does first.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TABLE = "npcRuntimeState";

// One cleanup, in order: the worker holds the file open until it shuts down.
function scratchController(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-worker-startup-"));
  const store = require("../src/gameStore/sqliteStore");
  const dbPath = path.join(root, "test.sqlite");
  store.init(dbPath);
  const controller = require("../src/gameStore/persistenceWorker")._createControllerForTests({
    journal: store, exitTimeoutMs: 200, closeTimeoutMs: 2000, drainTimeoutMs: 5000, ...options,
  });
  t.after(async () => {
    await controller.shutdown();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { controller, dbPath };
}

// Takes writes but never runs the worker script, so never reports its open.
function silentWorker() {
  const worker = new EventEmitter();
  worker.ref = () => {};
  worker.unref = () => {};
  worker.postMessage = message => {
    if (message.type === "close") setImmediate(() => worker.emit("message", { type: "closed" }));
  };
  worker.terminate = async () => { worker.emit("exit", 0); return 0; };
  return worker;
}

test("with no worker running there is no startup to wait for", t => {
  const { controller } = scratchController(t);
  assert.equal(controller.waitForStartup(0), true);
});

test("a real worker reports when its own connection is open", t => {
  const { controller, dbPath } = scratchController(t);
  controller.submitWrite(dbPath, TABLE, [["/startup/0", JSON.stringify({ ok: true })]], []);
  assert.equal(controller.waitForStartup(5000), true);
  assert.equal(controller.drain(5000).drained, true);
});

test("a worker that never reports its open makes the wait time out, not hang", t => {
  const { controller, dbPath } = scratchController(t, { createWorker: silentWorker, drainTimeoutMs: 50 });
  controller.submitWrite(dbPath, TABLE, [["/startup/1", "{}"]], []);
  const startedAt = Date.now();
  assert.equal(controller.waitForStartup(50), false);
  assert.ok(Date.now() - startedAt < 2000);
});
