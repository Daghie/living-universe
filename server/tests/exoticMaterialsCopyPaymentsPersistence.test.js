"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const path = require("node:path");

test("lost copying-payment reply, cold completion and another cold replay charge once and create one 10-run copy", () => {
  const evidence = [];
  for (const stage of ["prepare", "restart", "replay"]) {
    const result = spawnSync(process.execPath, ["--max-old-space-size=768",
      path.join(__dirname, "fixtures/exoticMaterialsCopyPaymentWorker.cjs"), stage], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, `${stage}: ${result.error || ""}\n${result.stdout}\n${result.stderr}`);
    evidence.push(JSON.parse(result.stdout.match(/COPY_PAYMENT=(.+)/)[1]));
  }
  assert.deepEqual(evidence.map(row => [row.cashISK, row.copies, row.copyRuns]), [[863, 0, 0], [863, 1, 10], [863, 1, 10]]);
  assert.deepEqual(evidence[1].receipt, evidence[0].receipt);
  assert.deepEqual(evidence[2].receipt, evidence[0].receipt);
});
