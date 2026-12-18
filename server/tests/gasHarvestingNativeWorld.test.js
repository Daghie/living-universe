"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const linked = reference.linkWorldData();

test("a saved Hulk's native gas cycle leaves real wreck cargo; its clone rejoins in a finite Mackinaw after restart", {
  skip: linked.available ? false : linked.reason,
}, () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  const fixture = path.join(isolation.storeRoot, "gas-native-restart.json");
  const run = mode => {
    let out;
    try { out = execFileSync(process.execPath, ["--max-old-space-size=1536",
      path.join(__dirname, "fixtures", "gasHarvestingNative.cjs"), fixture, mode],
    { env: { ...process.env }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS }); }
    catch (error) { if (error.stdout) console.log(error.stdout); throw error; }
    assert.doesNotMatch(out, /\bERROR\b/);
    for (const line of out.split("\n")) if (/GAS_NATIVE_|GAS_RECIPE_AUDIT=|WARN/.test(line)) console.log(line);
    const line = out.split("\n").find(row => row.startsWith("GAS_NATIVE_RESULT="));
    assert.ok(line, out); return JSON.parse(line.slice("GAS_NATIVE_RESULT=".length));
  };
  const loss = run("loss"), restart = run("restart");
  assert.equal(loss.lostHull, "Hulk"); assert.equal(restart.replacementHull, "Mackinaw");
  assert.ok(loss.units > 0); assert.equal(loss.wreckUnits, loss.units);
  assert.equal(restart.losses, 1); assert.equal(restart.rejoinedFit, "gas");
  assert.equal(restart.fit, "ore");
  assert.equal(restart.phase, "complete"); assert.equal(restart.holdUnits, 0);
  assert.ok(restart.newlyHarvested > 0);
  assert.ok(restart.sourceRemaining <= loss.sourceRemaining - restart.newlyHarvested);
  assert.equal(restart.stationReady, restart.newlyHarvested); assert.equal(restart.custodyCount, 1);
  assert.equal(restart.kitGrants, loss.kitGrants);
  // Stock 261108.1 shrinks the cloud as it is harvested: the miner had to move back into reach by
  // itself (real fleet tick + scene movement in the fixture, no teleport), at least once.
  console.log("GAS_NATIVE_MOVEMENT=" + JSON.stringify(restart.movement));
  assert.ok(restart.movement.approaches > 0, JSON.stringify(restart.movement));
});
