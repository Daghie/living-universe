"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("1024 mass losses compact only after clone recovery and wreck expiry, across cold processes", () => {
  const worker = path.join(__dirname, "fixtures/capsuleerOutcomeRetentionWorker.js");
  const deadline = performance.now() + 165000;
  // These are cold standalone persistence measurements, not node:test workers.
  // Inheriting the parent's context accidentally arms the test-only full-table
  // fingerprint at every flush, a cost the production process never pays.
  // Every transition still uses the real repository and synchronous disk fence.
  const workerEnv = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
  delete workerEnv.NODE_TEST_CONTEXT;
  delete workerEnv.NODE_TEST_WORKER_ID;
  for (const stage of ["seed", "compact", "finish"]) {
    const remaining = Math.floor(deadline - performance.now());
    assert.ok(remaining > 0, "mass-loss fixture exhausted its single-file lane budget");
    const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, stage], {
      env: workerEnv,
      encoding: "utf8", timeout: remaining, maxBuffer: 256 * 1024,
    });
    process.stdout.write(`RETENTION-STAGE=${stage} exit=${result.status}\n${result.stdout || ""}`);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
  }
});
