"use strict";
const path = require("path");
const { spawnSync } = require("child_process");

// Run the integrated scenario against this isolated installation's generated
// reference tables. Each test creates its own attested disposable state.
const result = spawnSync(process.execPath, ["--env-file=tests/world.env", "--test",
  "tests/lowsecConflictZoneWorld.test.js",
  "tests/lowsecExpeditionsWorld.test.js"], {
  cwd: path.join(__dirname, ".."), stdio: "inherit", windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status == null ? 1 : result.status;
