"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("ice destruction survives separate-process world/stock checkpoint interruptions", () => {
  const worker = path.join(__dirname, "fixtures/knownSpaceIceDestructionWorker.cjs");
  // Run serially inside the caller's resource/pressure wrapper. No server,
  // static-world preload, listener, physical client or played store is used.
  for (const [stage, expected] of [
    ["seed", 0], ["after-casualty", 86], ["after-stock", 87],
    ["settle", 0], ["verify", 0], ["verify", 0],
  ]) {
    const result = spawnSync(process.execPath, ["--max-old-space-size=256", worker, stage], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
      encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
    // Preserve successful child diagnostics too, including optional-table or
    // persistence warnings; a green parent must not hide those receipts.
    process.stdout.write(`ICE-DESTRUCTION-STAGE=${stage} exit=${result.status}\n`);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.equal(result.signal, null, `${stage}: unexpected signal ${result.signal}`);
    assert.equal(result.status, expected, `${stage}: ${result.error || ""}\n${result.stdout}\n${result.stderr}`);
    // settle/verify run every check before exit 0; exit 0 without the DONE line means the checks never ran.
    if (stage === "settle" || stage === "verify") assert.ok(result.stdout.includes(`ICE-STAGE-DONE ${stage}`),
      `${stage}: exited 0 without running its checks (no ICE-STAGE-DONE line)\n${result.stdout}\n${result.stderr}`);
  }
});
