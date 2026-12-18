#!/usr/bin/env node
"use strict";

// The fast lane, with the slow files started first.
//
// WHY THIS EXISTS
//
// `node --test tests/*.test.js` runs one process per file, as many at once as there are CPUs, and
// it dispatches them **in the order it is handed them**. npm handed it a glob, so the order was
// alphabetical -- which is to say arbitrary with respect to cost.
//
// That is fine when every file costs the same and expensive when they do not. Measured 2026-09-07
// on a 20-CPU box: 167 files, 118 s of sequential work, and the twenty slowest files were 65 s of
// it. Perfect packing would finish in about 6 s; the lane took 19.9 s. The gap is a tail -- a
// three-second file picked up by a free worker at second seventeen finishes at second twenty,
// while nineteen workers sit idle waiting for it.
//
// Longest-processing-time-first is the standard fix for exactly this shape. It cannot make the
// lane faster than its slowest single file, which is the floor `fast-lane-profile.js` reports.
//
//   node tools/fast-lane.js              the lane (this is `npm --prefix server test`)
//   node tools/fast-lane.js --list       the order it would use, run nothing
//   node tools/fast-lane.js --no-retry   fail on the first red result instead of retrying it
//   node tools/fast-lane.js --restart    only RESTART, with this env: CI runs these this way
//
// WHERE THE ORDER COMES FROM
//
// Every run records each file's time in `_local/test-lanes/fast.json` (tools/test-lanes.js), and
// the next run orders by it. `tools/fast-lane-order.json` -- the profiler's `--json` output -- is
// the committed fallback for a tree that has not run the lane yet; a recorded time overrides it.
//
// **Stale timings cost ordering, never correctness.** Every file in the lane runs exactly once
// whatever the timings say; a file nothing has measured goes first, because an unmeasured file
// might be a slow one and the tail is what this exists to avoid. `server/tests/fastLane.test.js`
// proves the ordering is a permutation of the lane and holds the order file to files that exist.
//
// WHAT IT DOES NOT RUN
//
// RESTART in tools/test-lanes.js: restarts across real processes, which run in the world lane.

const path = require("node:path");
const shared = require("./test-lanes");

const { REPO_ROOT, TESTS_DIR, testFiles, orderFiles } = shared;
const ORDER_PATH = path.join(__dirname, "fast-lane-order.json");

// The same env file the single `node --test` command this replaces used, so no file's gates or
// budget changed with its scheduling.
const ENV_FILE = "tests/quiet.env";

// The committed order file only, so a test can hold it to files that exist.
function readTimings(orderPath = ORDER_PATH) {
  return shared.readTimings(orderPath);
}

// The committed baseline, then whatever this tree has recorded on top of it.
function laneTimings() {
  return shared.readTimings(ORDER_PATH, shared.timingsPath("fast"));
}

function laneFiles(files = testFiles()) {
  return shared.lanes(files).fast;
}

// Which files the order file names that the tests directory no longer has. Harmless to the run --
// it orders the lane rather than selecting from it -- but it is how the file goes stale, so it is
// reported rather than left to be discovered by someone re-measuring.
function staleEntries(files, timings) {
  const present = new Set(files);
  return [...timings.keys()].filter((file) => !present.has(file)).sort();
}

// World-lane skips in a file no other lane runs are cases nothing runs at all. The world lane picks
// its files by reading them (tools/test-lanes.js `worldGatedFiles`), and this is the check on that
// reading: it uses the skip reasons the run itself reported.
function orphanedWorldSkips(rows, files = testFiles()) {
  const split = shared.lanes(files);
  const covered = new Set([...split.world, ...split.slow]);
  return rows
    .filter((row) => !covered.has(row.file))
    .filter((row) => (row.skipReasons || []).some((reason) => /test:world|EVEJS_TEST_WORLD/.test(reason)))
    .map((row) => row.file)
    .sort();
}

// RESTART alone, with this lane's env. The world lane runs them locally; CI has no world data, so
// it runs them through this instead (.github/workflows/test.yml).
function restartFiles(files = testFiles()) {
  const present = new Set(files);
  return shared.RESTART.map((entry) => entry.file).filter((file) => present.has(file));
}

function main(argv) {
  let listOnly = false;
  let restartOnly = false;
  for (const arg of argv) {
    if (arg === "--list") listOnly = true;
    else if (arg === "--restart") restartOnly = true;
    else if (arg === "--no-retry") continue;
    else {
      process.stderr.write(
        `fast-lane: unknown option ${arg}\nusage: node tools/fast-lane.js [--list] [--restart] [--no-retry]\n`,
      );
      return 1;
    }
  }

  if (restartOnly) {
    return shared.runStep({
      label: "restart files",
      lane: "restart",
      files: orderFiles(restartFiles(), laneTimings()),
      envFile: ENV_FILE,
      retry: shared.retryEnabled(process.env, argv),
    }).status;
  }

  const all = testFiles();
  const files = laneFiles(all);
  const timings = laneTimings();
  const ordered = orderFiles(files, timings);

  if (listOnly) {
    const unmeasured = ordered.filter((file) => !timings.has(file));
    for (const file of ordered) {
      const ms = timings.get(file);
      process.stdout.write(`${(ms === undefined ? "  ?  " : `${(ms / 1000).toFixed(2)}s`).padStart(8)}  ${file}\n`);
    }
    process.stdout.write(
      `\n${ordered.length} files (${all.length - files.length} run in the world lane instead), `
      + `${unmeasured.length} unmeasured, ${staleEntries(all, readTimings()).length} stale entries\n`,
    );
    return 0;
  }

  shared.warmDoctrineCache(ENV_FILE);
  const { status, rows } = shared.runStep({
    label: "fast lane",
    lane: "fast",
    files: ordered,
    envFile: ENV_FILE,
    retry: shared.retryEnabled(process.env, argv),
  });

  const orphaned = orphanedWorldSkips(rows, all);
  if (orphaned.length > 0) {
    process.stderr.write(
      `\nfast-lane: ${orphaned.length} file(s) skip world cases but are not in the world lane, so `
      + `those cases run nowhere: ${orphaned.join(", ")}. tools/test-lanes.js decides the world `
      + "lane by reading each file for linkWorldData() or EVEJS_TEST_WORLD.\n",
    );
  }
  return status;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  orderFiles,
  readTimings,
  laneTimings,
  laneFiles,
  restartFiles,
  staleEntries,
  orphanedWorldSkips,
  testFiles,
  ORDER_PATH,
  ENV_FILE,
  TESTS_DIR,
  REPO_ROOT,
};
