"use strict";

// C50 F3: throw-away stores and child processes (tests/fixtures/c50RockRowWorker.cjs) for the rock-row save tests.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");

const { installSharedSchema, markSharedSchema } = require("../../src/gameStore/shared-schema/install");

const FIXTURE = path.join(__dirname, "../fixtures/c50RockRowWorker.cjs");

function scratchStore(t, { typed = true } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "c50rock-"));
  const data = path.join(root, "data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  if (typed) {
    const Database = require("better-sqlite3");
    const db = new Database(path.join(root, "gamestore.sqlite"));
    try { db.pragma("journal_mode = WAL"); installSharedSchema(db); markSharedSchema(db); } finally { db.close(); }
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { root, data };
}

function start(t, store, mode, extra = {}, execArgv = []) {
  const env = { ...process.env, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: store.root,
    EVEJS_GAMESTORE_DATA_DIR: store.data, C50_MODE: mode, ...extra };
  const child = fork(FIXTURE, [], { execArgv: ["--max-old-space-size=1536", ...execArgv], env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const rows = [];
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  child.on("message", row => rows.push(row));
  const exit = once(child, "close");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  return { child, rows, exit, output: () => output };
}

// Run one scenario to its report and the end of the process.
async function run(t, store, mode, extra, execArgv) {
  const p = start(t, store, mode, extra, execArgv);
  const [code] = await p.exit;
  const done = p.rows.find(row => row.phase === "done");
  assert.ok(code === 0 && done, `${mode}: exit ${code}, no report\n${p.output().slice(-4000)}`);
  return { ...done, output: p.output() };
}

module.exports = { scratchStore, start, run };
