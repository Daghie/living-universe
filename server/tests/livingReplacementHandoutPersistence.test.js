"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), cp = require("node:child_process");
const world = require("./helpers/referenceData").linkWorldData();

test("cold SQLite restarts recover an interrupted handout, reopen one demand, and never credit or order twice", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, () => {
  const receipt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "replacement-handout-restart-")), "receipt.json");
  const env = { ...process.env };
  for (const key of ["NODE_TEST_CONTEXT", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE",
    "EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[key];
  for (const stage of ["issue", "reopen", "restock", "replay"]) {
    const output = cp.execFileSync(process.execPath, ["--max-old-space-size=1536",
      path.join(__dirname, "helpers/replacementHandoutRestart.js"), stage, receipt], { env, encoding: "utf8" });
    assert.match(output, new RegExp("REPLACEMENT_HANDOUT_" + stage.toUpperCase() + "_OK"));
  }
});
