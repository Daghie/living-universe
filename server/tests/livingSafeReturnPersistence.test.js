"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");

test("safe return survives five cold processes and native ID reuse by the original pilot and fit", () => {
  const env = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
  delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
  const worker = path.join(__dirname, "fixtures/livingSafeReturnWorker.js");
  const deadline = performance.now() + 165000;
  for (const stage of ["interrupt", "resume", "replay", "reuse", "replay-reused"]) {
    const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, stage], {
      env, encoding: "utf8", timeout: Math.max(1, Math.floor(deadline - performance.now())), maxBuffer: 256 * 1024,
    });
    process.stdout.write(`SAFE-RETURN-STAGE=${stage} exit=${result.status}\n${result.stdout || ""}`);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
  }
});

for (const backend of ["faction", "legacy"]) {
  test(`${backend} overlapping prepared/completed returns preserve cargo and a newer reused-ID hull across cold processes`, () => {
    const env = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
    delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
    const worker = path.join(__dirname, "fixtures/livingSafeReturnInterleavingWorker.js");
    const deadline = performance.now() + 165000;
    for (const stage of ["prepare", "cold-live", "cold-complete", "replay"]) {
      const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, backend, stage], {
        env, encoding: "utf8", timeout: Math.max(1, Math.floor(deadline - performance.now())), maxBuffer: 256 * 1024,
      });
      process.stdout.write(`SAFE-RETURN-OVERLAP=${backend}:${stage} exit=${result.status}\n${result.stdout || ""}`);
      if (result.stderr) process.stderr.write(result.stderr);
      assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
    }
  });
}

for (const backend of ["faction", "legacy"]) for (const scenario of ["credited", "uncredited"]) {
  test(`${backend} ${scenario} obsolete return reconciles a lost fit and failed cold index read across three processes`, () => {
    const env = { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" };
    delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
    const worker = path.join(__dirname, "fixtures/livingSafeReturnLossWorker.js");
    const deadline = performance.now() + 165000;
    for (const stage of ["prepare", "cold-retry", "replay"]) {
      const result = spawnSync(process.execPath, ["--max-old-space-size=512", worker, backend, scenario, stage], {
        env, encoding: "utf8", timeout: Math.max(1, Math.floor(deadline - performance.now())), maxBuffer: 256 * 1024,
      });
      process.stdout.write(`SAFE-RETURN-LOSS=${backend}:${scenario}:${stage} exit=${result.status}\n${result.stdout || ""}`);
      if (result.stderr) process.stderr.write(result.stderr);
      assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
    }
  });
}
