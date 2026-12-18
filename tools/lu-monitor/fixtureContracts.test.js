"use strict";
/**
 * #218: the contract fixture generator exercises every step it claims to, instead of printing "skipped" and
 * succeeding with a thinner fixture. The legacy individual hauler must end with a settled delivery.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/fixtureContracts.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("the contract fixture skips no step, and its legacy hauler has one settled delivery", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fixture-contracts-"));
  const output = path.join(dir, "table.json");
  try {
    // The generator is a one-off script, not a test: it must not inherit this node:test process's marker, or the game
    // store refuses to load ("unisolated node:test process"). It opens no store and no database.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NODE_TEST")));
    const run = spawnSync(process.execPath, [path.join(__dirname, "fixture_contracts.js"), output],
      { encoding: "utf8", timeout: 120_000, env });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /skipped/, `the generator skipped a step:\n${run.stderr}`);
    const table = JSON.parse(fs.readFileSync(output, "utf8"));
    const contracts = Object.values(table.contracts);
    assert.equal(contracts.length, 5);
    const hauler = contracts.find((contract) => contract.role === "hauler");
    assert.ok(hauler, "the legacy individual hauler is in the fixture");
    assert.equal(hauler.statistics.tripsCompleted, 1);
    assert.equal(hauler.statistics.cargoHauledM3, 8200);
    assert.equal(hauler.lastSettledHaulManifestID, "fixture-haul-1");
    assert.equal(hauler.cargoStatus, "delivered");
    assert.equal(hauler.order, "haul_operation", "the order given after the delivery stands");
    assert.ok(hauler.lastDeliveryAtMs > 0 && hauler.lastDeliveryStationID > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
