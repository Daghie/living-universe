#!/usr/bin/env node
"use strict";

// The world lane, in two steps: the files that need the machine to themselves, then everything
// else in parallel.
//
// WHY THIS EXISTS
//
// `node --test tests/*.test.js` runs one process per file, as many at once as there are CPUs --
// twenty on the box this was measured on. That is right for 163 unit tests and wrong for the one
// file that is not a unit test. `fleetTrajectory.test.js` stages eight fleets off authored fits
// and ticks the real runtime through ninety seconds of flight; alone it takes about 27 s and
// passes 5/5, and on 2026-09-07 the same file inside the lane took **32 minutes and failed** --
// the bare file-level `'test failed'` that a subtest hitting `--test-timeout` produces, with no
// assertion named. Nothing about the fleet had changed. It was competing with nineteen siblings
// for the CPU it needs to simulate.
//
// The cure is scheduling, not tolerance. A bigger timeout would have kept the 32 minutes and made
// the lane that long; running the flight alone costs half a minute and gives the file back its
// real result. So the SOLO list below runs first, one process at a time, on an idle machine, and
// the rest of the lane runs after it.
//
// Solo *first* rather than last: it is the step whose result is being protected, and a lane that
// dies later still leaves that answer on the screen. Both steps run even if the first fails --
// half a picture is what sent somebody to look at the fleet code for a scheduling defect.
//
// WHICH FILES
//
// The world-gated files and the real-process restart files, minus the slow tier
// (tools/test-lanes.js has the lists and the reasons). The files that need no world are the fast
// lane's, and it has already run them nineteen at a time; this lane used to run them again, four
// at a time. The parallel step starts its slowest files first, from the times the last world run
// recorded in `_local/test-lanes/world.json`.
//
//   node tools/world-lane.js              both steps (this is `npm --prefix server run test:world`)
//   node tools/world-lane.js --solo       only the serialised files
//   node tools/world-lane.js --parallel   only the rest
//   node tools/world-lane.js --slow       the slow tier instead (`npm --prefix server run test:slow`)
//   node tools/world-lane.js --list       what is in each step, run nothing
//   node tools/world-lane.js --no-retry   fail on the first red result instead of retrying it
//
// server/tests/worldLane.test.js holds the list to the files that exist, so an entry cannot rot
// into a silent no-op when a test is renamed.

const shared = require("./test-lanes");

const { REPO_ROOT, TESTS_DIR, testFiles } = shared;

// Same env file and same per-test timeout as the single command this replaces, so a file's
// budget did not quietly change with its scheduling.
const ENV_FILE = "tests/world.env";
const TEST_TIMEOUT_MS = 300_000;

// How many files the parallel step runs at once.
//
// Left unset, `--test-concurrency` defaults to `os.availableParallelism() - 1` -- nineteen on this
// box. The solo list above fixed the *CPU* contention that default causes; it does nothing about
// the memory, because `--test-isolation=process` gives every one of those nineteen its own V8
// heap. Measured on 2026-09-15: each world test process resident at 0.8-1.4 GB, thirteen of them
// alive at once, 15.5 GB in test workers alone. On top of the dev server that took system commit
// charge to 70.7 GB of a 73.5 GB limit and left 2.7 GB of physical RAM free, at which point Windows
// pages continuously and the whole machine -- not just this lane -- stops responding.
//
// So the cap is a memory budget, not a CPU one: four processes at the measured 1.4 GB worst case is
// ~5.6 GB, which leaves the box usable while something else is running on it. Raise it on a
// machine with more headroom via WORLD_LANE_CONCURRENCY rather than by editing this number, since
// the right value is a property of the machine and not of the suite.
const DEFAULT_PARALLEL_CONCURRENCY = 4;

function parallelConcurrency(env = process.env) {
  const raw = env.WORLD_LANE_CONCURRENCY;
  if (raw === undefined || raw === "") return DEFAULT_PARALLEL_CONCURRENCY;
  const parsed = Number(raw);
  // A typo here would otherwise land as `--test-concurrency=NaN` and hand the lane back the
  // nineteen-way default this exists to prevent, so it is refused loudly instead.
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `WORLD_LANE_CONCURRENCY must be a positive integer, got ${JSON.stringify(raw)}`,
    );
  }
  return parsed;
}

// Files that must not share the machine, and why. A file earns a place here by needing real CPU
// for a real duration -- not by being slow, which is what parallelism is for.
const SOLO = [
  {
    file: "fleetTrajectory.test.js",
    why: "ticks the real runtime through a 90-second flight: ~27 s alone, 32 minutes and a "
      + "timeout against nineteen siblings",
  },
  {
    file: "coreServiceLoaderTree.test.js",
    why: "requires and builds all ~205 service entry files in one process: ~3 s alone, ~32 s "
      + "against nineteen siblings, which is a third of this lane's parallel step",
  },
];

// The flags the parallel step adds, as a value rather than as a literal at the call site, so a
// test can read what the lane will actually pass to node instead of restating it.
function parallelArgs(env = process.env) {
  return [`--test-concurrency=${parallelConcurrency(env)}`];
}

// The world lane's files, and the slow tier's, from the shared split.
function laneFiles(files = testFiles()) {
  const split = shared.lanes(files);
  return { world: split.world, slow: split.slow, missing: split.missing };
}

// The two steps, from one list of files. Every file lands in exactly one of them, and a SOLO
// entry naming nothing is reported rather than dropped -- a renamed test file would otherwise
// take its own isolation with it and nothing would say so.
function partition(files, solo = SOLO) {
  const wanted = new Set(solo.map((entry) => entry.file));
  const present = new Set(files);
  return {
    solo: solo.map((entry) => entry.file).filter((file) => present.has(file)),
    parallel: files.filter((file) => !wanted.has(file)),
    missing: [...wanted].filter((file) => !present.has(file)).sort(),
  };
}

// The argv for one step, kept separate from spawning it so the scheduling this file exists to fix
// can be asserted without running a 163-file suite to find out.
//
// `extraArgs` sits after the defaults and before `--test` deliberately: NODE_OPTIONS on this box
// already carries a `--test-concurrency`, and node takes the last occurrence, so a step's own cap
// has to come later than the environment's to win.
function buildArgs(files, extraArgs) {
  return shared.buildArgs(files, {
    envFile: ENV_FILE,
    extraArgs: [`--test-timeout=${TEST_TIMEOUT_MS}`, ...extraArgs],
  });
}

function runStep(label, files, extraArgs, retry) {
  return shared.runStep({
    label,
    lane: "world",
    files,
    envFile: ENV_FILE,
    extraArgs: [`--test-timeout=${TEST_TIMEOUT_MS}`, ...extraArgs],
    retry,
  }).status;
}

function main(argv) {
  let runSolo = true;
  let runParallel = true;
  let slowOnly = false;
  let listOnly = false;
  for (const arg of argv) {
    if (arg === "--solo") runParallel = false;
    else if (arg === "--parallel") runSolo = false;
    else if (arg === "--slow") slowOnly = true;
    else if (arg === "--list") listOnly = true;
    else if (arg === "--no-retry") continue;
    else {
      process.stderr.write(
        `world-lane: unknown option ${arg}\n`
        + "usage: node tools/world-lane.js [--solo | --parallel | --slow] [--list] [--no-retry]\n",
      );
      return 1;
    }
  }
  const retry = shared.retryEnabled(process.env, argv);

  const files = laneFiles();
  const steps = partition(files.world);
  const timings = shared.readTimings(shared.timingsPath("world"));
  const parallel = shared.orderFiles(steps.parallel, timings);
  const slow = shared.orderFiles(files.slow, timings);
  const missing = [
    ...steps.missing.map((file) => `${file} (SOLO in tools/world-lane.js)`),
    ...files.missing.map((file) => `${file} (RESTART or SLOW in tools/test-lanes.js)`),
  ];
  if (missing.length > 0) {
    // Not fatal on its own -- the lane still has to run -- but it is the failure mode these lists
    // have, so it is said loudly and it fails the lane at the end.
    process.stderr.write(`world-lane: listed file(s) no longer exist: ${missing.join(", ")}.\n`);
  }

  if (listOnly) {
    process.stdout.write(`solo (one at a time):\n`);
    for (const entry of SOLO) process.stdout.write(`  ${entry.file} — ${entry.why}\n`);
    process.stdout.write(`parallel: ${parallel.length} files\n`);
    process.stdout.write(`slow tier (--slow): ${slow.length} files\n`);
    for (const entry of shared.SLOW) process.stdout.write(`  ${entry.file} — ${entry.why}\n`);
    return missing.length > 0 ? 1 : 0;
  }

  shared.warmDoctrineCache(ENV_FILE);
  const concurrency = parallelConcurrency();
  if (slowOnly) {
    const status = runStep(`slow tier (${concurrency} at a time)`, slow, parallelArgs(), retry);
    if (status !== 0) {
      process.stderr.write("\nslow tier FAILED\n");
      return 1;
    }
    process.stdout.write("\nslow tier green\n");
    return missing.length > 0 ? 1 : 0;
  }

  const failures = [];
  if (runSolo) {
    // One process at a time, which is the whole point: the flight gets the box.
    if (runStep("world lane, serialised", steps.solo, ["--test-concurrency=1"], retry) !== 0) {
      failures.push("the serialised step");
    }
  }
  if (runParallel) {
    const label = `world lane, parallel (${concurrency} at a time)`;
    if (runStep(label, parallel, parallelArgs(), retry) !== 0) {
      failures.push("the parallel step");
    }
  }

  if (failures.length > 0) {
    process.stderr.write(`\nworld lane FAILED in ${failures.join(" and ")}\n`);
    return 1;
  }
  if (missing.length > 0) return 1;
  process.stdout.write("\nworld lane green\n");
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  partition,
  testFiles,
  laneFiles,
  SOLO,
  TEST_TIMEOUT_MS,
  ENV_FILE,
  TESTS_DIR,
  REPO_ROOT,
  buildArgs,
  parallelArgs,
  parallelConcurrency,
  DEFAULT_PARALLEL_CONCURRENCY,
};
