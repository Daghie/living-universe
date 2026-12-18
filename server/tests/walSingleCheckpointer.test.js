"use strict";
require("./helpers/testEnv")();
// b29 perf L2 + L7 (plan 19 Nov, FIND-io O1 / FIND-ram): one WAL checkpointer per database file, and smaller SQLite
// page caches. Before, the world, wallet and scheduler processes each ran a checkpoint thread on the same file
// (a fold about every 10 s: 1.6 GB/h of checkpoint writes), and each connection kept a 200 MB page cache.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const wal = require("../src/gameStore/walCheckpoint");

function withEnv(role, setting, run) {
  const saved = [process.env.EVEJS_GAMESTORE_OWNER_ROLE, process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT];
  if (role === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE; else process.env.EVEJS_GAMESTORE_OWNER_ROLE = role;
  if (setting === undefined) delete process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT; else process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT = setting;
  try { return run(); } finally {
    if (saved[0] === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE; else process.env.EVEJS_GAMESTORE_OWNER_ROLE = saved[0];
    if (saved[1] === undefined) delete process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT; else process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT = saved[1];
  }
}
function fakeWorker() {
  const worker = new EventEmitter();
  worker.unref = () => {}; worker.postMessage = () => {}; worker.terminate = async () => {}; worker.ref = () => {};
  return worker;
}
function started(role, setting) {
  return withEnv(role, setting, () => {
    const seen = [];
    const checkpointer = wal.createWalCheckpointer({ open: true, pragma() {} }, "unused", {
      createWorker: (_file, settings) => { seen.push(settings.workerData); return fakeWorker(); }, warn: () => {} });
    checkpointer?.close();
    return seen[0] || null;
  });
}

test("L2 only the world role starts a checkpointer; the helpers and offline roles do not", () => {
  for (const role of ["wallet", "scheduler", "maintenance", "standalone", "reader"]) {
    assert.equal(started(role), null, `${role} starts none`);
  }
  const data = started("world");
  assert.ok(data, "world starts one");
  assert.equal(data.thresholdPages, 25_000, "fold at ~25k frames ...");
  assert.equal(data.maxIntervalMs, 90_000, "... or every 90 s");
  assert.equal(started("wallet", "1") !== null, true, "the explicit switch still wins");
  assert.equal(started("world", "0"), null, "and so does the explicit off");
});

test("L2 the automatic checkpoint is a far-off safety net exactly where the world checkpointer covers the file", () => {
  for (const role of ["world", "wallet", "scheduler"]) assert.equal(wal.autocheckpointPages(role, undefined), wal.SAFETY_PAGES, role);
  for (const role of ["maintenance", "standalone", "reader"]) assert.equal(wal.autocheckpointPages(role, undefined), wal.AUTO_PAGES, role);
  assert.equal(wal.autocheckpointPages("world", "0"), wal.AUTO_PAGES, "checkpointer switched off: SQLite's own again");
  // F1c (G1-B4): the old pin (SAFETY <= 1.25 x THRESHOLD) made the persistence worker's own connection fold the whole WAL INSIDE a commit (a 25,000
  // threshold + one 19k-frame npc batch crossed 30,000: 33 of 33 slow commits, 6-8 s). The worker/helper cap is now a RUNAWAY cap; the main
  // connection's fallback after a checkpointer failure keeps the tight bound.
  assert.ok(wal.SAFETY_PAGES >= 8 * wal.THRESHOLD_PAGES, "the worker/helper cap is far above the background threshold: it never fires in normal flow");
  assert.ok(wal.SAFETY_PAGES <= 300_000, "...but it is still a bounded cap, not unlimited");
  assert.ok(wal.FALLBACK_PAGES > wal.THRESHOLD_PAGES && wal.FALLBACK_PAGES <= 1.25 * wal.THRESHOLD_PAGES,
    "a dead checkpointer: the main connection folds just above the old threshold (~120 MB)");
  for (const role of ["world", "wallet", "scheduler"]) assert.equal(wal.fallbackAutocheckpointPages(role, undefined), wal.FALLBACK_PAGES, role);
  for (const role of ["maintenance", "standalone", "reader"]) assert.equal(wal.fallbackAutocheckpointPages(role, undefined), wal.AUTO_PAGES, role);
});

test("L2/L7 store startup: role-aware autocheckpoint, 64 MB main cache, 32 MB worker cache, env override", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-walsingle-"));
  const store = require("../src/gameStore/sqliteStore");
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const open = (role, options) => withEnv(role, undefined, () => { store.close(); return store.init(path.join(root, `${role}.sqlite`), options); });
  assert.equal(open("wallet", { backgroundCheckpoint: false }).pragma("wal_autocheckpoint", { simple: true }), wal.SAFETY_PAGES);
  assert.equal(store.getStorageFootprint().checkpoint.mode, "automatic", "a helper runs no checkpoint thread");
  assert.equal(open("standalone", { backgroundCheckpoint: false }).pragma("wal_autocheckpoint", { simple: true }), wal.AUTO_PAGES);
  const main = open("standalone", { backgroundCheckpoint: false });
  assert.equal(main.pragma("cache_size", { simple: true }), -65536, "main connection: 64 MB");
  assert.equal(store.WORKER_CACHE_SIZE_PRAGMA, -32768, "worker connection default: 32 MB");
  const worker = withEnv("standalone", undefined, () => { store.close(); return store.init(path.join(root, "w.sqlite"),
    { backgroundCheckpoint: false, cacheSize: store.WORKER_CACHE_SIZE_PRAGMA }); });
  assert.equal(worker.pragma("cache_size", { simple: true }), -32768);
  assert.equal(store.getStorageFootprint().cacheLimitBytes, 32768 * 1024);
});

// Crash safety: a longer window leaves more committed rows in the WAL file only. A process killed with no
// warning, before any fold, must lose nothing and leave an intact file.
test("L2 crash safety: kill -9 with an unfolded WAL loses no committed row", { timeout: 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-walcrash-"));
  const file = path.join(root, "crash.sqlite");
  let reopened;
  t.after(() => {
    reopened?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, ["-e", `
    const store = require(${JSON.stringify(path.join(__dirname, "../src/gameStore/sqliteStore"))});
    const db = store.init(${JSON.stringify(file)}, { backgroundCheckpoint: true });
    db.exec("CREATE TABLE IF NOT EXISTS crash (id INTEGER PRIMARY KEY, v BLOB)");
    const insert = db.prepare("INSERT INTO crash VALUES (?, ?)");
    for (let batch = 0; batch < 20; batch++) db.transaction(() => { for (let n = 0; n < 50; n++) insert.run(batch * 50 + n, Buffer.alloc(2048)); })();
    const state = db.pragma("wal_checkpoint(NOOP)")[0];
    console.log("READY " + db.prepare("SELECT count(*) AS n FROM crash").get().n + " " + (state.log - state.checkpointed));
    setInterval(() => {}, 1000);
  `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "world" }, stdio: ["ignore", "pipe", "inherit"] });
  let line = "";
  child.stdout.on("data", chunk => { line += chunk; });
  const deadline = Date.now() + 30000;
  while (!/READY \d+ \d+/.test(line) && Date.now() < deadline) await delay(20);
  const [, rows, unfolded] = /READY (\d+) (\d+)/.exec(line) || [];
  assert.equal(Number(rows), 1000, "child wrote its rows: " + line);
  assert.ok(Number(unfolded) > 0, "frames still wait in the WAL (inside the 90 s window): " + unfolded);
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  reopened = new Database(file);
  assert.equal(reopened.prepare("SELECT count(*) AS n FROM crash").get().n, 1000, "every committed row replays from the WAL");
  assert.equal(reopened.pragma("integrity_check", { simple: true }), "ok");
});
