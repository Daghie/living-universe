"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkWorldData();

test("staging and active saved friendly encounters cancel on a cold SQLite restart and stay cancelled after another restart", {
  skip: reference.available ? false : reference.reason,
}, t => {
  const fixture = path.join(__dirname, "fixtures/livingConflictOwnFactionRestart.js");
  // The parent never opens this store. A child creates it through the normal
  // attestation helper, then only subsequent cold children reuse its path.
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1", EVEJS_TEST_STORE_ISOLATED: "0" };
  delete env.EVEJS_TEST_STORE_ROOT;
  delete env.EVEJS_GAMESTORE_DATA_DIR;
  t.after(() => { if (env.EVEJS_TEST_STORE_ROOT) fs.rmSync(env.EVEJS_TEST_STORE_ROOT, { recursive: true, force: true }); });
  for (const phase of ["seed", "restart", "check"]) {
    const result = spawnSync(process.execPath, ["--max-old-space-size=1536", fixture, phase],
      { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.error, undefined, `${phase}: ${result.error}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.status, 0, `${phase}: ${result.stdout}\n${result.stderr}`);
    const receipt = JSON.parse(result.stdout.trim().split("\n").findLast(line => line.startsWith("{")));
    assert.equal(receipt.population, 1000);
    if (phase !== "seed") { assert.equal(receipt.cancelled, 2); assert.equal(receipt.losses, 0); }
    else {
      env.EVEJS_TEST_STORE_ISOLATED = "1";
      env.EVEJS_TEST_STORE_ROOT = receipt.storeRoot;
      env.EVEJS_GAMESTORE_DATA_DIR = receipt.dataDir;
    }
  }
});
