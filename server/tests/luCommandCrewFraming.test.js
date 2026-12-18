"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("LU Command frames the crew's grid and tracks selected fleet members", (t) => {
  const python = ["python3", "python"].find((command) => {
    const result = spawnSync(command, ["--version"], { windowsHide: true, encoding: "utf8" });
    return result.status === 0 && /^Python 3\./.test(result.stdout || result.stderr);
  });
  if (!python) return t.skip("no Python 3 interpreter");
  const result = spawnSync(python, [
    "-I", path.join(__dirname, "helpers", "luCommand", "zoom_navigation.py"),
    path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "zoomView.py"),
  ], { windowsHide: true, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, String(result.error || result.stderr));
  assert.equal(JSON.parse(result.stdout).length, 9);
});
