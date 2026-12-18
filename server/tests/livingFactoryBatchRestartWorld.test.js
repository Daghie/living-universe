"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), cp = require("node:child_process");
const { linkWorldData } = require("./helpers/referenceData");

test("a cold saved economy rebuilds exactly the same next-batch bills without migrating its state", t => {
  const world = linkWorldData(); if (!world.available) return t.skip(world.reason);
  const receipt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "factory-batch-restart-")), "receipt.json");
  const env = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
    "EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  for (const stage of ["warm", "cold"]) {
    const output = cp.execFileSync(process.execPath, ["--max-old-space-size=1536",
      path.join(__dirname, "helpers/factoryBatchRestart.js"), stage, receipt], { env, encoding: "utf8" });
    assert.match(output, new RegExp("FACTORY_BATCH_" + stage.toUpperCase() + "_OK"));
  }
});
