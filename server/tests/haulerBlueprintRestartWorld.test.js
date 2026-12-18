"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("changed hauler blueprint lists preserve a legacy empire's originals through cold restart", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const env = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
    "EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  const receipt = path.join(isolation.storeRoot, "hauler-blueprint-restart.json");
  for (const stage of ["warm", "cold"]) {
    const child = require("node:child_process").spawnSync(process.execPath, ["--max-old-space-size=1024",
      path.join(__dirname, "helpers/haulerBlueprintRestart.js"), stage, receipt], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(child.status, 0, JSON.stringify({ stage, signal: child.signal,
      error: child.error?.message, stdout: child.stdout, stderr: child.stderr }));
    assert.match(child.stdout, new RegExp("HAULER_BLUEPRINT_" + stage.toUpperCase() + "_OK"));
  }
});
