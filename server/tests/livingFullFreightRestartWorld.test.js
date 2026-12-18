"use strict";
const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkWorldData();
// Peak child heap after GC: 1155.7 MiB (2026-11-10); 25% headroom, rounded to 256 MiB.
const FREIGHT_CHILD_HEAP_MB = 1536;

test("a full single-hull load survives a cold mid-trip restart and delivers once", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const env = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
    "EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  const receipt = path.join(isolation.storeRoot, "full-freight-restart.json");
  for (const stage of ["warm", "cold"]) {
    const child = require("node:child_process").spawnSync(process.execPath, [`--max-old-space-size=${FREIGHT_CHILD_HEAP_MB}`,
      path.join(__dirname, "helpers/fullFreightRestart.js"), stage, receipt],
    { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(child.status, 0, JSON.stringify({ stage, signal: child.signal,
      error: child.error?.message, stdout: child.stdout, stderr: child.stderr }));
    assert.match(child.stdout, new RegExp("FULL_FREIGHT_" + stage.toUpperCase() + "_OK"));
  }
});

test("a load split between fleet hangar and cargo survives a cold restart and delivers once", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const env = { ...process.env, FREIGHT_RESTART_BAYS: "1" };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
    "EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  const receipt = path.join(isolation.storeRoot, "split-bays-restart.json");
  for (const stage of ["warm", "cold"]) {
    const child = require("node:child_process").spawnSync(process.execPath, [`--max-old-space-size=${FREIGHT_CHILD_HEAP_MB}`,
      path.join(__dirname, "helpers/fullFreightRestart.js"), stage, receipt], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(child.status, 0, JSON.stringify({ stage, signal: child.signal,
      error: child.error?.message, stdout: child.stdout, stderr: child.stderr }));
    assert.match(child.stdout, new RegExp("FULL_FREIGHT_" + stage.toUpperCase() + "_OK"));
  }
});
