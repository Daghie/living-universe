"use strict";

require("./helpers/testEnv")();

// Playtest 15 Dec item 11 (1.0 blocker, DIAG-op13-live2): V, /lucommand, the Neocom button and "Show in LU Command"
// all land in the layer's DoEnterZoom, which refused on the 2D (abstract) star map with a game-log line only. Now
// the layer switches the map to 3D itself through the map's own switch, and when the map cannot be switched it
// shows the reason ON SCREEN, naming the button (and still logs it). A 3D map opens at once and is never asked.
// The probe (helpers/luCommand/zoom_enter_probe.py) runs DoEnterZoom against a stand-in star map; the real map's
// switch name is INFERRED (the client source is not in the repo), so every name the layer tries is a row.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const PROBE = path.join(__dirname, "helpers", "luCommand", "zoom_enter_probe.py");

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

function enter(map, method) {
  const args = ["-I", PROBE, CLIENT, "--map", map].concat(method ? ["--method", method] : []);
  const run = spawnSync(python, args, { encoding: "utf8", timeout: 120000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

test("a 3D map opens the zoom view at once: not asked to switch, nothing said", { skip }, () => {
  const result = enter("3d");
  assert.equal(result.opened, true);
  assert.deepEqual(result.asked, []);
  assert.deepEqual(result.said, []);
  assert.deepEqual(result.screen, []);
});

for (const [method, args] of [["SetAbstractMode", [false]], ["SetAbstractModeActive", [false]], ["ToggleAbstractMode", []]]) {
  test(`a 2D map is switched to 3D by itself (${method}) and the zoom view opens, no refusal`, { skip }, () => {
    const result = enter("switchable", method);
    assert.deepEqual(result.asked, [args], "the map's own switch is called once");
    assert.equal(result.abstract_after, false);
    assert.equal(result.opened, true);
    assert.deepEqual(result.said, []);
    assert.deepEqual(result.screen, []);
  });
}

for (const [map, why] of [["switch-fails", "the map has a switch that does not take"], ["stuck", "the map has no switch the layer knows"]]) {
  test(`2D map and ${why}: the reason is ON SCREEN with the exact button, the zoom view stays closed`, { skip }, () => {
    const result = enter(map);
    assert.equal(result.opened, false);
    assert.equal(result.screen.length, 1, "one on-screen message");
    const text = result.screen[0][1].info;
    assert.match(text, /3D/);
    assert.match(text, /2D\/3D switch at the bottom right of the star map/);
    assert.match(text, /press V \(or Show in LU Command\) again/);
    assert.deepEqual(result.said, [text], "the same line is still logged");
  });
}
