"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const MARKER = "INTERRUPT probe: mutation executed";
const child = source => spawnSync(process.execPath, ["-e", source], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });

test("a worker that kills itself after its marker counts as stopped there", () => {
  const killed = child(`console.log(${JSON.stringify(MARKER)}); console.log('EVIDENCE {}');` +
    "process.kill(process.pid, 'SIGKILL')");
  assert.equal(stoppedByHardKill(killed, MARKER), true);
});

test("a worker that throws, exits or never reaches its marker does not", () => {
  assert.equal(stoppedByHardKill(child(`console.log(${JSON.stringify(MARKER)}); throw new Error('late')`), MARKER), false);
  assert.equal(stoppedByHardKill(child(`console.log(${JSON.stringify(MARKER)}); process.exit(0)`), MARKER), false);
  assert.equal(stoppedByHardKill(child("process.kill(process.pid, 'SIGKILL')"), MARKER), false);
  assert.equal(stoppedByHardKill(child(`console.log(${JSON.stringify(MARKER)}); console.log('done');` +
    "process.kill(process.pid, 'SIGKILL')"), MARKER), process.platform !== "win32",
  "on Windows only EVIDENCE lines may follow the marker");
});
