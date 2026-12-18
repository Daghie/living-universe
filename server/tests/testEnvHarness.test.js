"use strict";

require("./helpers/testEnv")();

// The harness that replaced the hand-copied preamble, checked against the two
// things the preamble could not enforce.
//
// 58 test files set EVEJS_SPACE_RUNTIME_AUTOSTART, 53 set
// EVEJS_LIVING_UNIVERSE_ENABLED, 48 EVEJS_SKIP_NPC_STARTUP, and clustering the
// exact text gave 17 distinct orderings of the same four to six statements.
// The ordering among themselves is irrelevant; what matters is that all of them
// precede the first product require, and nothing checked that.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { execFileSync } = require("child_process");

const testEnv = require("./helpers/testEnv");

const TESTS_DIR = __dirname;

// Each case runs in its own process, because the thing under test is what has
// already been required — which cannot be undone inside one process.
//
// The environment is scrubbed of this process's own isolation, or the child
// inherits it and `setupIsolatedGameStore` reuses it rather than doing the thing
// under test. That reuse is correct behaviour — a worker should not build a
// second scratch store — it is just not what these cases are about.
function runInFreshProcess(body) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("EVEJS_")) delete env[key];
  }
  try {
    const output = execFileSync(process.execPath, ["-e", body], {
      cwd: path.join(TESTS_DIR, "..", ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    return { ok: true, output };
  } catch (error) {
    return { ok: false, output: `${error.stdout || ""}${error.stderr || ""}` };
  }
}

const HELPER = JSON.stringify(path.join(TESTS_DIR, "helpers", "testEnv.js"));
const PRODUCT = JSON.stringify(
  path.join(TESTS_DIR, "..", "src", "space", "npc", "ambientTraffic", "livingDeterminism.js"),
);

test("every gate is off unless the caller asks for it", () => {
  // Off-by-default is the point. A test that wants a subsystem live says so, so
  // a file that says nothing cannot accidentally boot the world.
  for (const [gate, [variable, offValue]] of Object.entries(testEnv.GATES)) {
    assert.strictEqual(
      process.env[variable], offValue,
      `${gate} (${variable}) should default to "${offValue}"`,
    );
  }
});

// Retired rather than removed: nothing under `server/src` reads it, and this
// asserts only that setting it stays harmless for the scripts that still do.
test("the legacy runtime gate remains accepted for existing callers", () => {
  assert.strictEqual(process.env.EVEJS_SPACE_RUNTIME_AUTOSTART, "0");
});

test("a gate the caller asks for is turned on", () => {
  const result = runInFreshProcess(
    `require(${HELPER})({ livingUniverse: true });` +
    "console.log(process.env.EVEJS_LIVING_UNIVERSE_ENABLED," +
    " process.env.EVEJS_LIVING_ECONOMY_ENABLED);",
  );
  assert.ok(result.ok, result.output);
  assert.match(result.output, /true false/);
});

test("being required after a product module is an error, not a silent no-op", () => {
  // This is the case the copy-pasted preamble could never catch. Getting the
  // order wrong produced a test passing against a live gate, and nothing said so.
  const result = runInFreshProcess(
    `require(${PRODUCT}); require(${HELPER})();`,
  );
  assert.strictEqual(result.ok, false, "requiring it too late should throw");
  assert.match(result.output, /must be required BEFORE any product module/);
  // And it names the module that got in first, which is the fact you need.
  assert.match(result.output, /livingDeterminism\.js/);
});

test("a typo'd gate name is refused rather than defaulted", () => {
  // A misspelled gate is a gate left at its default, which is a test passing for
  // the wrong reason.
  const result = runInFreshProcess(`require(${HELPER})({ livignUniverse: true });`);
  assert.strictEqual(result.ok, false);
  assert.match(result.output, /unknown gate\(s\) livignUniverse/);
  // The message lists what it will accept, so the fix does not need this file.
  assert.match(result.output, /livingUniverse/);
});

test("the game store is isolated into a scratch directory", () => {
  assert.strictEqual(process.env.EVEJS_TEST_STORE_ISOLATED, "1");
  assert.ok(process.env.EVEJS_GAMESTORE_DATA_DIR);
  // Not the tree's real store. That guard is gameStore's, and this is the half
  // that makes it satisfiable.
  assert.ok(
    !path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR)
      .startsWith(path.resolve(TESTS_DIR, "..", "..", "_local")),
    `the scratch store is inside the tree: ${process.env.EVEJS_GAMESTORE_DATA_DIR}`,
  );
});

test("the default telemetry snapshot belongs to the scratch store, even with an inherited output path", () => {
  for (const [inherited, options] of [[false, {}], [true, {}], [true, { runtimePerformanceDir: "  " }]]) {
    const result = runInFreshProcess(`
      const path = require("node:path");
      if (${inherited}) process.env.EVEJS_RUNTIME_PERFORMANCE_DIR = "inherited-output";
      const { storeRoot } = require(${HELPER})(${JSON.stringify(options)});
      const { LATEST_PATH } = require("./server/src/space/runtimePerformanceTelemetry");
      require("node:assert/strict").equal(LATEST_PATH,
        path.join(storeRoot, "runtime-performance", String(process.pid), "latest.json"));
    `);
    assert.ok(result.ok, result.output);
  }
});

test("a test can direct telemetry to its own scratch directory", () => {
  const result = runInFreshProcess(`
    const path = require("node:path");
    const dir = path.join(require("node:os").tmpdir(), "custom-" + process.pid);
    require(${HELPER})({ runtimePerformanceDir: dir });
    const { LATEST_PATH } = require("./server/src/space/runtimePerformanceTelemetry");
    require("node:assert/strict").equal(LATEST_PATH, path.join(dir, "latest.json"));
  `);
  assert.ok(result.ok, result.output);
});

test("a worker reusing its parent's store has its own telemetry", () => {
  execFileSync(process.execPath, ["-e", `
    const { isolation } = require("./helpers/isolatedGameStore");
    const { LATEST_PATH } = require("../src/space/runtimePerformanceTelemetry");
    const check = require("node:assert/strict");
    check.equal(isolation.reused, true);
    check.equal(LATEST_PATH, require("node:path").join(isolation.storeRoot,
      "runtime-performance", String(process.pid), "latest.json"));
  `], { cwd: TESTS_DIR, stdio: "pipe" });
});

test("isolate: false sets the gates and takes no scratch directory", () => {
  // For the pure-unit files that touch no store at all. They still want the
  // gates, and a scratch directory they never write to is the one thing this
  // helper could make worse than the preamble it replaced.
  const result = runInFreshProcess(
    `const r = require(${HELPER})({ isolate: false });` +
    "console.log(String(r), process.env.EVEJS_SPACE_RUNTIME_AUTOSTART," +
    " String(process.env.EVEJS_TEST_STORE_ISOLATED));",
  );
  assert.ok(result.ok, result.output);
  assert.match(result.output, /null 0 undefined/);
});

test("no test file sets a gate by hand any more", () => {
  // The sweep's own guard. One file re-introducing the preamble is one file
  // whose ordering is unchecked again, and it is invisible in review.
  const fs = require("fs");
  const offenders = [];
  for (const name of fs.readdirSync(TESTS_DIR).filter((f) => f.endsWith(".test.js"))) {
    const source = fs.readFileSync(path.join(TESTS_DIR, name), "utf8");
    if (/^process\.env\.EVEJS_\w+\s*=/m.test(source)) offenders.push(name);
  }
  assert.deepStrictEqual(
    offenders, [],
    "these files set an EVEJS_ gate by hand; use require(\"./helpers/testEnv\")({...}) " +
    "instead, and add the gate to helpers/testEnv.js if it is missing",
  );
});
