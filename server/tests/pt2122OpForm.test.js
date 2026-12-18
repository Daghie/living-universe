"use strict";

require("./helpers/testEnv")();

// Owner playtest items 21 + 22 (Mining op form). 21: changing Range right after a pilot-count field
// sent the old counts again (the form redrew from the server's old op), so the counts went back.
// 22: the Belt picker always showed its first belt, and the first belt could not be picked.
// RED on 48c8761f3 (served miner 3 / belt_shown null / no placeholder).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CORP_WINDOW_FILE } = require("../src/_secondary/playerCorporations/luCommandBridge");

const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_op_form_probe.py");
const run = spawnSync("python3", ["-I", PROBE, CORP_WINDOW_FILE], { encoding: "utf8" });
const out = run.status === 0 ? JSON.parse(run.stdout.trim().split("\n").pop()) : null;

test("probe ran with no draw problems", () => {
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.ships_before, [3, 1], "guard: the draft op starts with 3 miners, 1 hauler");
});

test("21: a Range change made before the redraw keeps the changed pilot counts", () => {
  assert.equal(out.slot_calls.length, 2);
  assert.deepEqual(out.slot_calls[0].slots, { hauler: 1, miner: 9 });
  assert.deepEqual(out.slot_calls[1].slots, { hauler: 1, miner: 9 }, "the Range call sends the new count");
  assert.equal(out.slot_calls[1].jumpRange, 6);
  assert.deepEqual(out.served, [["miner", 9], ["hauler", 1], 6], "what the server holds at the end");
});

test("21: the form shows what the player set after the refresh", () => {
  assert.deepEqual(out.ships_after, [9, 1]);
  assert.deepEqual(out.jumps_after, [6]);
});

test("22: the Belt picker shows the picked belt after the redraw and can pick the first belt", () => {
  assert.deepEqual(out.belt_options, ["Pick a belt", "Belt One", "Belt Two"]);
  assert.equal(out.belt_calls.length, 1);
  assert.equal(out.belt_calls[0][1].beltID, 40002, "the pick is sent as the squad order");
  assert.equal(out.belt_shown, "Belt Two");
});
