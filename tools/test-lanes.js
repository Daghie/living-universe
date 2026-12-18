"use strict";

// What each server test lane runs, and what the lanes share.
//
// THE THREE LANES
//
//   fast   `npm --prefix server test`        every file except RESTART. World cases skip.
//   world  `npm --prefix server run test:world`  the world-gated files and RESTART, minus SLOW.
//   slow   `npm --prefix server run test:slow`   SLOW only, with the world on.
//
// Every file is in at least one of them; server/tests/testLanes.test.js proves it. Before
// 2026-10-24 the world lane re-ran all ~640 files, four at a time, though the fast lane had
// already run every one that does not need the world: about a minute and a half of each
// sixteen-minute world run went to repeating the fast lane under a memory cap.
//
// WHAT EACH RUN LEAVES BEHIND
//
// A reporter (tools/test-lane-reporter.js) writes each file's case time and counts, and the lane
// merges them into `_local/test-lanes/<lane>.json`. The next run orders its files longest first
// from that, so the ordering follows the suite as it grows instead of a hand-refreshed snapshot:
// on 2026-10-24 the committed snapshot had never measured 384 of 637 files.
//
// A FAILED FILE GETS ONE RETRY
//
// When a run fails, the files that failed run once more on their own. A file that passes the
// second time is reported as FLAKY and appended to `_local/test-lanes/flaky.jsonl`, and the lane
// passes; a file that fails twice fails the lane. More than RETRY_LIMIT failed files is a broken
// change rather than a flake, so those are not retried. `--no-retry` or TEST_LANE_RETRY=0 turns
// it off. In the six weeks before this, sessions stopped about ten times to rerun one file alone
// and find out whether a red result was theirs.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_DIR = path.join(REPO_ROOT, "server");
const TESTS_DIR = path.join(SERVER_DIR, "tests");
const TIMINGS_DIR = path.join(REPO_ROOT, "_local", "test-lanes");
const REPORTER = path.join(__dirname, "test-lane-reporter.js");
const RETRY_LIMIT = 5;

// Files that restart a real store across separate Node processes, or wait out real leases and
// locks. They are slow (the three slowest fast-lane files on 2026-10-24 were among them, ten
// seconds each, against a 0.2 s median) and they are where the fast lane's flakes came from:
// Windows rename races, SQLITE_BUSY under load, helpers left running after a failed teardown.
// They need no world, so they run in the world lane, where four files share the machine instead
// of nineteen. The in-process tests of the same stores stay in the fast lane. Times are each file
// alone, measured 2026-10-24; together they were about 73 s of the fast lane's sequential work.
const restart = (file, why) => ({ file, why });
const RESTART = [
  restart("b23ShutdownFailedSavesRetry.test.js", "12.6 s: a server stop retrying through a write lock another process holds for 12 s"),
  restart("pendingDurabilityCommit.test.js", "queued mining/NPC fences interrupted across cold SQLite processes with slow worker COMMIT"),
  restart("factionStartingStockSqlite.test.js", "10.0 s: starting stock across real SQLite restarts in child processes"),
  restart("persistenceOwnerShutdownReclaim.test.js", "10.2 s: waits out real store-ownership leases and the write lock"),
  restart("nativeWreckRestartEquivalence.test.js", "6.0 s: wrecks replayed through a cold process restart"),
  restart("livingEconomyRefineryPersistence.test.js", "5.7 s: refinery state across real SQLite restarts"),
  restart("livingSafeReturnPersistence.test.js", "5.5 s: safe returns staged across separate processes per backend"),
  restart("persistenceHelperRestart.test.js", "5.1 s: restarts persistence helper processes; hung the lane under load (PR 326)"),
  restart("manufacturerTransportPersistence.test.js", "4.4 s: ship exchange across independent process restarts; flaked in the lane 2026-10-24"),
  restart("capsuleerOutcomeRetention.test.js", "4.0 s: 1024 losses compacted across cold processes"),
  restart("factionStartingSalvageSqlite.test.js", "3.3 s: starting salvage across real SQLite restarts in child processes"),
  restart("sqliteWriteDiagnostics.test.js", "3.2 s: kills real lock holders and blocks the connection thread"),
  restart("miningMissionStartupOwner.test.js", "3.1 s: cold wallet and scheduler processes starting against one store"),
  restart("durableSchedulerCommitRetry.test.js", "2.1 s: real scheduler helper processes whose saves are made to fail"),
  restart("moonBeltBusyFlush.test.js", "2.9 s: real in-flight flushes held busy by another process"),
  restart("multiRoleMiningBargesFaction.test.js", "2.8 s: barge grants killed mid-commit and recovered in a new process"),
  restart("exoticMaterialsReadyBankPersistence.test.js", "2.7 s: datacore bank across a real SQLite restart"),
  restart("exoticMaterialsPersistence.test.js", "1.4 s: exotic materials across a real SQLite restart"),
  restart("planetaryOperatorsPersistence.test.js", "1.4 s: planetary operators across real SQLite restarts"),
  restart("exoticMaterialsCopyPaymentsPersistence.test.js", "1.3 s: copy payments across a real SQLite restart"),
  restart("soloSplitKill.test.js", "b28: solo split SIGKILLed before, inside and after the population save, then read back"),
];

// World files too heavy to pay on every world run: each took 30 s or more in the world lane's
// parallel step on 2026-10-24, and together they were 58% of its work (2,133 of 3,691 s). The
// nine-faction ice journey moves as a family; miningSupplyCaldariWorld stays in the world lane so
// the journey itself still runs there. `npm --prefix server run test:slow` runs these, and
// `test:all` includes it, so they run before every PR. Times are wall clock under that lane's
// four-way load, so read them as relative.
const slow = (file, why) => ({ file, why });
const SLOW = [
  slow("factionStartingSalvageConservationWorld.test.js", "175 s: salvage through rig builds and two cold restarts"),
  slow("livingUniverseGenesis.test.js", "162 s across 28 cases of full genesis"),
  slow("livingRetirementPersistence.test.js", "127 s: retirement custody across persisted process boundaries"),
  slow("miningDutyStopWorld.test.js", "126 s for one mining duty run to its stop"),
  slow("pirateHomeMiningReplayWorld.test.js", "77 s: replays every pirate faction's first hours of ore wings"),
  slow("pirateIceRefiningWorld.test.js", "62 s: pirate ice refined end to end"),
  slow("pirateMineralAcceptanceWorld.test.js", "60 s: pirate mineral acceptance on a real world"),
  slow("curseSiteExpiryWingWorld.test.js", "58 s: a Curse site's wing through expiry"),
  slow("miningRefitResearchWorld.test.js", "54 s: refit research journey on a real world"),
  slow("exoticMaterialsUsableBillsWorld.test.js", "49 s, one case: a week of datacore accrual (499 s before the lost-write detector was limited to its first six hours)"),
  slow("livingCorporateTerritoriesWorld.test.js", "47 s across 10 territory cases"),
  slow("livingFreightPickupLoadsWorld.test.js", "40 s: freight pickup loads on a real world"),
  slow("gasHarvestingNativeWorld.test.js", "39 s: native gas harvesting on a real world"),
  slow("factionHaulerMixWorld.test.js", "39 s: faction hauler mix on a real world"),
  slow("livingShipFetchNativeWorld.test.js", "38 s: native ship fetch on a real world"),
  slow("livingFullFreightRestartWorld.test.js", "36 s: full freight across a restart"),
  slow("livingShipFetchWorld.test.js", "36 s: ship fetch on a real world"),
  slow("gasHarvestingWorld.test.js", "36 s: whole-wing gas travel and depletion across processes"),
  slow("livingShipFetchRestartWorld.test.js", "35 s: ship fetch across cold SQLite restarts"),
  slow("livingGenesisHomeStock.test.js", "34 s: genesis home stock on a real world"),
  slow("livingShipFetchDemandWorld.test.js", "33 s: ship fetch demand on a real world"),
  slow("pirateIceAngelJourneyWorld.test.js", "32 s: the Angel ice journey end to end"),
  slow("livingUniverseStartupStock.test.js", "32 s: startup stock on a real world"),
  slow("miningSupplyAmarrWorld.test.js", "40 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplyAngelWorld.test.js", "35 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplyBloodWorld.test.js", "30 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplySerpentisWorld.test.js", "30 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplySanshaWorld.test.js", "30 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplyGuristasWorld.test.js", "30 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplyMinmatarWorld.test.js", "25 s: the ice journey for one faction (family of nine)"),
  slow("miningSupplyGallenteWorld.test.js", "25 s: the ice journey for one faction (family of nine)"),
];

function testFiles(dir = TESTS_DIR) {
  return fs.readdirSync(dir).filter((name) => name.endsWith(".test.js")).sort();
}

// A file is world-gated when it, or a module under server/tests that it requires, calls
// `linkWorldData()` or reads EVEJS_TEST_WORLD. The two helpers that define the gate do not count,
// or every file that links reference data would look world-gated. A file that asks testEnv for
// `testWorld: true` turns the world on in either lane, so the fast lane already runs all of it.
const WORLD_GATE = /\blinkWorldData\s*\(|process\.env\.EVEJS_TEST_WORLD/;
const WORLD_FORCED = /\btestWorld\s*:\s*true\b/;
const GATE_DEFINERS = new Set(["helpers/referenceData.js", "helpers/testEnv.js"]);
const LOCAL_REQUIRE = /require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

function worldGatedFiles(files, { testsDir = TESTS_DIR, read = (file) => fs.readFileSync(file, "utf8") } = {}) {
  const sources = new Map();
  const source = (file) => {
    if (!sources.has(file)) {
      let text = null;
      try { text = read(file); } catch { text = null; }
      sources.set(file, text);
    }
    return sources.get(file);
  };
  const gated = (file, seen) => {
    const rel = path.relative(testsDir, file).split(path.sep).join("/");
    if (rel.startsWith("..") || GATE_DEFINERS.has(rel) || seen.has(file)) return false;
    seen.add(file);
    const text = source(file);
    if (text === null) return false;
    if (WORLD_GATE.test(text)) return true;
    for (const match of text.matchAll(LOCAL_REQUIRE)) {
      let target = path.resolve(path.dirname(file), match[1]);
      if (target.endsWith(".json")) continue;
      if (!target.endsWith(".js")) target += ".js";
      if (gated(target, seen)) return true;
    }
    return false;
  };
  return files.filter((file) => {
    const full = path.join(testsDir, file);
    const text = source(full);
    if (text !== null && WORLD_FORCED.test(text)) return false;
    return gated(full, new Set());
  });
}

function lanes(files, { gated = worldGatedFiles(files), restart = RESTART, slow = SLOW } = {}) {
  const present = new Set(files);
  const restartSet = new Set(restart.map((entry) => entry.file));
  const slowSet = new Set(slow.map((entry) => entry.file));
  const worldSet = new Set([...gated, ...restartSet]);
  return {
    fast: files.filter((file) => !restartSet.has(file)),
    world: files.filter((file) => worldSet.has(file) && !slowSet.has(file)),
    slow: files.filter((file) => slowSet.has(file)),
    missing: [...new Set([...restartSet, ...slowSet])].filter((file) => !present.has(file)).sort(),
  };
}

// file -> ms from a `{ rows: [{ file, ms }] }` document, the shape both the profiler's --json and
// the recorded timings use. Missing or malformed means unmeasured, never an error.
function readTimings(...paths) {
  const timings = new Map();
  for (const file of paths) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const row of (parsed && Array.isArray(parsed.rows) ? parsed.rows : [])) {
      if (row && typeof row.file === "string" && Number.isFinite(row.ms)) timings.set(row.file, row.ms);
    }
  }
  return timings;
}

function timingsPath(lane, dir = TIMINGS_DIR) {
  return path.join(dir, `${lane}.json`);
}

// Slowest first, unmeasured ahead of all of them: an unmeasured file might be a slow one, and a
// slow file started last is the tail ordering exists to remove. Ties break alphabetically so an
// unchanged tree issues the same command twice.
function orderFiles(files, timings) {
  return [...files].sort((left, right) => {
    const leftMs = timings.has(left) ? timings.get(left) : Infinity;
    const rightMs = timings.has(right) ? timings.get(right) : Infinity;
    if (leftMs !== rightMs) return rightMs - leftMs;
    return left.localeCompare(right);
  });
}

function recordTimings(lane, rows, dir = TIMINGS_DIR) {
  if (rows.length === 0) return;
  try {
    const target = timingsPath(lane, dir);
    let previous = [];
    try {
      previous = JSON.parse(fs.readFileSync(target, "utf8")).rows || [];
    } catch {
      previous = [];
    }
    const merged = new Map(previous.map((row) => [row.file, row]));
    const at = new Date().toISOString();
    for (const row of rows) merged.set(row.file, { ...row, at });
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ rows: [...merged.values()].sort((a, b) => b.ms - a.ms) }, null, 1)}\n`);
    fs.renameSync(temp, target);
  } catch (error) {
    process.stderr.write(`test-lanes: could not record timings for the ${lane} lane: ${error.message}\n`);
  }
}

function reporterArgs(destination) {
  return [
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${pathToFileURL(REPORTER).href}`,
    `--test-reporter-destination=${destination}`,
  ];
}

function buildArgs(files, { envFile, extraArgs = [], destination }) {
  return [
    `--env-file=${envFile}`,
    ...extraArgs,
    ...(destination ? reporterArgs(destination) : []),
    "--test",
    ...files.map((file) => `tests/${file}`),
  ];
}

// Windows refuses a command line over 32767 characters (ENAMETOOLONG), and the fast lane's file
// list alone passed that. The budget leaves room for the node path and quoting.
const COMMAND_LINE_BUDGET = process.platform === "win32" ? 30000 : Infinity;

// Split files, in order, into runs whose arguments fit the budget. Pure, so it is testable.
function batchFiles(files, argsFor, budget = COMMAND_LINE_BUDGET) {
  const batches = [];
  let current = [];
  for (const file of files) {
    const next = [...current, file];
    if (current.length > 0 && argsFor(next).join(" ").length > budget) {
      batches.push(current);
      current = [file];
    } else {
      current = next;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function runOnce(files, options, attempt) {
  fs.mkdirSync(TIMINGS_DIR, { recursive: true });
  const destination = path.join(TIMINGS_DIR, `run-${options.lane}-${process.pid}-${attempt}.json`);
  const batches = batchFiles(files, (batch) => [process.execPath, ...buildArgs(batch, { ...options, destination })]);
  let status = 0;
  const rows = [];
  for (const batch of batches) {
    const result = spawnSync(process.execPath, buildArgs(batch, { ...options, destination }), {
      cwd: SERVER_DIR,
      stdio: "inherit",
    });
    try {
      rows.push(...(JSON.parse(fs.readFileSync(destination, "utf8")).rows || []));
    } catch {
      // A run that wrote no report leaves its files without rows; its status still counts.
    }
    fs.rmSync(destination, { force: true });
    if (result.error) process.stderr.write(`test-lanes: could not run ${options.label}: ${result.error.message}\n`);
    const batchStatus = result.error ? 1 : (result.status === 0 ? 0 : (result.status || 1));
    if (status === 0) status = batchStatus;
  }
  return { status, rows };
}

function retryEnabled(env = process.env, argv = []) {
  if (argv.includes("--no-retry")) return false;
  return String(env.TEST_LANE_RETRY || "").trim() !== "0";
}

// Which files to retry after a failed run, or why not. Pure, so the decision is testable without
// running a lane.
function retryPlan(rows, status, { retry = true, limit = RETRY_LIMIT } = {}) {
  if (status === 0) return { files: [], reason: "passed" };
  const failed = rows.filter((row) => row.failed || row.fail > 0).map((row) => row.file).sort();
  if (!retry) return { files: [], reason: "retry is off" };
  if (failed.length === 0) return { files: [], reason: "the run failed outside any test file" };
  if (failed.length > limit) return { files: [], reason: `${failed.length} files failed, more than a flake` };
  return { files: failed, reason: "retry" };
}

function noteFlaky(lane, files) {
  try {
    fs.mkdirSync(TIMINGS_DIR, { recursive: true });
    const at = new Date().toISOString();
    fs.appendFileSync(
      path.join(TIMINGS_DIR, "flaky.jsonl"),
      files.map((file) => `${JSON.stringify({ at, lane, file })}\n`).join(""),
    );
  } catch {
    // The log is a convenience; the run's own output already named the files.
  }
}

// Run one step of a lane: record its timings, and retry the files that failed once.
// Returns `{ status, rows }`, rows being the first attempt's per-file counts.
function runStep({ label, lane, files, envFile, extraArgs = [], retry = true }) {
  if (files.length === 0) {
    // "Collected 0" is never a pass (AGENTS rule 28): report it as not run, non-zero.
    process.stdout.write(`\n=== ${label}: NOT RUN (no files to run) ===\n`);
    return { status: 1, rows: [], notRun: true };
  }
  process.stdout.write(`\n=== ${label}: ${files.length} file${files.length === 1 ? "" : "s"} ===\n`);
  const options = { label, lane, envFile, extraArgs };
  const first = runOnce(files, options, 1);
  recordTimings(lane, first.rows);
  const plan = retryPlan(first.rows, first.status, { retry });
  if (first.status === 0) return { status: 0, rows: first.rows };
  if (plan.files.length === 0) {
    process.stderr.write(`\n${label}: not retrying (${plan.reason})\n`);
    return { status: first.status, rows: first.rows };
  }
  process.stdout.write(
    `\n=== ${label}: ${plan.files.length} file(s) failed; running them once more: ${plan.files.join(", ")} ===\n`,
  );
  const second = runOnce(plan.files, options, 2);
  if (second.status !== 0) {
    process.stderr.write(`\n${label}: failed twice: ${plan.files.join(", ")}\n`);
    return { status: second.status, rows: first.rows };
  }
  noteFlaky(lane, plan.files);
  process.stdout.write(
    `\n${plan.files.map((file) => `FLAKY ${file}: failed, then passed on its own`).join("\n")}\n`
    + `(logged to ${path.relative(REPO_ROOT, path.join(TIMINGS_DIR, "flaky.jsonl"))})\n`,
  );
  return { status: 0, rows: first.rows };
}

// Build the doctrine catalog cache in one clean process before the run, so the files that need
// the catalog read it rather than each building it (server/tests/helpers/doctrineCatalogCache.js).
// A failure here costs speed, never a result: the tests build their own, as before.
function warmDoctrineCache(envFile) {
  const result = spawnSync(
    process.execPath,
    [`--env-file=${envFile}`, "tests/helpers/doctrineCatalogCache.js", "--warm"],
    { cwd: SERVER_DIR, encoding: "utf8" },
  );
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  if (result.status === 0) {
    process.stdout.write(`${output.split(/\r?\n/).pop()}\n`);
  } else {
    process.stderr.write(
      `test-lanes: the doctrine catalog cache was not warmed (exit ${result.status}); `
      + `files that need the catalog build their own.\n${output.split(/\r?\n/).slice(-5).join("\n")}\n`,
    );
  }
}

module.exports = {
  REPO_ROOT,
  SERVER_DIR,
  TESTS_DIR,
  TIMINGS_DIR,
  REPORTER,
  RETRY_LIMIT,
  RESTART,
  SLOW,
  testFiles,
  worldGatedFiles,
  lanes,
  readTimings,
  timingsPath,
  orderFiles,
  recordTimings,
  reporterArgs,
  buildArgs,
  batchFiles,
  retryEnabled,
  retryPlan,
  runStep,
  warmDoctrineCache,
};
