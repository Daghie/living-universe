"use strict";

require("./helpers/testEnv")();

// Item 19: the Corp window (where the owner presses Recall) says 'Recall pending: banking ore' while the
// server holds the recall, instead of 'Running ... next ore in'. RED on 7024467236f8 (the field is not read).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CORP_WINDOW_FILE } = require("../src/_secondary/playerCorporations/luCommandBridge");

const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_recall_pending_probe.py");

test("the Corp window's op line says recall pending while the server holds the recall", () => {
  const run = spawnSync("python3", ["-I", PROBE, CORP_WINDOW_FILE], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.match(out.running, /^Running .*next ore in/, "guard: a normal running op is unchanged");
  assert.match(out.pending, /^Recall pending: banking ore \(about /);
  assert.doesNotMatch(out.pending, /next ore in/);
  assert.match(out.pending_no_eta, /^Recall pending: banking ore\./);
});
