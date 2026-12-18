"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkWorldData();
const skip = reference.available ? referenceData.requireTables(["industryBlueprints"]) : reference.reason;
const worker = path.join(__dirname, "fixtures/factionStartingSalvageConservationWorker.js");
const timeout = Number(process.execArgv.find(arg => arg.startsWith("--test-timeout="))?.split("=")[1]) || 170000;
let deadline;

function run(action) {
  const remaining = Math.floor(deadline - performance.now());
  assert.ok(remaining > 0, "salvage conservation fixture exhausted its lane budget");
  const result = spawnSync(process.execPath, ["--max-old-space-size=1536", worker, action], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8", timeout: remaining, maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${action}\n${result.stdout}\n${result.stderr}`);
  const receipt = result.stdout.match(/^RESULT=(.+)$/m);
  assert.ok(receipt, `${action} did not emit its conservation receipt`);
  return JSON.parse(receipt[1]);
}

for (const mode of ["creation", "existing-world"]) {
  test(`${mode} salvage sources reconcile through rig builds, activity pruning and two cold restarts`, { skip }, () => {
    deadline = performance.now() + timeout - 5000;
    if (mode === "existing-world") assert.equal(run("seed-old").salvageGranted, 0);
    const first = run(mode === "creation" ? "creation" : "upgrade");
    assert.equal(first.salvageGranted, 2700000);
    assert.equal(first.sourceOperations, 18);
    assert.equal(first.permanentBills, 9);
    assert.equal(first.rigsBuilt, 2);
    assert.equal(first.salvageActivityReceipts, 0);
    assert.equal(first.mode, mode);
    for (let index = 0; index < 2; index++) {
      const restarted = run("restart");
      assert.equal(restarted.salvageGranted, 0);
      assert.equal(restarted.mode, mode);
      assert.equal(restarted.sourceOperations, 18);
      assert.equal(restarted.salvageActivityReceipts, 0);
      assert.deepEqual(restarted.conservation, first.conservation);
    }
  });
}
