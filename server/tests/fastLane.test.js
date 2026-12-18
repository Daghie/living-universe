"use strict";

// The fast lane's ordering, proved on the data that decides it.
//
// `tools/fast-lane.js` reorders the glob so the slowest files start first. The ordering is only a
// schedule -- getting it wrong costs seconds, not coverage -- but two things would cost coverage,
// and both are silent: a file dropped from the ordering never runs, and a file listed twice runs
// twice while the lane still says green. Both are asserted here.
//
// The third assertion is about rot rather than correctness. The order file is a measurement, and a
// measurement of a suite that has moved on is how this quietly stops working.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  orderFiles,
  readTimings,
  laneTimings,
  laneFiles,
  restartFiles,
  orphanedWorldSkips,
  staleEntries,
  testFiles,
} = require(path.join(repoRoot, "tools/fast-lane.js"));

test("the ordering is a permutation of the lane -- every file once, none invented", () => {
  const files = laneFiles();
  const ordered = orderFiles(files, laneTimings());
  assert.deepEqual(
    [...ordered].sort(),
    [...files].sort(),
    "a file missing from the ordering is a file the lane stopped running, and a file in it twice "
    + "is a file that runs twice",
  );
  assert.ok(ordered.length > 100, `${ordered.length} test files found: that is not this suite`);
});

test("the slowest measured file is started first", () => {
  // The whole point, on made-up numbers so it does not move when the suite does. Longest first,
  // and an unmeasured file ahead of every measured one -- being wrong about a fast file costs a
  // worker slot, being wrong about a slow one costs the tail this exists to remove.
  const timings = new Map([["quick.test.js", 100], ["slow.test.js", 9000], ["mid.test.js", 3000]]);
  assert.deepEqual(
    orderFiles(["quick.test.js", "mid.test.js", "slow.test.js", "new.test.js"], timings),
    ["new.test.js", "slow.test.js", "mid.test.js", "quick.test.js"],
  );
});

test("no timings at all still runs the whole lane, in glob order", () => {
  // The degraded path: no order file, or one that will not parse. It has to be the old behaviour
  // rather than an empty lane.
  const files = ["b.test.js", "a.test.js", "c.test.js"];
  assert.deepEqual(orderFiles(files, new Map()), ["a.test.js", "b.test.js", "c.test.js"]);
});

test("--restart runs exactly the files the lane leaves out, so CI still runs them", () => {
  // CI has no world data and runs only this file's modes; the restart files left the fast lane
  // for the world lane, and `--restart` is how they still run there.
  const all = testFiles();
  const inLane = new Set(laneFiles(all));
  assert.deepEqual(
    restartFiles(all).slice().sort(),
    all.filter((file) => !inLane.has(file)).sort(),
  );
});

test("a world-lane skip in a file the world lane does not run is reported", () => {
  // The check on the world lane's reading of each file: the skip reason is what the run itself
  // said, so a world case the reading missed is named the first time the fast lane skips it.
  const rows = [
    { file: "orphan.test.js", skipReasons: ["world lane off -- `npm --prefix server run test:world`, or EVEJS_TEST_WORLD=1"] },
    { file: "reference.test.js", skipReasons: ["reference data unavailable"] },
    { file: "clean.test.js", skipReasons: [] },
  ];
  assert.deepEqual(orphanedWorldSkips(rows, ["orphan.test.js", "reference.test.js", "clean.test.js"]), ["orphan.test.js"]);
});

test("the order file does not name tests that no longer exist", () => {
  // Not fatal -- the ordering is applied to the glob, so a stale entry simply matches nothing --
  // but it means the measurement predates a rename, and the files that replaced it are running
  // unmeasured. Re-measure with:
  //   node tools/fast-lane-profile.js --json tools/fast-lane-order.json
  const stale = staleEntries(testFiles(), readTimings());
  assert.deepEqual(
    stale,
    [],
    `tools/fast-lane-order.json names ${stale.length} test file(s) that are gone: `
    + `${stale.join(", ")}. Re-run the profiler with --json to refresh it.`,
  );
});
