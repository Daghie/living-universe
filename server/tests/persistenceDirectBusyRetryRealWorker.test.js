"use strict";

// B8 (market ON): the REAL worker thread meets a writer that holds the gamestore write lock LONGER than busy_timeout
// (5 s). Without the retry the batch fails 'database is locked' and the lane is held; with it the same batch lands once
// the holder is gone, and the controller counts the retry (a long holder is visible, never hidden).
// THU#1: the direct-write busy retry budget is now a setting (default 60 s, clamp 10-60 s). This file pins the BUDGET semantics at the
// smallest legal value (10 s, the old fixed budget) through helpers/testEnv; it must be the first require so the setting is set before the config / worker modules load.
require("./helpers/testEnv")({ isolate: false, directBusyRetryBudgetMs: 10000 });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");

test("a lock held past busy_timeout delays the batch, it still lands in order and is counted", async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-busy-"));
  const dbPath = path.join(root, "busy.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 20000 });
  let holderProcess = null;
  t.after(async () => {
    if (holderProcess && holderProcess.exitCode === null) holderProcess.kill();
    await controller.shutdown(); sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const rows = (n) => Array.from({ length: n }, (_, i) => [`k${i}`, JSON.stringify({ i })]);
  controller.submitDirect(dbPath, "warmBusy", rows(1), []);
  await delay(400);
  // The holder is ANOTHER PROCESS (the main thread blocks in waitDirect, so an in-process holder could never release).
  holderProcess = spawn(process.execPath, ["-e", `
    const Database = require(${JSON.stringify(require.resolve("better-sqlite3"))});
    const db = new Database(${JSON.stringify(dbPath)}); db.pragma("busy_timeout = 0"); db.exec("BEGIN IMMEDIATE");
    console.log("held"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 6500);`], { stdio: ["ignore", "pipe", "inherit"] });
  await once(holderProcess.stdout, "data");
  const first = controller.submitDirect(dbPath, "busyA", rows(5), []);
  const second = controller.submitDirect(dbPath, "busyB", rows(5), []);
  const waitedFirst = controller.waitDirect(first.seq, 20000);
  assert.equal(waitedFirst.durable, true, JSON.stringify(waitedFirst));
  assert.equal(controller.waitDirect(second.seq, 20000).durable, true, "the next batch follows, in order");
  // waitDirect is synchronous: the worker's 'direct-complete' message (which carries busyRetries and is counted by the controller) is only
  // processed on the next event-loop turn, so read the counter after a bounded poll, not right after the wait (R27 finding 2).
  for (const deadline = Date.now() + 5000; controller.getDirectStats().busyRetries < 1 && Date.now() < deadline;) await delay(20);
  const stats = controller.getDirectStats();
  assert.ok(stats.busyRetries >= 1, `the retry is counted: ${JSON.stringify(stats)}`);
  assert.equal(stats.failed, 0);
  const reader = new Database(dbPath, { readonly: true });
  try {
    assert.equal(reader.prepare('SELECT count(*) AS n FROM "busyA"').get().n, 5);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM "busyB"').get().n, 5);
  } finally { reader.close(); }
});

test("a lock held past the CONFIGURED total budget (10 s here, the setting's floor) still fails loudly (lane held), and not later than the budget", async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-busy-"));
  const dbPath = path.join(root, "busy.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 20000 });
  let holderProcess = null;
  t.after(async () => {
    if (holderProcess && holderProcess.exitCode === null) holderProcess.kill();
    await controller.shutdown(); sqliteStore.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const rows = (n) => Array.from({ length: n }, (_, i) => [`k${i}`, JSON.stringify({ i })]);
  controller.submitDirect(dbPath, "warmBusy", rows(1), []);
  await delay(400);
  holderProcess = spawn(process.execPath, ["-e", `
    const Database = require(${JSON.stringify(require.resolve("better-sqlite3"))});
    const db = new Database(${JSON.stringify(dbPath)}); db.pragma("busy_timeout = 0"); db.exec("BEGIN IMMEDIATE");
    console.log("held"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 16000);`], { stdio: ["ignore", "pipe", "inherit"] });
  await once(holderProcess.stdout, "data");
  const startedAt = Date.now();
  const first = controller.submitDirect(dbPath, "busyA", rows(5), []);
  const waited = controller.waitDirect(first.seq, 20000);
  const spent = Date.now() - startedAt;
  assert.equal(waited.durable, false, JSON.stringify(waited));
  assert.equal(waited.busy, true, "reported as a busy failure (today's loud path)");
  assert.equal(require("../src/gameStore/busyRetryLog").getDirectBusyRetryBudgetMs(), 10000, "the setting reached the worker's budget");
  assert.ok(spent >= 9000 && spent <= 12500, `gave up at the 10 s total budget, not 5 s and not 15 s: ${spent} ms`);
  assert.ok(controller.getDirectStats().failed >= 1);
});
