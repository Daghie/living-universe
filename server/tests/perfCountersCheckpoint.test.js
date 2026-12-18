"use strict";

// b29 perf M3 (PLAN-perf-scale-20261119 §3): the WAL checkpointer keeps cumulative counters
// (checkpoints, frames copied, busy results, lock-busy skips, time) per process role. The
// owner's status carries them (world role -> runtime-performance nativeAttribution.sqlite),
// and every process appends them to its <db>.diagnostics/*-checkpoints.jsonl once a minute,
// so the wallet and scheduler helpers' share is visible too. Measurement only.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { createWalCheckpointer } = require("../src/gameStore/walCheckpoint");

async function until(check, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (!check() && Date.now() < deadline) await delay(10);
}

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

function readCounterRecords(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter(name => name.endsWith("-checkpoints.jsonl"))
    .flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").split("\n").filter(Boolean))
    .map(line => JSON.parse(line))
    .filter(record => record.event === "counters");
}

test("the owner's status keeps the latest counters a worker reports", async () => {
  const worker = new EventEmitter();
  worker.unref = () => {};
  worker.postMessage = () => {};
  worker.terminate = async () => {};
  const db = { open: true, pragma: () => {} };
  const checkpointer = createWalCheckpointer(db, "unused", { enabled: true, createWorker: () => worker, warn: () => {} });
  worker.emit("message", { ready: true });
  const counters = { role: "wallet", pid: 1, checkpoints: 3, framesCopied: 120, busyCheckpoints: 0,
    lockBusy: 1, elapsedMs: 9, maximumElapsedMs: 5 };
  worker.emit("message", { checkpoint: { busy: 0, log: 40, checkpointed: 40 }, counters });
  assert.deepEqual(checkpointer.getStatus().counters, counters);
  worker.emit("message", { counters: { ...counters, checkpoints: 4 } });
  assert.equal(checkpointer.getStatus().counters.checkpoints, 4);
  await checkpointer.close();
});

test("a real checkpointer counts its checkpoints and frames and writes a counters record per role",
  { timeout: 60000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-checkpoint-counters-"));
    const file = path.join(root, "test.sqlite");
    const previous = {
      role: process.env.EVEJS_GAMESTORE_OWNER_ROLE,
      every: process.env.EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS,
      diagnostics: process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS,
    };
    // The worker inherits the environment at creation.
    process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";
    process.env.EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS = "50";
    delete process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
    const db = new Database(file);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.exec("CREATE TABLE data (id INTEGER PRIMARY KEY, value BLOB)");
    let checkpointer;
    t.after(async () => {
      if (checkpointer) await checkpointer.close();
      db.close();
      for (const [key, name] of [["role", "EVEJS_GAMESTORE_OWNER_ROLE"], ["every", "EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS"],
        ["diagnostics", "EVEJS_SQLITE_WRITE_DIAGNOSTICS"]]) {
        if (previous[key] === undefined) delete process.env[name];
        else process.env[name] = previous[key];
      }
      await removeWhenReleased(root);
    });
    checkpointer = createWalCheckpointer(db, file, { enabled: true, intervalMs: 20, thresholdPages: 1 });
    await until(() => checkpointer.getStatus().mode === "worker", 20000);
    assert.equal(checkpointer.getStatus().mode, "worker");

    const insert = db.prepare("INSERT INTO data VALUES (?, ?)");
    db.transaction(() => { for (let n = 0; n < 200; n++) insert.run(n, Buffer.alloc(4096)); })();
    await until(() => (checkpointer.getStatus().counters?.framesCopied || 0) >= 200, 20000);
    const counters = checkpointer.getStatus().counters;
    assert.ok(counters, "the status carries the counters");
    assert.equal(counters.role, "scheduler");
    assert.ok(counters.checkpoints >= 1);
    assert.ok(counters.framesCopied >= 200, JSON.stringify(counters));
    assert.ok(counters.elapsedMs >= 0 && counters.maximumElapsedMs >= 0);

    const directory = `${file}.diagnostics`;
    await until(() => readCounterRecords(directory).some(record => record.checkpoints >= 1), 20000);
    const records = readCounterRecords(directory);
    assert.ok(records.length >= 1, "a counters record was appended");
    const last = records.at(-1);
    assert.equal(last.role, "scheduler");
    assert.equal(last.pid, process.pid);
    assert.ok(last.framesCopied >= 200);
  });
