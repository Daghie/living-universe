"use strict";

// The profiler that says where this lane's seconds go, tested in the lane it measures.
//
// It exists because the fast lane grew from 4 s to 18 s and nothing reported it: `node --test`
// merges 110 files into one flat list of cases with no file attribution, so "which file costs
// what" had no answer. Only the pure halves are exercised here -- parsing the runner's summary,
// ranking the files, and the sentences the report is made of. Actually running 110 files twice
// is the tool's own job and takes minutes; putting that in the fast lane would be the joke it
// sounds like.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const profile = require(path.join(repoRoot, "tools/fast-lane-profile.js"));

test("counts come off the runner's own summary, in either reporter's format", () => {
  // The spec reporter writes `ℹ pass 12`; TAP writes `# pass 12`. Both are lanes somebody runs.
  const spec = profile.readCounts("ℹ tests 14\nℹ pass 12\nℹ fail 0\nℹ skipped 2\n");
  assert.deepEqual(spec, { pass: 12, fail: 0, skipped: 2 });
  const tap = profile.readCounts("# tests 14\n# pass 12\n# fail 1\n# skipped 2\n");
  assert.deepEqual(tap, { pass: 12, fail: 1, skipped: 2 });
});

test("a file whose summary never printed reads as unknown, not as zero", () => {
  // A file that dies at require time prints no summary at all. Zero passes and "no idea" are
  // different facts, and reporting the first would make a broken file look like an empty one.
  assert.deepEqual(profile.readCounts("MODULE_NOT_FOUND, blew up before the runner started"), {
    pass: null,
    fail: null,
    skipped: null,
  });
});

test("the summary ranks by cost and names the slowest file as the floor", () => {
  const rows = [
    { file: "quick.test.js", ms: 100, status: 0 },
    { file: "slow.test.js", ms: 8000, status: 0 },
    { file: "middling.test.js", ms: 500, status: 0 },
  ];
  const summary = profile.summarize(rows);
  assert.equal(summary.files, 3);
  assert.equal(summary.slowest.file, "slow.test.js");
  assert.equal(summary.totalMs, 8600);
  assert.equal(summary.medianMs, 500);
  assert.deepEqual(summary.failing, []);

  const text = profile.formatSummary(summary);
  assert.match(text, /slowest file\s+8\.00s\s+slow\.test\.js/);
  // The point of the whole tool: the suite cannot beat its slowest file, so that number is the
  // one worth attacking and the rest of the table is context.
  assert.match(text, /cannot finish faster than its slowest file/);
});

test("a file that exited non-zero is called out rather than ranked and forgotten", () => {
  const summary = profile.summarize([
    { file: "green.test.js", ms: 100, status: 0 },
    { file: "red.test.js", ms: 200, status: 1 },
  ]);
  assert.deepEqual(summary.failing, ["red.test.js"]);
  assert.match(profile.formatSummary(summary), /NOT GREEN: 1 file\(s\) exited non-zero: red\.test\.js/);
});

test("--split reports the file-level share, which is the number that settles require-vs-case", () => {
  const rows = [{
    file: "corpus.test.js",
    ms: 8000,
    fileLevelMs: 650,
    caseMs: 7350,
    pass: 40,
    fail: 0,
    skipped: 1,
  }];
  const table = profile.formatTable(rows, { split: true });
  assert.match(table, /8\.00s\s+0\.65s\s+\(\s*8%\)\s+7\.35s/);
});

test("the option parser refuses an unknown flag instead of profiling the wrong thing", () => {
  assert.deepEqual(profile.parseArgs(["--split"]).split, true);
  assert.equal(profile.parseArgs(["--top", "20"]).top, 20);
  assert.equal(profile.parseArgs(["--json", "out.json"]).json, "out.json");
  assert.match(profile.parseArgs(["--slit"]).error, /unknown option --slit/);
});

test("it profiles the lane that exists, and every file it lists is really there", () => {
  const files = profile.listTestFiles();
  assert.ok(files.length > 50, `expected the fast lane's test files, got ${files.length}`);
  assert.ok(files.includes(path.basename(__filename)), "the profiler should see this very file");
  for (const file of files) {
    assert.ok(
      fs.existsSync(path.join(__dirname, file)),
      `${file} is listed but not on disk`,
    );
  }
});
