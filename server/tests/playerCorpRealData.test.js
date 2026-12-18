"use strict";

require("./helpers/testEnv")();

// Against a real eve.js tree (EVEJS_REPO_ROOT, e.g. D:\evet-gridcheck): every
// game module the mod uses is present, a sample corp's saved names build a
// ladder step, and every Magic 14 skill resolves. Runs scripts/checkTree.js in a child
// process, because eve.js's gameStore refuses to open inside node:test.
// Without EVEJS_REPO_ROOT this skips.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = process.env.EVEJS_REPO_ROOT;
// A root that is not this tree fails the file (see helpers/ownTreeRoot.js), never skips.
require("./helpers/ownTreeRoot").assertOwnTreeRoot(root);
const hasTree = Boolean(root && fs.existsSync(path.join(root, "server", "src", "config")));

const coreLoader = hasTree ? path.join(root, "mods", "luFleetCore", "loader.js") : null;
const hasCore = Boolean(coreLoader && fs.existsSync(coreLoader));

// checkTree.js reads item types and dogma from the scratch store this process
// owns (EVEJS_GAMESTORE_DATA_DIR, inherited by the child). Link the read-only
// static reference tables into it. With EVEJS_REPO_ROOT set and no reference
// data this fails (the test below asserts it); it never skips.
const reference = hasTree ? require("./helpers/referenceData").linkReferenceData() : null;
function assertReference() {
  assert.ok(reference && reference.available, `reference data missing: ${reference && (reference.reason || reference.failure)}`);
}

test("the fleet supervisor and its engine domains load with luFleetCore", { skip: hasCore ? false : "no mods/luFleetCore in EVEJS_REPO_ROOT" }, () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
  const output = execFileSync(process.execPath, ["-r", coreLoader, path.join(__dirname, "..", "scripts", "checkCombat.js"), root], {
    env, encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  const line = output.trim().split(/\r?\n/).filter((text) => text.startsWith("{")).pop();
  const result = JSON.parse(line);
  assert.deepEqual(result.missing, []);
  for (const name of ["buildFleetRecord", "ensureFleetLeader", "enterForming", "superviseFleet"]) {
    assert.ok(result.external.includes(name), name);
  }
});

test("the mod resolves against a real eve.js tree", { skip: hasTree ? false : "EVEJS_REPO_ROOT not set" }, () => {
  assertReference();
  const env = { ...process.env };
  // Not a test-runner child: the script must look like an ordinary process.
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
  const output = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "checkTree.js"), root], {
    env, encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  const line = output.trim().split(/\r?\n/).filter((text) => text.startsWith("{")).pop();
  const result = JSON.parse(line);
  assert.deepEqual(result.probe, [], "every game module and symbol present");
  assert.equal(result.available, true, "ladders available");
  // The sample corp's Miner 1 Venture is a step with its fit; no other
  // occupation has a step.
  assert.deepEqual(result.ladders.miner.map((rung) => [rung.rungID, rung.closed]), [["miner_1", null]]);
  assert.ok(result.ladders.miner[0].hullTypeID > 0, "Venture resolves");
  assert.ok(result.ladders.miner[0].modules > 0, "Miner I fitted");
  // Hull, module and the All 1 + Miner 1 plans' skills.
  assert.ok(result.ladders.miner[0].requirements >= 16, "plan and fit skills");
  for (const career of ["combat", "logistics", "explorer", "industrialist"]) assert.deepEqual(result.ladders[career], [], career);
  assert.ok(result.magic14.every((typeID) => typeID > 0), "every Magic 14 skill resolves");
  assert.deepEqual(result.unresolved, []);
});

test("a Kryos's special holds grow with Gallente Hauler against a real eve.js tree", { skip: hasTree ? false : "EVEJS_REPO_ROOT not set" }, () => {
  assertReference();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
  const output = execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "checkTree.js"), root], {
    env, encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  const line = output.trim().split(/\r?\n/).filter((text) => text.startsWith("{")).pop();
  const { kryos } = JSON.parse(line);
  assert.ok(kryos.hullTypeID > 0, "Kryos resolves");
  assert.equal(kryos.level0.mineral, 50000);
  assert.equal(kryos.level0.ice, 30000);
  assert.equal(kryos.level5.mineral, 75000);
  assert.equal(kryos.level5.ice, 45000);
});

test("idle mining mines and idle manufacturing has recipes against a real eve.js tree", { skip: hasCore ? false : "no mods/luFleetCore in EVEJS_REPO_ROOT" }, () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
  const output = execFileSync(process.execPath, ["-r", coreLoader, path.join(__dirname, "..", "scripts", "checkIdle.js"), root], {
    env, encoding: "utf8", timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  const line = output.trim().split(/\r?\n/).filter((text) => text.startsWith("{")).pop();
  const result = JSON.parse(line);
  for (const hull of ["venture", "retriever", "covetor", "hulk"]) {
    const plan = result.mining[hull];
    assert.equal(plan.success, true, `${hull}: ${plan.errorMsg}`);
    assert.ok(plan.cyclesRun > 0 && plan.units > 0, `${hull} mined`);
    assert.ok(plan.volumeM3 <= plan.capacityM3, `${hull} within its hold`);
  }
  assert.ok(result.manufacturing.buildable > 100, "SDE blueprints in minerals");
  for (const list of result.manufacturing.shortlist) assert.ok(list.length > 0, "every rung has a profitable job");
});
