"use strict";

// The test-file preamble, in one place.
//
//   require("./helpers/testEnv")();                      // everything gated off
//   require("./helpers/testEnv")({ livingUniverse: true });
//
// **This must be the first require in a test file.** It throws if it is not,
// rather than letting the test run against a gate that is already too late to
// set — which is the whole reason it exists.
//
// ## What the preamble was
//
// 58 test files set `EVEJS_SPACE_RUNTIME_AUTOSTART`, 53 set
// `EVEJS_LIVING_UNIVERSE_ENABLED`, 48 `EVEJS_SKIP_NPC_STARTUP`, 29
// `EVEJS_LIVING_ECONOMY_ENABLED`, 17 `EVEJS_INDUSTRIAL_HIRELINGS_ENABLED`, and 71
// require `helpers/isolatedGameStore`. Clustering the exact text gave **17
// distinct orderings of the same four to six statements**, the commonest
// appearing verbatim in 18 files.
//
// ## Why the ordering is load-bearing even though it is arbitrary
//
// The order of the statements among themselves does not matter. What matters is
// that **all of them precede the first product require**:
//
//   * `config/manager.js` resolves the whole config from disk at require time,
//     so a gate flipped after that is flipped too late to be read.
//   * Space startup is explicit. The legacy spaceRuntime gate is still accepted
//     for existing callers, but importing the engine never starts its timer.
//   * `helpers/isolatedGameStore` self-executes on require, and `gameStore`
//     refuses to load in an unattested `node --test` process at all.
//
// None of that was enforced. Getting it wrong produced a passing test against a
// live gate, or a hanging runner, and neither says why. The `require.cache`
// check below turns both into an error naming the module that got in first.

const path = require("node:path");

// Off is the default for every gate, because a test that wants one on says so.
const GATES = Object.freeze({
  // Retired, and kept only as an accepted no-op: no file under `server/src`
  // reads it, so setting it either way changes nothing. It stays in the table
  // so the ~20 scripts and tests that still set it keep working unchanged, and
  // so this line is where somebody checking finds out it is inert rather than
  // deducing it from an empty grep. docs/SPACE-RUNTIME-STARTUP.md is the page
  // that says what replaced it.
  spaceRuntime: ["EVEJS_SPACE_RUNTIME_AUTOSTART", "0", "1"],
  npcStartup: ["EVEJS_SKIP_NPC_STARTUP", "1", "0"],
  livingUniverse: ["EVEJS_LIVING_UNIVERSE_ENABLED", "false", "true"],
  livingEconomy: ["EVEJS_LIVING_ECONOMY_ENABLED", "false", "true"],
  industrialHirelings: ["EVEJS_INDUSTRIAL_HIRELINGS_ENABLED", "false", "true"],
  // The X-Eve kernel has no switch since 1.0.2; off here means its stand-in (helpers/idleXEveKernel).
  xEve: ["EVEJS_X_EVE_ENABLED", "false", "true"],
  // Two blueprint policies, each with exactly one test that wants it on. They
  // are here rather than left inline so the "gates are set in one call" rule has
  // no exceptions — an exception is how seventeen orderings happened.
  blueprintOriginalsInUse: [
    "EVEJS_LIVING_ECONOMY_BLUEPRINT_ORIGINALS_IN_USE", "false", "true",
  ],
  blueprintOwnershipEnforced: [
    "EVEJS_LIVING_ECONOMY_BLUEPRINT_OWNERSHIP_ENFORCED", "false", "true",
  ],
});

// A lane switch rather than a subsystem gate, so it is not in GATES: the lane
// files (tests/world.env, tools/with-scratch-store.js --world) already turn it
// on, and forcing an "off" value here would switch the world lane off for every
// file. A file that must run its world-backed cases in either lane asks for it;
// otherwise the lane's own value is left alone.
const LANE_OPTIONS = Object.freeze({
  testWorld: ["EVEJS_TEST_WORLD", "1"],
  // The typed save store (mining save suites, C50).
  testStoreV35: ["EVEJS_TEST_STORE_V35", "1"],
  // The lane env files run with queued durable fences off (tight synchronous tick loops cannot wait
  // for a worker acknowledgment); the suites that test queueing turn them on.
  // true -> "1"; false -> "0" (the documented rollback switch, for the suite that pins the queue-off behaviour).
  durableFenceQueue: ["EVEJS_DURABLE_FENCE_QUEUE", "1", "0"],
  // b22 A2 step 3: the persistence worker's direct lane (journal + apply in one worker
  // transaction) is the production default, so it is the suite's default. A file that
  // tests the LEGACY main-thread journal path (enqueue/reconcile/outbox) says so with
  // persistenceDirect: false and a reason comment naming its direct-lane equivalent.
  persistenceDirect: ["EVEJS_PERSISTENCE_DIRECT", "1", "0"],
  // The lost-write detector (gameStore/mutationDetector.js). tests/quiet.env and
  // tests/world.env arm it for the lanes; a file that depends on it being armed,
  // even when run with a bare `node --test`, asks for it.
  mutationDetector: ["EVEJS_GAMESTORE_MUTATION_DETECTOR", "1", "0"],
});

// Gas fixture counts must be set before config reads them, beside the gates.
const SITE_OPTIONS = Object.freeze({
  universeSiteCountDefault: "EVEJS_UNIVERSE_SITE_COUNT_DEFAULT",
  universeSiteCountsByFamily: "EVEJS_UNIVERSE_SITE_COUNTS_BY_FAMILY",
});

// Output directories a test points at its own scratch path, set beside the gates
// so the "gates are set in one call" rule has no exceptions.
const PATH_OPTIONS = Object.freeze({
  runtimePerformanceDir: "EVEJS_RUNTIME_PERFORMANCE_DIR",
  // A scratch data root, for a test whose child process serves files out of it (imageEdgePilotPortraits).
  dataRoot: "EVEJS_DATA_ROOT",
  // Where luMonitor/server.js writes its bridge handshake: a scratch path, so a test beside a running server
  // never touches that server's real _local/luMonitor/bridge.json.
  luMonitorBridgeHandshake: "EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE",
});

// Tuning values a test sets for the product to read (b24: the budgeted mining diff's slice size).
const VALUE_OPTIONS = Object.freeze({
  budgetedDiffSliceBytes: "EVEJS_BUDGETED_DIFF_SLICE_BYTES",
  // #628: the write-path owner reclaim back-off, short so a recovery row reaches its recovery.
  ownerReclaimRetryMs: "EVEJS_OWNER_RECLAIM_RETRY_MS",
  // R-P1: the reclaim back-off is scheduler-only by default; the mechanism rows run as world and force it on (1).
  ownerReclaimRateLimit: "EVEJS_OWNER_RECLAIM_RATE_LIMIT",
  // The process a file runs its store as, for a test that drives an owner module
  // the way its own process does (corp wallet receipt trim: "wallet", with
  // walletAuthorityOwner "1" as the wallet worker sets it).
  gameStoreOwnerRole: "EVEJS_GAMESTORE_OWNER_ROLE",
  // The world persistence worker's writer gap after a long batch (ms; 0 = off), pinned so a chunking row does not wait for it.
  directWriterGapMs: "EVEJS_DIRECT_WRITER_GAP_MS",
  // The attested-store test hook that holds a persistence worker transaction (<point>:<table>:<ms>; 0 = off).
  directHold: "EVEJS_TEST_DIRECT_HOLD",
  walletAuthorityOwner: "EVEJS_WALLET_AUTHORITY_OWNER",
  // A config value pinned so the result does not depend on the tree config/xeve.json.
  walletReceiptTrimEnabled: "EVEJS_WALLET_RECEIPT_TRIM_ENABLED",
  // Markets lane D switch (pirate sell points): a file whose first product require reads the module config
  // sets it here, beside the gates, instead of by hand after the preamble (marketsADIntegration AD3).
  marketSellPointsEnabled: "EVEJS_LIVING_ECONOMY_MARKET_SELL_POINTS_ENABLED",
  directBusyRetryBudgetMs: "EVEJS_PERSISTENCE_DIRECT_BUSY_RETRY_BUDGET_MS",
  // How often an agent offers an LU mission instead of its own; the mission suites pin 100.
  missionsOfferSharePercent: "EVEJS_LU_MISSIONS_OFFER_SHARE_PERCENT",
  // Switches 1.0.2 retired: no product code reads them. alwaysOnSwitches.test.js sets the old "off" a player's
  // environment may still carry, to show that it changes nothing.
  retiredMiningMissions: "EVEJS_MINING_MISSIONS",
  retiredConflictProtection: "EVEJS_LIVING_CONFLICT_PROTECTION_ENABLED",
});

const HELPERS_DIR = __dirname;
const TESTS_DIR = path.dirname(HELPERS_DIR);
const SERVER_SRC = path.join(TESTS_DIR, "..", "src");

// Modules already loaded that make this call too late to mean anything.
//
// Anything under server/src is a product module: if one is in the cache, it has
// already read whatever it reads at require time. node internals, the test
// runner and the other helpers are not.
function alreadyLoadedProductModules() {
  const resolvedSrc = path.resolve(SERVER_SRC);
  return Object.keys(require.cache)
    .filter((loaded) => path.resolve(loaded).startsWith(resolvedSrc));
}

function assertNothingProductLoaded() {
  const loaded = alreadyLoadedProductModules();
  if (loaded.length === 0) return;

  const named = loaded
    .slice(0, 5)
    .map((file) => path.relative(path.join(TESTS_DIR, ".."), file).replace(/\\/g, "/"));
  throw new Error(
    "helpers/testEnv must be required BEFORE any product module. " +
    `${loaded.length} are already loaded, starting with:\n  ${named.join("\n  ")}\n` +
    "Their require-time reads have already happened, so the gates set here " +
    "would not be seen: config/manager.js resolves the whole config at require " +
    "time. Space startup is explicit, but config gates still need this ordering. Move the testEnv require to " +
    "the top of the file, above every other require.",
  );
}

/**
 * Set the gates, isolate the game store, and refuse to be called too late.
 *
 * `options` names the gates to turn ON; everything unnamed is off. Returns the
 * isolation record from `helpers/isolatedGameStore`, so a test that wants the
 * scratch directory does not need a second require to find it.
 *
 * Pass `{ isolate: false }` for the handful of pure-unit files that touch no
 * game store at all — they still want the gates, and paying for a scratch
 * directory they never write to is the one thing this helper could make worse.
 */
function setupTestEnv(options = {}) {
  assertNothingProductLoaded();

  const unknown = Object.keys(options)
    .filter((key) => key !== "isolate" &&
      !Object.prototype.hasOwnProperty.call(GATES, key) &&
      !Object.prototype.hasOwnProperty.call(LANE_OPTIONS, key) &&
      !Object.prototype.hasOwnProperty.call(SITE_OPTIONS, key) &&
      !Object.prototype.hasOwnProperty.call(PATH_OPTIONS, key) &&
      !Object.prototype.hasOwnProperty.call(VALUE_OPTIONS, key));
  if (unknown.length > 0) {
    // A typo'd gate name is a gate left at its default, which is a test passing
    // for the wrong reason. Named rather than ignored.
    throw new Error(
      `helpers/testEnv: unknown gate(s) ${unknown.join(", ")}. ` +
      `Known gates: ${[...Object.keys(GATES), ...Object.keys(LANE_OPTIONS), ...Object.keys(SITE_OPTIONS), ...Object.keys(PATH_OPTIONS), ...Object.keys(VALUE_OPTIONS)].join(", ")}.`,
    );
  }

  for (const [gate, [variable, offValue, onValue]] of Object.entries(GATES)) {
    process.env[variable] = options[gate] === true ? onValue : offValue;
  }

  if (process.env.EVEJS_PERSISTENCE_DIRECT === undefined && options.persistenceDirect === undefined) {
    process.env.EVEJS_PERSISTENCE_DIRECT = "1";
  }
  for (const [option, [variable, onValue, offValue]] of Object.entries(LANE_OPTIONS)) {
    if (options[option] === true) process.env[variable] = onValue;
    else if (options[option] === false && offValue !== undefined) process.env[variable] = offValue;
  }

  for (const [option, variable] of Object.entries(VALUE_OPTIONS)) {
    if (options[option] !== undefined) process.env[variable] = String(options[option]);
  }

  for (const [option, variable] of Object.entries(SITE_OPTIONS)) {
    if (options[option] !== undefined) process.env[variable] = option === "universeSiteCountsByFamily"
      ? JSON.stringify(options[option]) : String(options[option]);
  }

  if (options.xEve !== true) require("./idleXEveKernel")();

  // The lanes' cross-process doctrine catalog; nothing unless EVEJS_TEST_DOCTRINE_CACHE=1.
  require("./doctrineCatalogCache").install();

  // The store sets a safe telemetry default. A test may still name its
  // own scratch directory before the first telemetry import.
  const isolation = options.isolate === false ? null : require("./isolatedGameStore").isolation;
  for (const [option, variable] of Object.entries(PATH_OPTIONS)) {
    if (option === "runtimePerformanceDir" && !String(options[option] ?? "").trim()) continue;
    if (options[option] !== undefined) process.env[variable] = String(options[option]);
  }
  return isolation;
}

module.exports = setupTestEnv;
module.exports.GATES = GATES;
module.exports.alreadyLoadedProductModules = alreadyLoadedProductModules;
