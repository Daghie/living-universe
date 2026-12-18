"use strict";
// B8-b (R26, G1-B boot blocker): a converted world's first full save can outlast the 5 s per-wait sync fence. The startup
// wallet-authority preflight must wait it out (bounded, loud) instead of aborting startup.
require("./helpers/testEnv")({ durableFenceQueue: true, persistenceDirect: true });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { fork } = require("node:child_process");
const { once } = require("node:events");
function run(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-flush-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const child = fork(path.join(__dirname, "fixtures/startupFlushWorker.cjs"), [], {
    execArgv: ["--max-old-space-size=512", "--require", path.join(__dirname, "fixtures/slowPersistenceCommit.cjs")],
    env: { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
      SAVEFIX_DOMAIN: "mining", SAVEFIX_COMMIT_ARM: path.join(root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(root, "commit"),
      SAVEFIX_COMMIT_MS: "7500", ...extra }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const rows = []; let stderr = ""; child.stderr.on("data", c => { stderr += c; }); child.stdout.resume();
  child.on("message", row => rows.push(row));
  return once(child, "exit").then(() => ({ rows, stderr }));
}
test("startup preflight outlasts a first save slower than the 5 s fence (bounded retry), and says so", { timeout: 120000 }, async () => {
  const { rows, stderr } = await run();
  const done = rows.find(row => row.phase === "done");
  assert.ok(done, "fixture finished: " + stderr);
  assert.equal(done.outcome.ok, true, JSON.stringify(done.outcome));
  assert.equal(done.enabled, 1);
  assert.ok(done.elapsedMs > 5000, "the first save really outlasted the 5 s fence: " + done.elapsedMs);
});
test("startup preflight still fails loudly when the save never lands inside the budget", { timeout: 120000 }, async () => {
  const { rows, stderr } = await run({ SAVEFIX_COMMIT_MS: "20000", EVEJS_STARTUP_FLUSH_RETRY_MS: "1500" });
  const done = rows.find(row => row.phase === "done");
  assert.ok(done, "fixture finished: " + stderr);
  assert.equal(done.outcome.ok, false);
  assert.equal(done.outcome.code, "WALLET_AUTHORITY_PREFLIGHT_FLUSH_FAILED");
  assert.equal(done.enabled, 0);
});
