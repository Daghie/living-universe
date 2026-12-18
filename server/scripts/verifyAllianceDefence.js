"use strict";

// Run only inside verify-isolated's disposable installation. The world test
// creates its own attested scratch store and requires every case to execute.
const path = require("path");
const { spawnSync } = require("node:child_process");
const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
  path.join(__dirname, "../tests/allianceDefence.test.js"),
  path.join(__dirname, "../tests/allianceDefenceWorld.test.js")], {
  env: { ...process.env, EVEJS_TEST_WORLD: "1" }, encoding: "utf8", timeout: 90000,
});
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
if (result.error || result.status !== 0 || !/^# skipped 0\s*$/m.test(result.stdout || "")) {
  console.error(result.error?.message || "Alliance defence verification requires passing tests with no skips");
  process.exitCode = 1;
}
