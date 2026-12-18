"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const cp = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

function runFixture(scriptBodies, timeoutSeconds, inheritedEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "port-reporting-"));
  const install = path.join(root, "install");
  const runner = path.join(install, "tools");
  const scripts = path.join(install, "server/scripts");
  fs.mkdirSync(runner, { recursive: true }); fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(root, ".evejs-port-install.json"), JSON.stringify({ kind: "evejs-port-run-v1" }));
  for (const name of ["run-verify.js", "classify-verify.js", "isolated-paths.js", "isolated-network.js", "isolated-filesystem.js", "win-temp-cleanup-shim.js"]) fs.copyFileSync(path.resolve(__dirname, "../../tools/xeve-port", name), path.join(runner, name));
  fs.writeFileSync(path.join(runner, "paths.js"), `module.exports = { TREE: ${JSON.stringify(install)}, PATCHES: ${JSON.stringify(root)} };`);
  const names = Object.keys(scriptBodies);
  fs.writeFileSync(path.join(root, "modules.json"), JSON.stringify({ modules: { fixture: { verify: names.map((n) => `server/scripts/${n}`) } } }));
  for (const [name, body] of Object.entries(scriptBodies)) fs.writeFileSync(path.join(scripts, name), body);
  const result = cp.spawnSync(process.execPath, [path.join(runner, "run-verify.js"), "--timeout", String(timeoutSeconds), "--junit", path.join(root, "junit.xml")], { env: { ...process.env, ...inheritedEnv, EVEJS_VERIFY_ROOT: root, EVEJS_VERIFY_PORTS: "49151,49152" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");
  const records = JSON.parse(fs.readFileSync(path.join(runner, "verify-run.json"), "utf8"));
  return { root, result, records, read, cleanup: () => fs.rmSync(root, { recursive: true }) };
}

test("runner preserves full logs, classifications and incomplete JUnit across a timeout", () => {
  const run = runFixture({
    "verifyA.js": "console.log('x'.repeat(9000)); console.error('stderr fixture');",
    "verifyB.js": "throw new Error('fixture failure');",
    "verifyC.js": "setInterval(() => {}, 1000);",
  }, 2);
  try {
    assert.equal(run.result.status, 1, run.result.stderr);
    assert.deepEqual(run.records.map((r) => r.status), ["PASS", "FAIL", "TIMEOUT"]);
    assert.equal(run.records[1].classification, "PORT");
    assert.equal(run.read("logs/scripts/verifyA.js.log"), 'x'.repeat(9000) + '\nstderr fixture\n');
    assert.match(run.read("junit.xml"), /TIMEOUT/);
  } finally { run.cleanup(); }
});

test("scripts get a world lease well inside the per-script timeout", () => {
  const run = runFixture({
    "verifyLease.js": "if (process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS !== '30000') throw new Error('lease ' + process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS);",
  }, 5);
  try {
    assert.deepEqual(run.records.map((r) => r.status), ["PASS"], run.result.stdout);
  } finally { run.cleanup(); }
});

test("the isolated runner supplies a fresh owned snapshot parent and keeps Alliance AI in snapshot mode", () => {
  const run = runFixture({
    "verifySnapshot.js": `
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const path = require("node:path");
      const parent = process.env.EVEJS_SNAPSHOT_DIR;
      assert.equal(path.dirname(fs.realpathSync(parent)), fs.realpathSync(path.join(process.env.EVEJS_VERIFY_ROOT, "tmp")));
      assert.match(path.basename(parent), /^snapshots-/);
      assert.deepEqual(fs.readdirSync(parent), []);
      assert.equal(process.env.ALLIANCE_AI_VERIFY_LIVE, "0");
    `,
  }, 5, { EVEJS_SNAPSHOT_DIR: os.tmpdir(), ALLIANCE_AI_VERIFY_LIVE: "1" });
  try {
    assert.deepEqual(run.records.map((r) => r.status), ["PASS"], run.records[0].out);
  } finally { run.cleanup(); }
});

test("three timeouts in a row stop the run and leave the rest reported as never run", () => {
  const hang = "setInterval(() => {}, 1000);";
  const run = runFixture({
    "verifyA.js": "",
    "verifyB.js": hang,
    "verifyC.js": hang,
    "verifyD.js": hang,
    "verifyE.js": "",
  }, 1);
  try {
    assert.equal(run.result.status, 1);
    assert.deepEqual(run.records.map((r) => r.status), ["PASS", "TIMEOUT", "TIMEOUT", "TIMEOUT"]);
    assert.match(run.result.stdout, /ABORT {3}3 scripts in a row timed out, starting with verifyB\.js/);
    assert.match(run.result.stdout, /INCOMPLETE - the run stopped after 4 of 5 scripts/);
    assert.match(run.read("junit.xml"), /name="verifyE\.js"[^>]*>\s*<skipped/);
  } finally { run.cleanup(); }
});

test("isolated verification echoes each script result from the verify log", () => {
  const { echoVerifyProgress } = require("../../tools/xeve-port/verify-isolated");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-progress-"));
  const log = path.join(dir, "verify.log");
  const printed = [];
  const original = console.log;
  console.log = (line) => printed.push(line);
  try {
    const progress = echoVerifyProgress(log, 60_000);
    fs.writeFileSync(log, "Running 3 verify scripts\r\nPASS      120ms  verifyA.js\nscript chatter\nTIMEOUT 120000ms  verifyB.js\nFAIL");
    progress.stop();
    fs.appendFileSync(log, "      9ms  verifyC.js\n");
    progress.stop();
  } finally {
    console.log = original;
    fs.rmSync(dir, { recursive: true });
  }
  assert.deepEqual(printed, [
    "  PASS      120ms  verifyA.js",
    "  TIMEOUT 120000ms  verifyB.js",
    "  FAIL      9ms  verifyC.js",
  ]);
});
