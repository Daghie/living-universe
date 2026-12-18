"use strict";

// F1e-a (G1-B6 diag): a PRODUCTION role's owner lease is kept by the persistence worker's lease keeper only; the game thread no longer runs a second
// renewal interval that queued behind the worker's long write transactions (world/wallet/scheduler renews of 5.0 s). Real gameStore, role world, 3 s lease.
//  a  a production role has NO main-thread renew interval (standalone keeps it)                       (RED before F1e-a: timer active)
//  b  the main health check stays green past 2x the lease on the worker's renewals alone: write+flush succeed, the expiry advanced
//  c  a worker renewal failure (the owner row taken over) still reaches the game thread: its next durable write fails
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");

async function run(env) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "f1ea-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1, kind: "evejs-test-store",
    createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root, dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  const child = fork(path.join(__dirname, "fixtures/f1eaLeaseWorld.cjs"), [], { stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data, ...env } });
  const rows = []; let stderr = "";
  child.on("message", row => rows.push(row)); child.stderr.on("data", c => { stderr += c; });
  const killer = setTimeout(() => child.kill("SIGKILL"), 60000);
  await once(child, "exit"); clearTimeout(killer);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  const crash = rows.find(row => row.phase === "crash");
  assert.ok(!crash, `fixture crashed: ${crash && crash.error}\n${stderr.slice(-800)}`);
  return { rows, stderr };
}

test("a: a production role has no main-thread renew interval; standalone keeps it", { timeout: 90000 }, async () => {
  const world = (await run({ F1EA_ROLE: "world", F1EA_MODE: "steady" })).rows.find(row => row.phase === "acquired");
  assert.ok(world, "world acquired the owner");
  assert.equal(world.timerActive, false, "world: the keeper renews, the game thread does not (null = the F1e-a hook is absent: a tree before F1e-a)");
});

test("b: the main health check stays green past 2x the lease on the worker's renewals alone", { timeout: 90000 }, async () => {
  const { rows } = await run({ F1EA_ROLE: "world", F1EA_MODE: "steady" });
  const acquired = rows.find(row => row.phase === "acquired"), after = rows.find(row => row.phase === "after");
  assert.ok(acquired && after, "both phases reported");
  assert.equal(after.ok, true, `a durable write after 2.2x the lease succeeds (${after.error || ""})`);
  assert.ok(after.exp1 - acquired.exp0 >= 3000, `the lease expiry advanced on worker renewals: ${acquired.exp0} -> ${after.exp1}`);
  assert.equal(after.timerActive, false);
});

test("c: a worker renewal failure (owner row taken over) still reaches the game thread: its next durable write fails", { timeout: 90000 }, async () => {
  const { rows } = await run({ F1EA_ROLE: "world", F1EA_MODE: "theft" });
  const stolen = rows.find(row => row.phase === "stolen");
  assert.ok(stolen, "the fixture reported");
  assert.equal(stolen.ok, false, `owner lost: the durable write must not succeed (${stolen.error || stolen.errorMsg || ""})`);
});
