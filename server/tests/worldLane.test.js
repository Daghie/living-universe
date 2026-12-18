"use strict";

// The world lane's two steps, proved on the list that decides them.
//
// `tools/world-lane.js` runs one named file alone and the rest of the glob in parallel, and the
// whole value of that rests on the list being true: an entry naming a file that no longer exists
// isolates nothing, and a file dropped from both steps stops being tested at all while the lane
// still says green. Both are silent, so both are asserted here.
//
// Fast lane, deliberately: it reads a directory and a list, boots nothing, and the thing it
// guards is the world lane's own scheduling -- which is no use if it only reports inside the run
// it is protecting.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  partition,
  testFiles,
  laneFiles,
  SOLO,
  buildArgs,
  parallelArgs,
  parallelConcurrency,
  DEFAULT_PARALLEL_CONCURRENCY,
} = require(path.join(repoRoot, "tools/world-lane.js"));

test("every serialised file exists, with a reason for being one", () => {
  const present = new Set(testFiles());
  for (const entry of SOLO) {
    assert.ok(
      present.has(entry.file),
      `${entry.file} is serialised in tools/world-lane.js but is not in server/tests/`,
    );
    assert.ok(
      typeof entry.why === "string" && entry.why.length > 20,
      `${entry.file}: say why it needs the machine to itself, or it is guesswork to remove it`,
    );
  }
  assert.equal(partition(testFiles()).missing.length, 0);
});

// The measurement this list was built from: 27 s alone and green, 32 minutes and a bare
// file-level 'test failed' against nineteen siblings. Dropping the entry brings that back, so the
// entry is pinned rather than merely present.
test("the flight is one of them", () => {
  assert.ok(
    SOLO.some((entry) => entry.file === "fleetTrajectory.test.js"),
    "fleetTrajectory ticks the real runtime for ninety simulated seconds and times out when it "
    + "has to share the CPU -- it stays serialised",
  );
});

test("the two steps cover every world-lane file exactly once", () => {
  const files = laneFiles().world;
  const steps = partition(files);
  assert.deepEqual(
    [...steps.solo, ...steps.parallel].sort(),
    files.slice().sort(),
    "a file in neither step is a file the lane stopped running",
  );
  assert.deepEqual(
    steps.solo.slice().sort(),
    SOLO.map((entry) => entry.file).sort(),
    "a serialised file that is not in the world lane is not serialised, it is not run",
  );
  assert.equal(
    steps.solo.filter((file) => steps.parallel.includes(file)).length,
    0,
    "a file in both steps runs twice",
  );
});

test("partition reports a serialised entry that names nothing", () => {
  const steps = partition(["a.test.js"], [{ file: "gone.test.js", why: "renamed away" }]);
  assert.deepEqual(steps.missing, ["gone.test.js"]);
  assert.deepEqual(steps.solo, []);
  assert.deepEqual(steps.parallel, ["a.test.js"], "the rest of the lane still runs");
});

// The parallel step's concurrency is a memory budget: `--test-isolation=process` gives each of the
// nineteen default workers its own heap, and on 2026-09-15 thirteen alive at once held 15.5 GB and
// took the box to 2.7 GB free, where Windows pages continuously and freezes. An uncapped step is
// indistinguishable from a capped one until the machine is already dying, so the cap is asserted
// here rather than discovered there.
test("the parallel step caps how many files share the machine", () => {
  // buildArgs is fed the step's own flags, exactly as main() feeds them, so this reads what the
  // lane will hand node rather than a restatement of it.
  const args = buildArgs(["a.test.js"], parallelArgs({}));
  const flag = args.find((arg) => arg.startsWith("--test-concurrency="));
  assert.ok(flag, "the parallel step must name a concurrency, or node defaults to CPUs - 1");
  const capped = Number(flag.split("=")[1]);
  assert.ok(
    Number.isInteger(capped) && capped >= 1 && capped <= 8,
    `${capped} workers at the measured 1.4 GB each is not a memory budget`,
  );
  assert.equal(capped, DEFAULT_PARALLEL_CONCURRENCY);
  // NODE_OPTIONS on this box carries its own --test-concurrency and node takes the last one, so
  // the step's cap losing its position would silently restore the nineteen-way default.
  assert.ok(
    args.indexOf(flag) < args.indexOf("--test"),
    "the cap has to precede --test to apply to the run",
  );
});

test("a bad WORLD_LANE_CONCURRENCY is refused, not passed through as NaN", () => {
  assert.equal(parallelConcurrency({}), DEFAULT_PARALLEL_CONCURRENCY);
  assert.equal(parallelConcurrency({ WORLD_LANE_CONCURRENCY: "" }), DEFAULT_PARALLEL_CONCURRENCY);
  assert.equal(parallelConcurrency({ WORLD_LANE_CONCURRENCY: "8" }), 8);
  for (const bad of ["nineteen", "0", "-2", "2.5"]) {
    assert.throws(
      () => parallelConcurrency({ WORLD_LANE_CONCURRENCY: bad }),
      /positive integer/,
      `${bad} must not reach node as a concurrency`,
    );
  }
});

test("the glob the runner walks is the one npm used to hand node", () => {
  // `tests/*.test.js` was the whole lane before the split; readdir has to reproduce it, or the
  // parallel step silently shrinks.
  const walked = testFiles();
  const globbed = fs.readdirSync(path.join(repoRoot, "server", "tests"))
    .filter((name) => name.endsWith(".test.js"))
    .sort();
  assert.deepEqual(walked, globbed);
  assert.ok(walked.length > 100, `${walked.length} test files found: that is not this suite`);
});
