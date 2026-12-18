"use strict";

// The split between the fast, world and slow lanes, proved on the lists that decide it.
//
// tools/test-lanes.js moves files out of the fast lane and out of the world lane. A file moved out
// of one and into neither stops running while every lane still says green, so the first case here
// is the one that matters: the three lanes together run every file.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const lanesModule = require(path.join(repoRoot, "tools/test-lanes.js"));
const reporter = require(path.join(repoRoot, "tools/test-lane-reporter.js"));
const {
  RESTART, SLOW, RETRY_LIMIT, testFiles, worldGatedFiles, lanes, retryPlan, retryEnabled,
  recordTimings, readTimings, timingsPath, buildArgs,
} = lanesModule;

test("the fast, world and slow lanes together run every test file", () => {
  const files = testFiles();
  const split = lanes(files);
  const covered = new Set([...split.fast, ...split.world, ...split.slow]);
  assert.deepEqual(files.filter((file) => !covered.has(file)), [], "a file in no lane is a file nothing runs");
  assert.deepEqual(split.missing, [], "RESTART and SLOW may only name files that exist");
  assert.ok(files.length > 100, `${files.length} test files found: that is not this suite`);
});

test("every moved file says why it was moved", () => {
  for (const entry of [...RESTART, ...SLOW]) {
    assert.ok(
      typeof entry.why === "string" && entry.why.length > 20,
      `${entry.file}: say why it left its lane, or it is guesswork to put it back`,
    );
  }
  const names = [...RESTART, ...SLOW].map((entry) => entry.file);
  assert.equal(new Set(names).size, names.length, "a file listed twice is listed for two reasons");
});

test("restart files leave the fast lane for the world lane; slow files leave the world lane", () => {
  const split = lanes(["pure.test.js", "restart.test.js", "world.test.js", "heavy.test.js"], {
    gated: ["world.test.js", "heavy.test.js"],
    restart: [{ file: "restart.test.js", why: "x" }],
    slow: [{ file: "heavy.test.js", why: "x" }],
  });
  assert.deepEqual(split.fast, ["pure.test.js", "world.test.js", "heavy.test.js"]);
  assert.deepEqual(split.world, ["restart.test.js", "world.test.js"]);
  assert.deepEqual(split.slow, ["heavy.test.js"]);
});

test("a file is world-gated by its own gate or a test helper's, not by the helper defining it", () => {
  const testsDir = path.join(os.tmpdir(), "lane-fixture-tests");
  const sources = {
    "direct.test.js": 'const world = require("./helpers/referenceData").linkWorldData();',
    "env.test.js": "test('x', { skip: !process.env.EVEJS_TEST_WORLD }, () => {});",
    "viaHelper.test.js": 'require("./helpers/journey")(1);',
    "referenceOnly.test.js": 'require("./helpers/referenceData").linkReferenceData();',
    "forced.test.js": 'require("./helpers/testEnv")({ testWorld: true });\nrequire("./helpers/referenceData").linkWorldData();',
    "comment.test.js": "// runs with EVEJS_TEST_WORLD=1 in the world lane, but reads nothing",
    "helpers/journey.js": 'module.exports = () => require("./referenceData").linkWorldData();',
    "helpers/referenceData.js": "function linkWorldData() { return process.env.EVEJS_TEST_WORLD; }",
    "helpers/testEnv.js": "const LANE = { testWorld: ['EVEJS_TEST_WORLD', '1'] }; process.env.EVEJS_TEST_WORLD;",
  };
  const read = (file) => {
    const rel = path.relative(testsDir, file).split(path.sep).join("/");
    if (!(rel in sources)) throw new Error(`no fixture ${rel}`);
    return sources[rel];
  };
  const files = Object.keys(sources).filter((name) => name.endsWith(".test.js"));
  assert.deepEqual(worldGatedFiles(files, { testsDir, read }).sort(), ["direct.test.js", "env.test.js", "viaHelper.test.js"]);
});

test("a failed run retries its failed files, unless there are too many or none", () => {
  const rows = (failing) => failing.map((file) => ({ file, fail: 1 })).concat([{ file: "ok.test.js", fail: 0 }]);
  assert.deepEqual(retryPlan(rows(["b.test.js", "a.test.js"]), 1).files, ["a.test.js", "b.test.js"]);
  assert.deepEqual(retryPlan(rows(["a.test.js"]), 0).files, [], "a green run retries nothing");
  assert.deepEqual(retryPlan(rows(["a.test.js"]), 1, { retry: false }).files, []);
  assert.deepEqual(retryPlan(rows([]), 1).files, [], "a run that failed outside any file has nothing to retry");
  const many = Array.from({ length: RETRY_LIMIT + 1 }, (_, index) => `f${index}.test.js`);
  const plan = retryPlan(rows(many), 1);
  assert.deepEqual(plan.files, []);
  assert.match(plan.reason, /more than a flake/);
});

test("retry is on unless --no-retry or TEST_LANE_RETRY=0 says otherwise", () => {
  assert.equal(retryEnabled({}, []), true);
  assert.equal(retryEnabled({ TEST_LANE_RETRY: "0" }, []), false);
  assert.equal(retryEnabled({}, ["--no-retry"]), false);
});

test("the reporter times each file whole and marks one that failed, wherever its cases were declared", async () => {
  // The event shapes node 24 emits under --test-isolation=process: one test per file, named by its
  // path, whose test:complete carries the file's wall time and `passed`.
  const a = "C:\\x\\tests\\a.test.js";
  const b = "C:\\x\\tests\\b.test.js";
  const stub = "C:\\x\\tests\\stub.test.js";
  async function* events() {
    yield { type: "test:pass", data: { nesting: 0, file: a, name: "one", details: { duration_ms: 10 } } };
    yield { type: "test:pass", data: { nesting: 1, file: a, name: "inner", details: { duration_ms: 99 } } };
    yield { type: "test:pass", data: { nesting: 0, file: a, name: "two", skip: "world lane off", details: { duration_ms: 1 } } };
    yield { type: "test:complete", data: { nesting: 0, file: a, name: "tests\\a.test.js", details: { duration_ms: 400, passed: true } } };
    yield { type: "test:fail", data: { nesting: 0, file: b, name: "tests\\b.test.js", details: { duration_ms: 46 } } };
    yield { type: "test:complete", data: { nesting: 0, file: b, name: "tests\\b.test.js", details: { duration_ms: 46, passed: false } } };
    yield { type: "test:fail", data: { nesting: 0, file: "C:\\x\\tests\\helpers\\journey.js", name: "shared case", details: { duration_ms: 9 } } };
    yield { type: "test:complete", data: { nesting: 0, file: stub, name: "tests\\stub.test.js", details: { duration_ms: 900, passed: false } } };
    yield { type: "test:diagnostic", data: { message: "ignored" } };
  }
  let output = "";
  for await (const chunk of reporter(events())) output += chunk;
  const rows = JSON.parse(output).rows;
  assert.deepEqual(rows, [
    { file: "a.test.js", ms: 400, failed: false, pass: 1, fail: 0, skipped: 1, skipReasons: ["world lane off"] },
    { file: "b.test.js", ms: 46, failed: true, pass: 0, fail: 0, skipped: 0, skipReasons: [] },
    { file: "stub.test.js", ms: 900, failed: true, pass: 0, fail: 0, skipped: 0, skipReasons: [] },
  ]);
  assert.deepEqual(retryPlan(rows, 1).files, ["b.test.js", "stub.test.js"], "a file whose case lives in a helper is still retried");
});

test("recorded timings merge into what the lane recorded before, and order the next run", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-timings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  recordTimings("fast", [{ file: "a.test.js", ms: 100 }, { file: "b.test.js", ms: 50 }], dir);
  recordTimings("fast", [{ file: "b.test.js", ms: 900 }], dir);
  const timings = readTimings(timingsPath("fast", dir));
  assert.equal(timings.get("a.test.js"), 100, "a file this run did not touch keeps its time");
  assert.equal(timings.get("b.test.js"), 900, "a file this run measured takes the new time");
  assert.deepEqual(readTimings(path.join(dir, "absent.json")), new Map(), "no file is unmeasured, not an error");
});

test("the reporter is added beside spec, so the run's own output does not change", () => {
  const args = buildArgs(["a.test.js"], { envFile: "tests/quiet.env", extraArgs: ["--x"], destination: "out.json" });
  assert.equal(args[0], "--env-file=tests/quiet.env");
  assert.ok(args.includes("--test-reporter=spec"));
  assert.ok(args.some((arg) => arg.startsWith("--test-reporter=file:")), "a Windows path is not a module URL");
  assert.ok(args.indexOf("--x") < args.indexOf("--test"));
  assert.deepEqual(args.slice(-2), ["--test", "tests/a.test.js"]);
});

test("a lane too long for one command line runs as several, every file once and in order", () => {
  const files = Array.from({ length: 50 }, (_, i) => `file${String(i).padStart(2, "0")}.test.js`);
  const argsFor = (batch) => buildArgs(batch, { envFile: "tests/quiet.env", destination: "out.json" });
  const budget = argsFor(files.slice(0, 10)).join(" ").length;
  const batches = lanesModule.batchFiles(files, argsFor, budget);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), files);
  for (const batch of batches) assert.ok(argsFor(batch).join(" ").length <= budget);
  assert.deepEqual(lanesModule.batchFiles(files, argsFor, Infinity), [files]);
  assert.deepEqual(lanesModule.batchFiles(["a.test.js"], argsFor, 1), [["a.test.js"]], "one file always runs");
});

test("an empty step is NOT RUN and never passes: status non-zero, rows an empty list", () => {
  let out = "";
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk) => { out += chunk; return true; };
  let result;
  try {
    result = lanesModule.runStep({ label: "empty step", lane: "fast", files: [], envFile: "tests/quiet.env" });
  } finally {
    process.stdout.write = realWrite;
  }
  assert.equal(typeof result, "object", "callers read .status and .rows; a bare number has neither");
  assert.notEqual(result.status, 0, "collected 0 must not pass (AGENTS rule 28)");
  assert.deepEqual(result.rows, []);
  assert.match(out, /NOT RUN/);
});
