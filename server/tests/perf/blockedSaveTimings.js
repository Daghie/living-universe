"use strict";
require("../helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
function launch(domain, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pending-commit-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const env = { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data,
    SAVEFIX_DOMAIN: domain, SAVEFIX_COMMIT_ARM: path.join(root, "arm"), SAVEFIX_COMMIT_SIGNAL: path.join(root, "commit"), ...extra };
  function start(recover = false) {
    const child = fork(path.join(__dirname, "../fixtures/pendingDurabilityWorker.cjs"), [], {
      execArgv: ["--max-old-space-size=512", "--require", path.join(__dirname, "../fixtures/slowPersistenceCommit.cjs")],
      env: { ...env, SAVEFIX_RECOVER: recover ? "1" : "0" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const rows = []; let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.resume(); child.on("message", row => rows.push(row));
    const exit = once(child, "exit");
    return { child, rows, exit, stderr: () => stderr };
  }
  return { root, start };
}
async function row(p, phase) {
  const deadline = Date.now() + 10000;
  while (!p.rows.some(value => value.phase === phase) && p.child.exitCode === null && Date.now() < deadline) await delay(5);
  const result = p.rows.find(value => value.phase === phase);
  assert.ok(result, phase + " missing: " + p.stderr()); return result;
}

test("blocked mining and NPC fence timings with an injected slow worker COMMIT", async () => {
  const rows = [];
  for (const domain of ["mining", "npc"]) {
    const f = launch(domain), p = f.start();
    const staged = await row(p, "staged"), complete = await row(p, "complete");
    assert.deepEqual(await p.exit, [0, null], p.stderr());
    assert.equal(complete.result.success, true);
    if (domain === "mining") assert.equal(complete.source.entities[91].remainingQuantity, 89);
    else assert.equal(complete.source.losses, 1);
    rows.push({ domain, callMs: staged.callMs, blockedMs: staged.blockedMs, sync: staged.sync,
      pending: staged.result.pending === true, heartbeats: complete.heartbeats });
  }
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify({ rows }, null, 2));
  console.log(JSON.stringify({ rows }));
});
