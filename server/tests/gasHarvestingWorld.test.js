"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;

// The coordinator holds no loaded world. Sequential subprocesses own and close
// the store, keeping restart evidence inside the same fixed world-job caps.
test("real whole-wing gas travel, finite depletion and station custody survive separate processes exactly once", { skip }, () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  const fixture = path.join(isolation.storeRoot, "gas-harvest-restart.json");
  function run(script, mode, marker) {
    const out = execFileSync(process.execPath, ["--max-old-space-size=1536",
      path.join(__dirname, "fixtures", script), fixture, mode],
    { env: { ...process.env }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.doesNotMatch(out, /\bERROR\b/);
    const line = out.split("\n").find(row => row.startsWith(marker));
    assert.ok(line, out);
    console.log(`GAS_WORLD_STAGE=${mode} ${line}`);
    for (const row of out.split("\n")) if (/GAS_RECIPE_AUDIT=|WARN/.test(row)) console.log(row);
    return JSON.parse(line.slice(marker.length));
  }
  run("gasHarvestingSetup.cjs", "setup", "GAS_HARVEST_SETUP=");
  const restart = mode => run("gasHarvestingRestart.cjs", mode, "GAS_HARVEST_RESTART=");
  const recovered = restart("recover"); assert.equal(recovered.held, 1); assert.equal(recovered.remaining, 1);
  assert.equal(recovered.pilotReceipt, false); assert.equal(recovered.ready, 0);
  const held = restart("held"); assert.equal(held.held, 1); assert.equal(held.remaining, 1);
  assert.equal(held.ready, 0, "held tasks extract and credit no gas before their saved deadline");
  const delivered = restart("deliver"); assert.equal(delivered.remaining, 0);
  assert.equal(delivered.ready, 2); assert.equal(delivered.deposits, 1);
  assert.equal(delivered.lifecycle, "completed"); assert.equal(delivered.cooldownMs, 86_400_000);
  assert.equal(delivered.held, 0); assert.deepEqual(delivered.fits, ["ore", "ore"], JSON.stringify(delivered));
  const replay = restart("replay"); assert.equal(replay.ready, 2); assert.equal(replay.deposits, 1);
  assert.equal(replay.remaining, 0); assert.equal(replay.pilotReceipt, false);
});
