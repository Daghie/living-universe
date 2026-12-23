"use strict";

const { isPending: isPersistencePending } = require("../_secondary/persistencePending");

/**
 * DATABASE CONTROLLER:
 * In-memory cached database layer.
 *
 * All tables are loaded into memory at startup. Reads are served
 * instantly from the cache. Writes update the cache immediately and
 * schedule a debounced flush to disk so hot write paths stay cheap while the
 * on-disk JSON files are still written through a safer recovery-friendly path.
 *
 * The public API (read / write / remove) is unchanged — every
 * consumer in the codebase works without modification.
 */

const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const path = require("path");
const fs = require("fs");
const { isDeepStrictEqual } = require("util");
const pc = require("picocolors");

const log = require("../utils/logger");
const mainThreadBlockLedger = require("../utils/mainThreadBlockLedger");
// LU #430a: opt-in waits share a deadline; ordinary custody fences retain 5 s.
const { sharedSyncWaitBudget } = require("../_secondary/persistenceSyncBudget");
const sqliteStore = require("./sqliteStore");
const rowSubsplit = require("./rowSubsplit");
const { createRockRows } = require("./rockRows");
const persistenceWorker = require("./persistenceWorker");
const persistenceLeasePolicy = require("./persistenceLeasePolicy");
const persistenceRoles = require("./persistenceRoles");
const storePaths = require("./storeRoot");
// b23 L6: bounded retry of failed saves at shutdown, and the marker the next boot reports.
const shutdownCommit = require("./shutdownCommit");
// Test-lane instrument, off unless a node:test process asks for it. See the
// module header for what it catches and why it is not on by default.
const mutationDetector = require("./mutationDetector");
const {
  stageFileAtomicSync,
  stageFileCopyAtomicSync,
} = require("../services/_shared/atomicFilePublication");
const {
  createLargeJsonArrayTableReader,
} = require("../services/_secondary/largeJsonArrayTableReader");
// One parsed copy of each large read-only static table, shared with referenceData.
const {
  offerSharedStaticTable,
  takeSharedStaticTable,
} = require("../services/_shared/staticTableShare");

// ── Config ──────────────────────────────────────────────────────────
// Path resolution lives in ./storeRoot so non-database consumers (the runtime
// image stores, admin tooling) can locate this install's data without loading
// the database layer.
const SOURCE_DATA_DIR = storePaths.SOURCE_DATA_DIR;
const LOCAL_DATABASE_ROOT = storePaths.LOCAL_DATABASE_ROOT;
const TEST_STORE_ATTESTATION_FILE = ".evejs-test-store-attestation.json";
// Both halves of "how do I open a throwaway store". `npm run test:isolated`
// used to be named here and has never existed in this tree, so the one error
// message that fires on the isolation guard named a command that does not run.
const CANONICAL_TEST_REQUIRE =
  'require("./helpers/isolatedGameStore") as the first line of the test file';
const CANONICAL_SCRIPT_COMMAND = "node tools/with-scratch-store.js <script.js>";
const TEST_STORE_CLEANUP_SYMBOL = Symbol.for("evejs.testStore.cleanupHooksInstalled");
const TEST_STORE_CLEANUP_IN_PROGRESS_SYMBOL = Symbol.for("evejs.testStore.cleanupInProgress");
const PROCESS_ROLE = persistenceRoles.configuredRole();
const OWNS_PERSISTENCE = PROCESS_ROLE !== persistenceRoles.ROLE.READER;
const PRODUCTION_OWNER_ROLES = new Set([
  persistenceRoles.ROLE.WORLD,
  persistenceRoles.ROLE.WALLET,
  persistenceRoles.ROLE.SCHEDULER,
]);

function realpathExisting(filePath) {
  const resolved = path.resolve(filePath);
  const missingSegments = [];
  let existingCandidate = resolved;

  while (true) {
    try {
      return path.resolve(
        fs.realpathSync.native(existingCandidate),
        ...missingSegments,
      );
    } catch (_) {
      const parent = path.dirname(existingCandidate);
      if (parent === existingCandidate) {
        return resolved;
      }
      missingSegments.unshift(path.basename(existingCandidate));
      existingCandidate = parent;
    }
  }
}

function samePath(left, right) {
  return path.resolve(realpathExisting(left)) === path.resolve(realpathExisting(right));
}

function isSubpath(candidate, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function pathsOverlap(left, right) {
  const resolvedLeft = realpathExisting(left);
  const resolvedRight = realpathExisting(right);
  return isSubpath(resolvedLeft, resolvedRight) || isSubpath(resolvedRight, resolvedLeft);
}

function protectedGameStoreRoots(attestation = null) {
  return [
    LOCAL_DATABASE_ROOT,
    path.resolve(SOURCE_DATA_DIR, ".."),
    process.env.EVEJS_TEST_STORE_BASELINE_ROOT,
    attestation && attestation.baselineRoot,
  ].filter(Boolean);
}

function isNodeTestLaunchFlag(arg) {
  const value = String(arg || "");
  return value === "--test" || value === "--test=true";
}

function isCurrentNodeTestRunnerProcess() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.NODE_TEST_WORKER_ID ||
      process.execArgv.some(isNodeTestLaunchFlag),
  );
}

function verifyNodeTestStoreAttestation() {
  const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR;
  const storeRoot = process.env.EVEJS_TEST_STORE_ROOT;
  if (
    process.env.EVEJS_TEST_STORE_ISOLATED !== "1" ||
    !dataDir ||
    !storeRoot
  ) {
    return false;
  }
  const attestationPath = path.resolve(
    process.env.EVEJS_TEST_STORE_ATTESTATION ||
      path.join(storeRoot, TEST_STORE_ATTESTATION_FILE),
  );
  if (!fs.existsSync(attestationPath)) {
    return false;
  }
  if (!isSubpath(realpathExisting(attestationPath), realpathExisting(storeRoot))) {
    return false;
  }
  if (!samePath(dataDir, path.join(storeRoot, "data"))) {
    return false;
  }
  if (!isSubpath(realpathExisting(dataDir), realpathExisting(storeRoot))) {
    return false;
  }
  try {
    const attestation = JSON.parse(fs.readFileSync(attestationPath, "utf8"));
    const attested =
      attestation.schemaVersion === 1 &&
      attestation.kind === "evejs-test-store" &&
      attestation.createdBy === "server/tests/helpers/isolatedGameStore.js" &&
      samePath(attestation.storeRoot, storeRoot) &&
      samePath(attestation.dataDir, dataDir);
    if (!attested) {
      return false;
    }
    const storeRealpath = realpathExisting(storeRoot);
    const dataRealpath = realpathExisting(dataDir);
    return !protectedGameStoreRoots(attestation).some((protectedRoot) =>
      pathsOverlap(storeRealpath, protectedRoot) || isSubpath(dataRealpath, realpathExisting(protectedRoot)));
  } catch (_) {
    // ignored: an attestation that cannot be checked does not mark a test store (fail closed)
    return false;
  }
}

function assertNodeTestIsolationBeforeOpen() {
  if (!isCurrentNodeTestRunnerProcess()) {
    return;
  }
  if (verifyNodeTestStoreAttestation()) {
    return;
  }
  throw new Error(
    "Refusing to import server/src/gameStore in an unisolated node:test process. " +
      `Isolate it before any product import: ${CANONICAL_TEST_REQUIRE}. ` +
      `For a one-off script rather than a test: ${CANONICAL_SCRIPT_COMMAND}`,
  );
}

function resolveDataDir() {
  assertNodeTestIsolationBeforeOpen();
  return storePaths.resolveDataDir();
}

const DATA_DIR = resolveDataDir();
if (
  PROCESS_ROLE === persistenceRoles.ROLE.STANDALONE &&
  !verifyNodeTestStoreAttestation()
) {
  const error = new Error(
    "GameStore standalone ownership is restricted to an attested isolated test store; use maintenance for an explicit offline writer",
  );
  error.code = "GAMESTORE_STANDALONE_REQUIRES_ISOLATION";
  throw error;
}
const FLUSH_DELAY_MS = 2000; // debounce: flush 2s after last write
// A small number of transaction-oriented domains coordinate their own
// durability barriers. Their writes still become dirty immediately, but an
// ordinary debounce must not bypass the domain's source-before-sink ordering.
const manualFlushTables = new Set();
const tableFlushPrerequisites = new Map();
const activeTableFlushPrerequisites = new Set();
// A table written more often than the debounce would otherwise never flush
// while play continues. Its first unsaved write starts this deadline, and the
// debounce never pushes the flush past it.
const FLUSH_MAX_WAIT_MS = 10_000;
// A failed flush is retried after twice the previous wait (4 s, 8 s, ...), up
// to this cap, until a flush of that table succeeds.
const FLUSH_RETRY_MAX_DELAY_MS = 60_000;
const RECOVERABLE_EMPTY_TABLES = new Set([
  "capsuleerRecoveryState",
  "crimewatchRuntime",
  "npcRuntimeState",
  "liveEventRuntime",
  "industrialHirelingContracts",
  "xEveRuntime",
  "npcControlState",
  "npcEntities",
  "npcModules",
  "npcCargo",
  "npcRuntimeControllers",
  "npcWrecks",
  "npcWreckItems",
  "wormholeRuntimeState",
  "probeRuntimeState",
  "dungeonRuntimeState",
  "missionRuntimeState",
  "researchRuntimeState",
  "planetRuntimeState",
  "planetOrbitalState",
]);
// ────────────────────────────────────────────────────────────────────

// ── SQLite-backed tables (incremental migration off per-table JSON) ──
// Tables listed here persist to a single SQLite database — one SQL table
// each, keyed by top-level entity — instead of a data.json file. Reads and
// writes still flow through the in-memory cache and the same public API;
// only the durable backend differs. To migrate a table: add its name here
// and run migrateJsonToSqlite.js to seed its existing rows.
const SQLITE_TABLES = new Set([
  // Port 261126.2: stock modules whose tables stock classifies runtime (tableOwnership) but left off this set; the
  // ownership guard holds "runtime iff SQLite", so they ride the SQLite lane (worker, save fence) like every runtime table.
  "securityTagExchanges",
  "accessGroupAudit",
  // First wave: clean flat {id → record} maps.
  "skillPlans",
  "skillQueues",
  "skillTradingState",
  "skills",
  "characters",
  "items",
  "raffles",
  "marketEscrow",
  // Second wave: remaining runtime tables not persistence-tested via data.json.
  "corporationRuntime",
  "alliances",
  "bookmarkFolders",
  "bookmarkGroups",
  "bookmarkKnownFolders",
  "bookmarks",
  "calendarEvents",
  "calendarResponses",
  "characterEnergyState",
  "corporationBills",
  "corporationGoals",
  "industryBlueprintState",
  "industryRuntime",
  "insuranceContracts",
  "killRights",
  "killmails",
  "mail",
  "mapTelemetry",
  "moduleGroupingState",
  "notifications",
  "npcEntities",
  "npcModules",
  "npcRuntimeControllers",
  "planetOrbitalState",
  "planetRuntimeState",
  "playerBounties",
  "rafflesRuntime",
  "savedFittings",
  "shipCosmetics",
  "shipSkinComponentRuntime",
  "shipSkinDraftRuntime",
  "shipSkinSequencingRuntime",
  "shipSkinThirdPartyRuntime",
  "dynamicResourceRuntime",
  "solarSystemInterferenceState",
  "structurePaintwork",
  "structureProfiles",
  "structureTetherRestrictions",
  "structures",
  "wormholeRuntimeState",
  // Third wave: empty / created-on-demand runtime tables (no legacy rows yet).
  "accessGroups",
  "bookmarkRuntimeState",
  "bookmarkSubfolders",
  "characterExpertSystems",
  "characterNotes",
  "corpSkillPlans",
  "contrabandPenalties",
  "customsInspectionCases",
  "crimewatchRuntime",
  "contractSettlements",
  "reprocessingSettlements",
  "missionRewardSettlements",
  "planetaryCustomsSettlements",
  "corporationLiquidations",
  "corporationFoundings",
  "allianceFoundings",
  "allianceDepartures",
  "corporationVotes",
  "achievements",
  "freelanceProjects",
  "dailyGoals",
  "homefrontReplay",
  "observatoryFlashpointReplay",
  "incursionReplay",
  "incursionLifecycle",
  "evermarkEntitlements",
  "evermarkPurchases",
  "lpStorePurchases",
  "industryFacilityState",
  "industryInstallSettlements",
  "jumpCloneActivationSettlements",
  "jumpBridgeSettlements",
  "industryJobs",
  "lpWallets",
  "marketRuntime",
  "miningLedger",
  "newEdenStore",
  "newEdenStorePurchaseSettlements",
  "newEdenStoreRuntime",
  "projectDiscoveryState",
  "npcControlState",
  "npcRuntimeState",
  "npcSpawnSites",
  "pendingNpcBounties",
  "probeRuntimeState",
  "reprocessingFacilityState",
  "repairOperations",
  "sharedBookmarkFolders",
  "shipLogoFittings",
  "scheduledJobs",
  "shipSelfDestructs",
  "breacherPodDeaths",
  "campaignTrailProgress",
  "eventLifecycle",
  "fwOpenReplay",
  "structureAssetSafety",
  "structureDeliveryRuntime",
  "tradeRuntime",
  "walletAuthorityState",
  // Fourth wave: tables that appear in persistence-style tests (verified the
  // tests seed via data.json fixtures / assert via the service, not by reading
  // the file back, so auto-seed keeps them green).
  "shipDirt",
  "shipKillCounters",
  // Tables whose tests save/restore the source data.json or read it read-only
  // for report parity — both unaffected because the source file is untouched.
  "moonExtractions",
  "overviewSharedPresets",
  "sharedSettings",
  "sovereignty",
  "dungeonRuntimeState",
  "miningCustodyState",
  "miningMissionState",
  "phantomBidState",
  "livingCorporationStock",
  "capsuleerRecoveryState",
  "miningRuntimeState",
  "miningCargoCommits",
  "missionRuntimeState",
  "researchRuntimeState",
  // Final pair: accountLoginPersistenceParity now proves persistence by reading
  // the SQLite row back instead of the legacy data.json file.
  "accounts",
  "identityState",
  // Backfill (2026-06-25): runtime tables missed by the earlier waves. They
  // share the exact persistence path as their already-migrated siblings —
  // npcCargo/npcWrecks/npcWreckItems go through nativeNpcStore like
  // npcEntities/npcModules; corporations through corporationState like
  // corporationRuntime/alliances — and were simply never added. Seed existing
  // rows with: node src/gameStore/migrateJsonToSqlite.js <table...>
  "npcCargo",
  "npcWrecks",
  "npcWreckItems",
  "corporations",
  // Chat runtime state previously lived in _secondary/data/chat JSON/JSONL
  // sidecars. Keep it in the same SQLite runtime backend as the rest of the
  // mutable world state.
  "chatState",
  "chatStaticContracts",
  "chatBacklog",
  "contractRuntime",
  "abyssalFilamentCompensations",
  "abyssalRecoveryTombstones",
  "voidSystemLeases",
  "jumpCloneInstallSettlements",
  "industrialHirelingContracts",
  "liveEventRuntime",
  "livingEconomyEventJournal",
  "xEveRuntime",
  // Family estate. These three were runtime state persisted as per-table JSON
  // and classified nowhere, which made them the only counterexample to the
  // ownership map's "a table is runtime iff it is in SQLITE_TABLES" invariant
  // (2026-08-28-estate-tables-are-unclassified). Two are single-document
  // tables written at `/` and the third is a {characterID -> record} map, so
  // all three take the same shape as their already-migrated siblings
  // (crimewatchRuntime, playerBounties, structureProfiles).
  "familyEstateClaimState",
  "familyEstateProjectState",
  "familyEstatePrologueState",
  // Moon ore fields left by fractured moon chunks, one row per field.
  "moonMiningFields",
  // Synthetic NPC members of player corporations, one row per member.
  "playerCorpMembers",
  // LU Corp's corp industry and work, member history and career ladders.
  "playerCorpPlanning",
  "playerCorpMemberStats",
  "playerCorpCareers",
  // LU Corp: the record of each keyed drop into a corp hangar, one row per corporation.
  "playerCorpHangarDrops",
]);
// Read row by row, as services/_shared/staticJsonTableReader.js reads the same tables, so the
// parsed copy the two share is the lean one.
const { LARGE_JSON_ARRAY_TABLES } = require("../services/_shared/staticJsonTableReader");
const largeJsonArrayTableReader = createLargeJsonArrayTableReader({ fs });
// Static tables nothing reads through this store, so preloadAll leaves them on disk until a read
// asks (ensureCached loads any table on first use). Their readers parse the file themselves:
// services/dungeon/dungeonAuthorityPayload.js and services/nodegraph/nodeGraphAuthority.js
// (dungeonAuthority, dungeonClientContent) and services/_shared/referenceData.js (typeDogma, which
// it normalizes into a different object). Preloading them held a second, unread parse of each:
// ~200 MB for dungeonAuthority alone.
const LAZY_STATIC_TABLES = new Set(["dungeonAuthority", "dungeonClientContent", "typeDogma"]);
const SQLITE_DB_PATH = path.resolve(DATA_DIR, "..", "gamestore.sqlite");
// A standalone owner's lease is a fence against nobody.
//
// The role is only reachable from an attested throwaway store -- a directory the
// process created under the OS temp directory, that no other process knows the
// path of, and that `persistenceOwnerAcquireOptions` already grants
// `forceTakeover` on for exactly that reason. The production default
// exists so a successor can take a *dead* server's store; here there is no
// successor and nothing to take.
//
// What 30 seconds did instead was fence the world lane against itself. Several
// world-lane test files run 30-40 seconds of largely synchronous cases, which
// starves the renewal timer, and the next store read after expiry threw
// PERSISTENCE_OWNER_STALE naming a test that was fine rather than the long one
// that overran. Ten minutes puts the cliff past any test in the suite;
// `keepStandaloneLeaseAlive` below is what stops it being a cliff at all.
const STANDALONE_LEASE_MS = 600_000;
const PERSISTENCE_OWNER_LEASE_MS = persistenceLeasePolicy.configuredLeaseMs(
  process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS ||
    (PROCESS_ROLE === persistenceRoles.ROLE.STANDALONE ? STANDALONE_LEASE_MS : undefined),
);
const PERSISTENCE_OWNER_ACQUIRE_WAIT_MS =
  persistenceLeasePolicy.configuredAcquisitionWaitMs(
    process.env.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS,
    PERSISTENCE_OWNER_LEASE_MS,
  );
const PERSISTENCE_OWNER_RENEW_MS = Math.max(
  1_000,
  Math.floor(PERSISTENCE_OWNER_LEASE_MS / 3),
);
// #628 (b31): while the lease is expired and the database is busy, every store
// write in this process used to run its own owner-row reclaim -- a BEGIN
// IMMEDIATE that waits the full 5 s busy_timeout on the calling thread, then
// throws the raw SqliteError. At 10k the scheduler helper's dispatch pass met
// exactly that and the error ended the process. The write path now tries the
// reclaim at most once per window (1 s, doubling to 8 s while unreachable,
// cleared by a recovery on any path), waits 250 ms on the lock for it, and
// refuses with a typed, retryable PERSISTENCE_OWNER_UNREACHABLE. The lease
// keeper and the shutdown flush keep the 5 s reclaim: they must win eventually.
// EVEJS_OWNER_RECLAIM_RATE_LIMIT=0 restores the old per-write 5 s reclaim (see R-P1 below: scheduler role only).
// R18 R-P1: scoped to the scheduler role (the #628 case). Wallet and world keep the per-write 5 s reclaim and
// the raw busy error: their callers do not retry a typed refusal, and a refused wallet write is a money path.
// =1 forces it on for every role (tests of the mechanism); =0 forces it off.
const OWNER_RECLAIM_RATE_LIMIT = process.env.EVEJS_OWNER_RECLAIM_RATE_LIMIT === "1" ||
  (process.env.EVEJS_OWNER_RECLAIM_RATE_LIMIT !== "0" && PROCESS_ROLE === persistenceRoles.ROLE.SCHEDULER);
const OWNER_RECLAIM_RETRY_MS = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_OWNER_RECLAIM_RETRY_MS)) || 1_000,
);
const OWNER_RECLAIM_RETRY_MAX_MS = Math.max(OWNER_RECLAIM_RETRY_MS, 8_000);
const OWNER_RECLAIM_BUSY_TIMEOUT_MS = 250;
// performance.now(), not Date.now(): the window is a wall wait, and lease tests
// move Date.now() by minutes.
let ownerReclaimRetryAt = 0;
let ownerReclaimRetryDelayMs = 0;
let ownerReclaimLastCause = null;
// Only supervised production roles need an identity that survives an ordered
// child restart. Offline maintenance and isolated standalone processes must
// never collapse into one owner merely because a shell exported a static ID.
const PERSISTENCE_OWNER_INSTANCE = String(
  PRODUCTION_OWNER_ROLES.has(PROCESS_ROLE)
    ? process.env.EVEJS_GAMESTORE_OWNER_INSTANCE ||
      `${PROCESS_ROLE}:${process.pid}:${crypto.randomUUID()}`
    : `${PROCESS_ROLE}:${process.pid}:${crypto.randomUUID()}`,
);
let sqliteRecoveryRequired = true;
let persistenceCallbacksReady = false;
let persistenceOwnerFence = null;
let persistenceOwnerRenewTimer = null;
let persistenceOwnerFailure = null;
// Non-null only while flushAllSync is writing, and only after the owner row
// itself confirmed the role is still ours. See assertPersistenceOwnerHealthy.
let shutdownFlushFence = null;
const persistenceOwnerLostListeners = new Set();

if (OWNS_PERSISTENCE) {
  persistenceWorker.configureOwner({
    role: PROCESS_ROLE,
    instanceId: PERSISTENCE_OWNER_INSTANCE,
  });
}

function stopPersistenceOwnerRenewal() {
  persistenceWorker.stopOwnerLease();
  if (persistenceOwnerRenewTimer) {
    clearInterval(persistenceOwnerRenewTimer);
    persistenceOwnerRenewTimer = null;
  }
}

function persistenceOwnerError(error, fallbackCode) {
  const normalized = error instanceof Error
    ? error
    : new Error(String(error || "persistence owner failure"));
  if (!normalized.code && fallbackCode) normalized.code = fallbackCode;
  return normalized;
}

function failPersistenceOwner(error) {
  if (persistenceOwnerFailure) return;
  stopPersistenceOwnerRenewal();
  persistenceOwnerFailure = persistenceOwnerError(
    error,
    "PERSISTENCE_OWNER_LEASE_LOST",
  );
  dbErr(
    `persistence owner lease lost for ${PROCESS_ROLE}: ` +
      `${persistenceOwnerFailure.message}`,
  );

  // A fenced authority must not continue accepting state-changing traffic.
  // The process entry point decides what that means for the process: the
  // production owners shut down and exit 1 (ownerProcessShutdown.js); test
  // and maintenance processes surface the stored error to their next mutation.
  const failure = persistenceOwnerFailure;
  setImmediate(() => {
    for (const listener of persistenceOwnerLostListeners) {
      try {
        listener(failure);
      } catch (listenerError) {
        dbWarn(`persistence owner loss listener failed: ${listenerError.message}`);
      }
    }
  });
}

// Stock 261130.2: true only for the exact error this process stored when it lost its
// persistence owner lease. Stock call sites (space runtime tick, dungeon ticker, durable
// scheduler worker) swallow that one error so the owner shutdown can fence the process.
function isPersistenceOwnerFailure(error) {
  return persistenceOwnerFailure !== null && error === persistenceOwnerFailure;
}

// Subscribes to the loss of this process's persistence owner lease. A listener
// added after the loss is told at once. Returns an unsubscribe function.
function onPersistenceOwnerLost(listener) {
  if (typeof listener !== "function") {
    throw new TypeError("onPersistenceOwnerLost requires a function");
  }
  persistenceOwnerLostListeners.add(listener);
  if (persistenceOwnerFailure) {
    const failure = persistenceOwnerFailure;
    setImmediate(() => {
      if (persistenceOwnerLostListeners.has(listener)) listener(failure);
    });
  }
  return () => persistenceOwnerLostListeners.delete(listener);
}

function renewPersistenceOwnerLeaseNow() {
  assertPersistenceOwnerHealthy();
  if (!OWNS_PERSISTENCE || !persistenceOwnerFence) {
    throw persistenceOwnerError(
      `persistence owner ${PROCESS_ROLE} has no acquired lease to renew`,
      "PERSISTENCE_OWNER_FENCE_REQUIRED",
    );
  }
  try {
    persistenceOwnerFence = persistenceWorker.renewOwner(SQLITE_DB_PATH, {
      leaseMs: PERSISTENCE_OWNER_LEASE_MS,
    });
  } catch (error) {
    if (error && error.code === "PERSISTENCE_OWNER_STALE") {
      const recovery = reclaimOwnerRowIfUnclaimed();
      if (recovery.outcome === "recovered") return { ...recovery.fence };
      if (recovery.outcome === "superseded") {
        failPersistenceOwner(recovery.error);
        throw persistenceOwnerFailure;
      }
      // Busy storage says nothing about ownership. The caller retries while
      // each durable transaction continues to require a live owner row.
      throw recovery.error || error;
    }
    throw error;
  }
  if (!persistenceOwnerFence) {
    throw persistenceOwnerError(
      `persistence owner ${PROCESS_ROLE} renewal returned no fence`,
      "PERSISTENCE_OWNER_RENEW_FAILED",
    );
  }
  return { ...persistenceOwnerFence };
}

function renewPersistenceOwnerLease() {
  if (!persistenceOwnerFence || persistenceOwnerFailure) return;
  try {
    renewPersistenceOwnerLeaseNow();
  } catch (error) {
    const leaseExpiresAt = Number(
      persistenceOwnerFence && persistenceOwnerFence.leaseExpiresAt,
    );
    if (
      error &&
      error.code !== "PERSISTENCE_OWNER_STALE" &&
      Number.isFinite(leaseExpiresAt) &&
      Date.now() < leaseExpiresAt
    ) {
      dbWarn(
        `persistence owner lease renewal deferred for ${PROCESS_ROLE}: ` +
          `${error.message}`,
      );
      return;
    }
    // The lease ran out, but that only fences us if somebody else took the role.
    // Under a long checkpoint the renewal never reached the database at all, and
    // shutting the server down for that loses state nothing was competing for.
    const { outcome } = reclaimOwnerRowIfUnclaimed();
    if (outcome === "superseded") {
      failPersistenceOwner(error);
      return;
    }
    dbWarn(
      `persistence owner lease for ${PROCESS_ROLE} lapsed without being ` +
        `claimed by anyone else (${outcome}); keeping the role: ${error.message}`,
    );
  }
}

function startPersistenceOwnerRenewal() {
  if (persistenceOwnerRenewTimer || !persistenceOwnerFence) return;
  // Port 261126.2 F1e-a (G1-B6: world/wallet/scheduler renews queued 5.0 s behind long worker transactions): a production role's lease is kept by the
  // persistence worker's own lease keeper (startOwnerLease in acquirePersistenceOwner), which publishes the expiry the main health check reads. A second
  // renewal from the game thread only waits for the write lock behind the worker's batches. Standalone keeps this interval (no keeper).
  if (PRODUCTION_OWNER_ROLES.has(PROCESS_ROLE)) return;
  persistenceOwnerRenewTimer = setInterval(
    renewPersistenceOwnerLease,
    PERSISTENCE_OWNER_RENEW_MS,
  );
  if (typeof persistenceOwnerRenewTimer.unref === "function") {
    persistenceOwnerRenewTimer.unref();
  }
}

// Long synchronous startup/shutdown loops prevent the interval above from
// running. Refresh near expiry at explicit table boundaries so a healthy owner
// does not self-fence merely because JavaScript could not service the timer.
function renewPersistenceOwnerLeaseAtBoundary() {
  if (!persistenceOwnerFence) return null;
  assertPersistenceOwnerHealthy();
  persistenceOwnerFence = persistenceWorker.getOwnerFence() || persistenceOwnerFence;
  const leaseExpiresAt = Number(persistenceOwnerFence.leaseExpiresAt);
  if (
    Number.isFinite(leaseExpiresAt) &&
    leaseExpiresAt - Date.now() <= PERSISTENCE_OWNER_RENEW_MS
  ) {
    return renewPersistenceOwnerLeaseNow();
  }
  return { ...persistenceOwnerFence };
}

function persistenceOwnerAcquireOptions() {
  return {
    leaseMs: PERSISTENCE_OWNER_LEASE_MS,
    waitForAvailableMs: PRODUCTION_OWNER_ROLES.has(PROCESS_ROLE)
      ? PERSISTENCE_OWNER_ACQUIRE_WAIT_MS
      : 0,
    // Standalone is available only for attested isolated tests. Those tests
    // deliberately simulate hard process loss and need immediate disposable
    // takeover; production roles always respect the durable lease.
    forceTakeover: PROCESS_ROLE === persistenceRoles.ROLE.STANDALONE,
    adoptLegacyTables: persistenceRoles.tablesOwnedByRole(
      PROCESS_ROLE,
      SQLITE_TABLES,
    ),
  };
}

function acquirePersistenceOwner(options = {}) {
  if (!OWNS_PERSISTENCE) return null;
  if (persistenceOwnerFailure) throw persistenceOwnerFailure;
  if (persistenceOwnerFence) {
    assertPersistenceOwnerHealthy();
    if (options.validateDurable !== true) return persistenceOwnerFence;
  }

  const firstAcquisition = !persistenceOwnerFence;
  if (!gameStoreShutdownPromise) persistenceWorker.reopenWrites();
  persistenceOwnerFence = persistenceWorker.acquireOwner(
    SQLITE_DB_PATH,
    persistenceOwnerAcquireOptions(),
  );
  if (PRODUCTION_OWNER_ROLES.has(PROCESS_ROLE)) {
    persistenceOwnerFence = persistenceWorker.startOwnerLease(
      SQLITE_DB_PATH,
      {
        leaseMs: PERSISTENCE_OWNER_LEASE_MS,
        renewMs: PERSISTENCE_OWNER_RENEW_MS,
      },
    );
  }
  startPersistenceOwnerRenewal();
  if (firstAcquisition) {
    dbLog(
      `acquired persistence owner ${PROCESS_ROLE} epoch=${persistenceOwnerFence.epoch} ` +
        `instance=${PERSISTENCE_OWNER_INSTANCE} leaseMs=${PERSISTENCE_OWNER_LEASE_MS}`,
    );
  }
  return persistenceOwnerFence;
}

function requirePersistenceOwnerFence() {
  assertPersistenceOwnerHealthy();
  const fence = persistenceWorker.getOwnerFence();
  if (!fence) {
    throw persistenceOwnerError(
      `persistence owner ${PROCESS_ROLE} has not been acquired`,
      "PERSISTENCE_OWNER_FENCE_REQUIRED",
    );
  }
  return fence;
}

// Keep a standalone owner's lease alive from the work rather than from a timer.
//
// Standalone is the attested-throwaway role: the store is a directory this
// process created under the OS temp directory, no other process can reach it,
// and `persistenceOwnerAcquireOptions` already sets `forceTakeover` for exactly
// that reason. So an expired standalone lease never means somebody else took the
// store. It means one thing only -- that JavaScript never got round to servicing
// the renewal interval.
//
// Which is what the world lane does to it. `node --test` runs the test files in
// parallel; each one boots a scene and then runs thirty to forty seconds of
// largely synchronous cases, and the ten-second interval
// `startPersistenceOwnerRenewal` sets cannot fire inside that. The lease lapses,
// the next store read fences the process, and the error names whichever test
// happened to touch the store next rather than the long-running one that overran
// it -- so a red run reads as a broken change. On identical code the lane failed
// 2, then 7, then 20+, then 0 tests.
//
// Every store operation already passes through the health check below, so
// renewing here means the lease is extended by the work that is holding it up.
// Production roles instead reclaim the exact durable epoch and instance below.
function keepStandaloneLeaseAlive(fence) {
  if (!OWNS_PERSISTENCE) return false;
  if (PROCESS_ROLE !== persistenceRoles.ROLE.STANDALONE) return false;
  const leaseExpiresAt = Number(fence && fence.leaseExpiresAt);
  if (!Number.isFinite(leaseExpiresAt)) return false;
  const remainingMs = leaseExpiresAt - Date.now();
  if (remainingMs > PERSISTENCE_OWNER_RENEW_MS) return false;

  try {
    if (remainingMs > 0) {
      persistenceOwnerFence = persistenceWorker.renewOwner(SQLITE_DB_PATH, {
        leaseMs: PERSISTENCE_OWNER_LEASE_MS,
      });
      return true;
    }
    // A renewal is refused once the row has expired, so take the lease back
    // instead. There is nothing to take it back from.
    persistenceOwnerFence = persistenceWorker.acquireOwner(
      SQLITE_DB_PATH,
      persistenceOwnerAcquireOptions(),
    );
    return true;
  } catch (error) {
    // Fall through to the fence below, which reports the original condition.
    return false;
  }
}

// Ask the owner row directly whether this role was taken over, rather than
// trusting a lease that a slow checkpoint may simply have starved. Returns the
// refreshed fence when the role is still ours, null when it is not or when the
// database cannot answer -- in both of those cases the caller stays fenced.
//
// Used by the lease keeper as its last chance before declaring a loss, and by
// the shutdown flush before it writes. Both need the same distinction: a lease
// we could not renew in time is not a role somebody else has claimed.
// Three outcomes, and only one of them justifies fencing this process:
//   "recovered"   the row still names us, lease extended, carry on
//   "superseded"  the row names somebody else, so we really have lost the role
//   "unreachable" the database did not answer, so we learned nothing
//
// "unreachable" is the expected answer while storage is stalled, because the
// reclaim is itself a write waiting on the lock the renewal just failed to get.
// Treating silence as a takeover is the bug: it shuts down a server whose role
// nothing was competing for, and discards the state it was holding.
function reclaimOwnerRowIfUnclaimed(options = {}) {
  if (!OWNS_PERSISTENCE || !persistenceOwnerFence) {
    return { outcome: "unreachable", fence: null };
  }
  try {
    const fence = persistenceWorker.reclaimOwnerIfUnclaimed(SQLITE_DB_PATH, {
      leaseMs: PERSISTENCE_OWNER_LEASE_MS,
      // #628: only the rate-limited write-path reclaim passes a short wait.
      ...(options.busyTimeoutMs ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
    });
    if (!fence) return { outcome: "unreachable", fence: null };
    persistenceOwnerFence = fence;
    clearOwnerReclaimBackoff();
    return { outcome: "recovered", fence };
  } catch (error) {
    if (error && error.code === "PERSISTENCE_OWNER_SUPERSEDED") {
      return { outcome: "superseded", fence: null, error };
    }
    return { outcome: "unreachable", fence: null, error };
  }
}

// renewPersistenceOwnerLeaseAtBoundary throws, and throwing between tables is
// what abandoned the remaining ones. Called before each table so a reclaim that
// was unreachable when the flush began can still succeed once storage frees up
// -- the tables after it then write normally instead of inheriting the failure.
function ensureShutdownFlushLease() {
  const leaseExpiresAt = Number(
    shutdownFlushFence && shutdownFlushFence.leaseExpiresAt,
  );
  if (
    Number.isFinite(leaseExpiresAt) &&
    leaseExpiresAt - Date.now() > PERSISTENCE_OWNER_RENEW_MS
  ) {
    return;
  }
  const { outcome, error } = reclaimOwnerRowIfUnclaimed();
  if (outcome === "recovered") {
    shutdownFlushFence = persistenceOwnerFence;
    return;
  }
  // Without proven ownership the ordinary gate applies again, so the attempt
  // below fails the same way it would have before rather than writing blind.
  shutdownFlushFence = null;
  if (outcome === "superseded") {
    dbErr(
      `shutdown flush stopping: the ${PROCESS_ROLE} role was taken over ` +
        `(${error ? error.message : "superseded"})`,
    );
  }
}

function assertPersistenceOwnerHealthy() {
  // The shutdown flush re-reads the owner row before it writes anything and
  // clears this again the moment it finishes. While it is set, that row is
  // better evidence than the cached failure below: it says in the database that
  // nobody else has claimed this role, whereas persistenceOwnerFailure only says
  // a renewal did not get the write lock in time. Refusing the flush on the
  // weaker evidence is what loses the state we are shutting down to save.
  if (shutdownFlushFence) return;
  if (persistenceOwnerFailure) throw persistenceOwnerFailure;
  const ownerError = persistenceWorker.getOwnerError();
  if (ownerError) {
    failPersistenceOwner(ownerError);
    throw persistenceOwnerFailure;
  }
  const fence = persistenceWorker.getOwnerFence();
  if (keepStandaloneLeaseAlive(fence)) return;
  const leaseExpiresAt = Number(fence && fence.leaseExpiresAt);
  if (
    fence &&
    Number.isFinite(leaseExpiresAt) &&
    Date.now() >= leaseExpiresAt
  ) {
    // #628: inside the window, refuse at once without touching the database.
    if (OWNER_RECLAIM_RATE_LIMIT && ownerReclaimLastCause && performance.now() < ownerReclaimRetryAt) {
      throw ownerUnreachableError(fence, leaseExpiresAt, ownerReclaimLastCause);
    }
    const recovery = reclaimOwnerRowIfUnclaimed(
      OWNER_RECLAIM_RATE_LIMIT ? { busyTimeoutMs: OWNER_RECLAIM_BUSY_TIMEOUT_MS } : {},
    );
    if (recovery.outcome === "recovered") return;
    if (recovery.outcome === "superseded") {
      failPersistenceOwner(recovery.error);
      throw persistenceOwnerFailure;
    }
    // R18 R-P1: the typed refusal is part of the scheduler-scoped back-off; other roles keep the old answer.
    if (recovery.error && OWNER_RECLAIM_RATE_LIMIT) {
      noteOwnerReclaimUnreachable(recovery.error);
      throw ownerUnreachableError(fence, leaseExpiresAt, recovery.error);
    }
    const error = persistenceOwnerError(
      new Error(
        `persistence owner ${PROCESS_ROLE} epoch ${fence.epoch} lease expired`,
      ),
      "PERSISTENCE_OWNER_STALE",
    );
    error.ownerRole = PROCESS_ROLE;
    error.ownerEpoch = fence.epoch;
    error.leaseExpiresAt = leaseExpiresAt;
    // Refuse this operation until ownership can be proved, retaining dirty
    // state and the outbox. A clock expiry alone must not stop the process.
    throw recovery.error || error;
  }
  // #628 N1.2: a live lease (the keeper renewed it, any path) ends the back-off,
  // so a later lapse starts with a real attempt rather than an old window.
  if (ownerReclaimLastCause) clearOwnerReclaimBackoff();
}

function clearOwnerReclaimBackoff() {
  ownerReclaimRetryAt = 0;
  ownerReclaimRetryDelayMs = 0;
  ownerReclaimLastCause = null;
}

function noteOwnerReclaimUnreachable(cause) {
  ownerReclaimRetryDelayMs = ownerReclaimRetryDelayMs
    ? Math.min(OWNER_RECLAIM_RETRY_MAX_MS, ownerReclaimRetryDelayMs * 2)
    : OWNER_RECLAIM_RETRY_MS;
  ownerReclaimRetryAt = performance.now() + ownerReclaimRetryDelayMs;
  ownerReclaimLastCause = cause;
}

// Same refusal as before (nothing is written without proven ownership), with a
// code callers can test. The message keeps the cause's text, so "database is
// locked" still reads as busy to isSqliteBusyError and to the logs.
function ownerUnreachableError(fence, leaseExpiresAt, cause) {
  const error = new Error(
    `persistence owner ${PROCESS_ROLE} epoch ${fence.epoch} lease expired; ` +
      `owner row unreachable (${cause && cause.message || "no answer"})`,
    { cause },
  );
  error.code = "PERSISTENCE_OWNER_UNREACHABLE";
  error.retryable = true;
  if (isSqliteBusyError(cause)) error.busy = true;
  error.ownerRole = PROCESS_ROLE;
  error.ownerEpoch = fence.epoch;
  error.leaseExpiresAt = leaseExpiresAt;
  return error;
}

// Once per process, and only from the world owner (or a standalone process),
// so a clustered boot says it once rather than once per owner role.
let freePageUsageChecked = false;
function warnOnceWhenMostlyFreePages() {
  if (
    freePageUsageChecked ||
    (
      PROCESS_ROLE !== persistenceRoles.ROLE.WORLD &&
      PROCESS_ROLE !== persistenceRoles.ROLE.STANDALONE
    )
  ) {
    return;
  }
  freePageUsageChecked = true;
  let warning;
  try {
    warning = sqliteStore.freeSpaceWarning(sqliteStore.readPageUsage());
  } catch (error) {
    dbWarn(`could not read gamestore.sqlite page usage: ${error.message}`);
    return;
  }
  if (warning) {
    dbWarn(warning);
  }
}

function openSqliteForProcessRole() {
  const readOnly = !OWNS_PERSISTENCE;
  if (
    SQLITE_TABLES.size > 0 &&
    (
      sqliteStore.getDatabasePath() !== SQLITE_DB_PATH ||
      sqliteStore.isReadOnly() !== readOnly
    )
  ) {
    sqliteStore.init(SQLITE_DB_PATH, { readOnly });
    sqliteRecoveryRequired = !readOnly;
    if (!readOnly) {
      warnOnceWhenMostlyFreePages();
    }
  }
  if (!OWNS_PERSISTENCE) {
    // Passive readers may load durable rows, but never acquire a journal lease
    // and never recover or acknowledge another process's outbox.
    sqliteRecoveryRequired = false;
    return null;
  }
  return sqliteStore.getDatabasePath();
}

function recoverPersistenceOwnerOperations() {
  if (SQLITE_TABLES.size > 0 && sqliteRecoveryRequired) {
    if (!persistenceCallbacksReady) {
      throw new Error(
        "persistence recovery requested before callbacks were installed",
      );
    }
    // Clear the recursion guard before the callback rebuilds a baseline from
    // this same connection. All recovery now routes through the controller: it
    // applies only this role's rows, invokes the exact callback, and only then
    // acknowledges/deletes them.
    sqliteRecoveryRequired = false;
    let recovered;
    try {
      recovered = persistenceWorker.recover(SQLITE_DB_PATH);
    } catch (error) {
      // Applied rows remain journaled until callback acceptance, so the next
      // readiness check can retry the exact batch without process-local state.
      sqliteRecoveryRequired = true;
      throw error;
    }
    if (recovered.length > 0) {
      dbWarn(
        `recovered ${recovered.length} unacknowledged persistence operation` +
          (recovered.length === 1 ? "" : "s") +
          " before loading SQLite baselines",
      );
    }
  }
}

/**
 * Explicitly acquire this process's durable persistence lease without loading
 * or seeding any application table. Offline maintenance tools call this before
 * taking a backup so exclusivity is proven before their first mutable action.
 * Recovery remains opt-in because the durable outbox itself belongs in that
 * pre-mutation backup.
 */
function acquirePersistenceOwnerLease(options = {}) {
  if (!OWNS_PERSISTENCE) {
    throw persistenceOwnerError(
      `gameStore reader ${PROCESS_ROLE} cannot acquire a persistence owner lease`,
      "PERSISTENCE_OWNER_FENCE_REQUIRED",
    );
  }
  openSqliteForProcessRole();
  const fence = acquirePersistenceOwner({ validateDurable: true });
  if (options && options.recover === true) {
    recoverPersistenceOwnerOperations();
  }
  return { ...fence };
}

function ensureSqliteReady() {
  // Every read and write path funnels through here, JSON-backed tables
  // included, so this is the earliest point that is genuinely "the store was
  // opened" rather than "the module was required".
  announceStoreAtOpen();
  openSqliteForProcessRole();
  if (!OWNS_PERSISTENCE) return;
  acquirePersistenceOwner();
  recoverPersistenceOwnerOperations();
}

function isSqliteTable(table) {
  return SQLITE_TABLES.has(table);
}
// ────────────────────────────────────────────────────────────────────

// ── Cache state ─────────────────────────────────────────────────────
const cache = {};            // table name → parsed JS object
const dirty = new Set();     // tables that need flushing
const tableMutationRevisions = Object.create(null);
// Port 261115.2: stock's write generation duplicates the mutation revision.
// getTableWriteGeneration / getTotalWriteGeneration are exported as aliases of
// it; the total moves with every revision bump of any table.
let totalMutationRevision = 0;
const flushTimers = {};      // table name → pending setTimeout id
const suspendedTableFlushes = new Map(); // table name → fail-closed reason
const flushDeadlines = {};   // table name → latest flush time, performance.now() ms
const flushRetryDelays = {}; // table name → wait before the last failed flush's retry
const flushRetryTimers = new Map(); // table name → the timer scheduleFlushRetry armed
const tableFlushHolds = new Map();
// flushDurable waits for a held table's hold to end instead of answering a durable that left
// it out (port 261130.2 D0). Stock's group save waits for its held tables the same way.
const tableFlushHoldWaiters = new Map();
// Port 261126.2 (F1): sink table -> { source, untilMs } set by flushTablesAsync when its source was blocked.
const flushOrderedAfter = new Map();
// Port 261126.2 (F1): sink table -> Set(source tables) registered by registerTableFlushOrder / flushTablesAsync. Only
// these pairs reorder the shutdown flush (flushAllSync); every other table keeps its insertion order.
const flushOrderPairs = new Map();
const FLUSH_ORDER_POLL_MS = 25;
const FLUSH_ORDER_MAX_WAIT_MS = 30000;
const transientPaths = {};   // table name → Set of cache paths excluded from disk flush
const transientRowIndex = require("./transientRows").createTransientRowIndex(sqliteStore);
// sqlite table → Map(key → fingerprint of the last-persisted JSON text). Was the text itself (a
// second copy of every saved row, ~100 MB for a played world); a flush only ever asks "did this
// row's text change?", which the length + SHA-1 fingerprint answers. See rowFingerprint.js.
const flushBaselines = {};
// LU b29 perf M5: saved rows per table (baseline Map sizes, O(tables)), largest first.
require("../utils/holderSizes").register("gameStore.persistedRows", () => {
  const sizes = Object.keys(flushBaselines).map(table => [table, flushBaselines[table].size]);
  sizes.sort((left, right) => right[1] - left[1]);
  return Object.fromEntries([["total", sizes.reduce((sum, row) => sum + row[1], 0)], ...sizes.slice(0, 16)]);
});
// LU T3a: the saved-chunk index of the split mining table (prefixes = stored system fields, keys =
// stored 32-rock / receipt rows; O(1) counters).
require("../utils/holderSizes").register("gameStore.savedChunkIndex",
  () => require("./rowSubsplit").savedChunkIndexSize("miningRuntimeState"));
const { fingerprintRowText } = require("./rowFingerprint");
const inFlightFlushes = new Map(); // sqlite table → exact unacknowledged operation
// A durable caller may wait cooperatively for the next exact batch. The set
// holds table names only; dirty rows and the acknowledged baseline still own
// the payload and tombstones. Never diff against an unacknowledged baseline.
const queuedTableFlushes = new Set();
// Rollback switch: EVEJS_DURABLE_FENCE_QUEUE=0 makes queued fences (options.queue) fall back
// to the old synchronous reconcile. Tests that drive ticks in a tight synchronous loop with no
// event-loop turns cannot wait for a worker acknowledgment and run with it off.
const DURABLE_FENCE_QUEUE = process.env.EVEJS_DURABLE_FENCE_QUEUE !== "0";
const tableFlushWaiters = new Map(); // One shared completion per active table, not per tick.
// Debounced saves nobody waits on. While the worker holds another batch, its
// write transaction owns the one SQLite writer lock, so a journal INSERT begun
// now only waits on the game thread (#272: 1.1-1.3 s xEveRuntime and mining
// INSERTs). Such a save waits for the acknowledgment instead, up to a bound.
const BACKGROUND_FLUSH_MAX_DEFER_MS = 10000;
const deferredBackgroundFlushes = new Map(); // table → deadline (epoch ms)
const lastCompletedPersistenceOperationId = new Map(); // table → durable monotonic ID
// #272: per-table count of completed diffs (a journaled batch, or a diff that
// found the table already equal to its durable baseline). A write made before
// the count was read is in the journal once the count has moved past it, even
// while later writes keep the table dirty, so a resumable caller can wait for
// its own rows instead of for a clean table.
const tableJournalEpochs = new Map();
// b24 epoch-ack window (saves review b25, pre-existing since b22 A2): on the direct lane the
// epoch moves at the ACK. A caller that read the epoch while an OLDER batch of the same table
// was in flight (taken before its writes) saw that older ack move the epoch past its stored
// value and treated rows that were in no batch as durable. The mark counts batches TAKEN
// (in flight included): a resumable caller stores the mark before its handoff and keeps
// comparing getTableJournalEpoch() > mark. A direct ack sets the epoch to its batch's mark,
// so only a batch taken after the caller's read can pass it. Elsewhere mark == epoch.
const tableJournalMarks = new Map();
function bumpTableJournalEpoch(table) {
  // Immediate-durable completions only (no diff owed, legacy journal insert, sync fence,
  // JSON table): no direct batch of this table is in flight at any of these call sites.
  const next = getTableJournalMark(table) + 1;
  tableJournalMarks.set(table, next);
  tableJournalEpochs.set(table, next);
}
function takeTableJournalMark(table) {
  const next = getTableJournalMark(table) + 1;
  tableJournalMarks.set(table, next);
  return next;
}
function getTableJournalEpoch(table) {
  return tableJournalEpochs.get(table) || 0;
}
function getTableJournalMark(table) {
  return Math.max(tableJournalMarks.get(table) || 0, tableJournalEpochs.get(table) || 0);
}
let preloaded = false;

// ── Dirty-row tracking (flush fast path) ────────────────────────────
// Default ON (opt out with EVEJS_GAMESTORE_DIRTY_ROWS=0, which restores the
// whole-table re-serialize path). Path-scoped writes record exactly which
// stored row they touched, so flushSqliteTable re-serializes only those rows —
// turning a whole-table re-stringify (e.g. wormhole ~15ms) into O(changed rows)
// (measured ~280x: 19.55ms -> 0.07ms on a 3063-pair wormhole flush). Anything
// that can't be cleanly localized (root writes, whole-group writes, transient
// markers spanning several rows) falls back to the exact full diff, so the fast
// path is never less correct. Caveat: an in-place cache mutation NOT followed by a
// localizing write to that same row would be missed (the full path catches it
// by re-serializing everything); Phase 0.5 swept in-place mutations, which is
// why this stayed opt-in through validation before defaulting on.
const DIRTY_ROWS_TRACKING = process.env.EVEJS_GAMESTORE_DIRTY_ROWS !== "0";
// LU blocker 12: a sync fence may flush ONLY the rows its caller wrote (flushTableSync options.onlyPaths) instead of every dirty row of the
// table; the rest stay dirty. Rollback: EVEJS_ROW_SCOPED_FLUSH=0 = every fence flushes the whole table, as before.
const ROW_SCOPED_FLUSH = process.env.EVEJS_ROW_SCOPED_FLUSH !== "0";
const dirtyRowKeys = {};     // sqlite table → Set(rowKey) touched since last flush
// C50 F3: systems whose only unsaved writes are mined rocks are saved as those rocks (rockRows.js).
const rockRows = createRockRows({ sqliteStore, directLaneEnabled: () => directLaneEnabled(), transientPaths });
const fullDirty = new Set(); // sqlite tables that must use the full diff next flush
const flushStats = { partial: 0, full: 0, fullByTable: {} }; // observability for tests/diagnostics
// C50 F5: the seeded-backlog warning is said at most once per 10 s per table (a mining tick fences many times).
const SCOPED_BACKLOG_REPEAT_MS = 10000;
const scopedBacklogWarnedAt = new Map(); // table -> { atMs, held }
// b24 D1.4: budgeted partial diff (VERDICT-b23-D1 "D1.4 design ruling"). For these tables a
// debounce flush serialises at most a slice of rows per turn and keeps the results on a cursor;
// the rows are committed as ONE batch when the cursor ends, never split across commits. A sync
// flush or durable handoff finishes the cursor in its own turn. Rollback: EVEJS_BUDGETED_DIFF=0.
// R39 round 1 (1 Dec 18:18), F2: livingCorporationStock joined the set. Its custody/balance rows grew
// with the one-station sweep and side-surplus jobs (the two stock-custody fences in the measured
// rehearsal carried 5-6 rows of 0.0 MB) and the debounce diff of the grown table took 795-905 ms on the
// game thread (gameStore.flushTimer:livingCorporationStock 904.8 ms; diff:livingCorporationStock 904.9 ms;
// TickGap >= 1 s x16, 15:24-16:13) - the same unbounded one-shot diff miningRuntimeState had before b24.
const BUDGETED_DIFF_TABLES = new Set(["miningRuntimeState", "livingCorporationStock"]);
// b25: 128 KB. The b24 R1 clean hour measured 256 KB slices at 30-35 ms on the test host (bar 30 ms).
const BUDGETED_DIFF_SLICE_BYTES_DEFAULT = 128 * 1024;
const BUDGETED_DIFF_DELETE_COST = 64; // a delete serialises nothing; count it so slices stay bounded
const diffCursors = new Map(); // sqlite table -> open cursor
let openDiffCursors = 0;        // the one check write() pays while no cursor is open
// ────────────────────────────────────────────────────────────────────

// ── Helpers ─────────────────────────────────────────────────────────

function dbTag() {
  return pc.bgGreen(pc.black(" DB  "));
}

function timestamp() {
  return pc.dim(new Date().toISOString().slice(11, 19));
}

// gameStore diagnostics go to BOTH lanes.
//
// The console keeps its coloured " DB  " tag — that is what the operator reads
// live. The same record is additionally appended to the server log (logs/server.log in the data root) in
// plain text, because until 2026-08-08 the entire persistence layer (including
// write failures and data-loss warnings) existed on the console ONLY: nothing
// dbLog/dbWarn/dbErr ever emitted was reachable by log tailing, by ErrorWatch,
// or by a post-mortem grep of server/logs.
//
// No lazy require is needed: `log` is already imported at the top of this
// module and the logger depends only on config + rotatingLog (fs/path), never
// on gameStore, so there is no cycle in either direction.
//
// The `[GameStore]` prefix is the bracketed tag ErrorWatch's signature
// normaliser keys on (tools/ErrorWatch/watch.js signatureOf), and the levels
// match its WATCHED_LEVELS: dbErr => ERR, dbWarn => WRN, dbLog => LOG.
const ANSI_STYLE_CODES = new RegExp("\\u001B\\[[0-9;]*m", "g");

function plainDbRecord(message) {
  const text =
    message instanceof Error
      ? message.stack || message.message
      : String(message);
  // Callers colour some messages inline (pc.cyan(table), pc.green("flushed")).
  // Colour belongs on the console lane only; the file lane gets plain text.
  return `[GameStore] role=${PROCESS_ROLE} pid=${process.pid} ` +
    text.replace(ANSI_STYLE_CODES, "");
}

function dbLog(message) {
  log.flushStack();
  log.print(`${timestamp()} ${dbTag()} ${message}`);
  log.writeServerLog("LOG", plainDbRecord(message));
}

function dbWarn(message) {
  log.flushStack();
  log.print(`${timestamp()} ${dbTag()} ${pc.yellow(message)}`);
  log.writeServerLog("WRN", plainDbRecord(message));
}

function dbErr(message) {
  log.flushStack();
  log.printError(`${timestamp()} ${dbTag()} ${pc.red(message)}`);
  log.writeServerLog("ERR", plainDbRecord(message));
}

// ── One line at open, naming the store this process actually opened ──
//
// Nothing in a process's output used to distinguish the played world from a
// scratch directory. That is how a one-off smoke script rewrote dev's living
// universe on 2026-08-28 and the ledger removed 5,000 actors and 2,790 flights:
// the script declared EVEJS_GAMESTORE_OWNER_ROLE=world -- which is the recipe in
// docs/RUNNING.md for running a script by hand -- and every line it printed was
// indistinguishable from the same run against a throwaway copy.
//
// The isolation guard above cannot help, because it only fires inside a
// node:test process. So instead: every process says which store it opened,
// exactly once, at the moment it opens it.
//
// LOG when the store is disposable, or when this process is the world that is
// meant to be writing it. WRN when it is the real store, this process can write
// it, and nothing said that was intended -- the case that has actually cost
// something. `EVEJS_GAMESTORE_REAL_WORLD_ACK=1` is that statement of intent;
// server/index.js and the verify runner set it, a hand-written script does not.
//
// This is also the line that answers "why did it load 0 systems" -- a store root
// pointed one level wrong reads as an empty world rather than an error
// (see storeRoot.js), and until now nothing named the directory it actually read.
let storeOpenAnnounced = false;

// `real` means "not a throwaway", which is the thing worth warning about.
// `stake` is what a write to it costs, and it differs per case -- only one of
// the three is the world being played, and a warning that says otherwise about
// the other two is a warning people learn to disbelieve.
function describeStoreProvenance() {
  if (verifyNodeTestStoreAttestation()) {
    return { real: false, kind: "attested throwaway store", stake: null };
  }
  if (samePath(DATA_DIR, storePaths.LOCAL_DATA_DIR)) {
    return {
      real: true,
      kind: "the real world store",
      stake: "writes land in the world that is played",
    };
  }
  if (samePath(DATA_DIR, SOURCE_DATA_DIR)) {
    return {
      real: true,
      kind: "the in-repo source store",
      stake: "writes land on tracked files in the repository",
    };
  }
  return {
    real: true,
    kind: "an unattested store named by EVEJS_GAMESTORE_DATA_DIR",
    stake: "nothing attests that this store is disposable",
  };
}

function announceStoreAtOpen() {
  if (storeOpenAnnounced) {
    return;
  }
  storeOpenAnnounced = true;
  reportPreviousUncleanShutdown();
  const { real, kind, stake } = describeStoreProvenance();
  const acknowledged = process.env.EVEJS_GAMESTORE_REAL_WORLD_ACK === "1";
  const opened = `opened ${kind}: ${DATA_DIR}` +
    (OWNS_PERSISTENCE ? ` (writable as ${PROCESS_ROLE})` : " (read-only)");
  if (real && OWNS_PERSISTENCE && !acknowledged) {
    dbWarn(
      `${opened} -- ${stake}. ` +
        `For a throwaway copy: ${CANONICAL_SCRIPT_COMMAND}`,
    );
    return;
  }
  dbLog(opened);
}

// b23 L6: one line at open when this role's previous stop left tables uncommitted.
// The marker is a file beside the database (shutdownCommit.js), read once here.
function reportPreviousUncleanShutdown() {
  if (!OWNS_PERSISTENCE) return;
  const record = shutdownCommit.consumeMarker(path.dirname(SQLITE_DB_PATH), PROCESS_ROLE);
  if (record) dbErr(shutdownCommit.formatBootLine(record));
}

function dataFilePath(table) {
  return path.join(DATA_DIR, table, "data.json");
}

function backupFilePath(table) {
  return `${dataFilePath(table)}.bak`;
}

function isSameValue(left, right) {
  if (left === right) {
    return true;
  }
  return isDeepStrictEqual(left, right);
}

function getSegments(pathKey) {
  return String(pathKey || "/").split("/").filter(Boolean);
}

function normalizeTransientPath(pathKey) {
  const segments = getSegments(pathKey);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

function getTransientPathSet(table) {
  if (!transientPaths[table]) {
    transientPaths[table] = new Set();
  }
  return transientPaths[table];
}

function clearTransientPathsForPrefixes(table, pathKeys) {
  const normalizedPaths = new Set(
    (Array.isArray(pathKeys) ? pathKeys : [pathKeys])
      .map(normalizeTransientPath),
  );
  const pathSet = transientPaths[table];
  if (!pathSet || pathSet.size === 0 || normalizedPaths.size === 0) {
    return [];
  }

  if (normalizedPaths.has("/")) {
    const clearedPaths = [...pathSet];
    pathSet.clear();
    transientRowIndex.clear(table);
    markRowDirty(table, []);
    return clearedPaths;
  }

  const clearedPaths = [];
  for (const candidatePath of [...pathSet]) {
    // A transient marker is cleared when any of its path ancestors is in the
    // removal set. Walking the candidate's usually-one-or-two ancestors keeps
    // a 5,000-row bulk cleanup O(markers * path depth), instead of rescanning
    // and copying the whole marker set once per removed row.
    let candidateAncestor = candidatePath;
    while (candidateAncestor && candidateAncestor !== "/") {
      if (normalizedPaths.has(candidateAncestor)) {
        pathSet.delete(candidatePath);
        transientRowIndex.remove(table, candidatePath);
        markRowDirty(table, getSegments(candidatePath));
        clearedPaths.push(candidatePath);
        break;
      }
      const separatorIndex = candidateAncestor.lastIndexOf("/");
      candidateAncestor = separatorIndex > 0
        ? candidateAncestor.slice(0, separatorIndex)
        : "/";
    }
  }
  return clearedPaths;
}

function setTransientPath(table, pathKey, enabled = true) {
  setTransientPaths(table, [pathKey], enabled);
}

function isTransientPath(table, pathKey) {
  const normalizedPath = normalizeTransientPath(pathKey);
  const pathSet = transientPaths[table];
  if (!pathSet || pathSet.size === 0) {
    return false;
  }
  for (const transientPath of pathSet) {
    if (
      transientPath === "/" ||
      normalizedPath === transientPath ||
      normalizedPath.startsWith(`${transientPath}/`)
    ) {
      return true;
    }
  }
  return false;
}

function setTransientPaths(table, pathKeys, enabled = true) {
  const passiveReaderMarker =
    PROCESS_ROLE === persistenceRoles.ROLE.READER && enabled === true;
  if (!passiveReaderMarker) {
    persistenceRoles.assertRoleMayMutateTable(
      PROCESS_ROLE,
      table,
      enabled ? "mark transient paths for" : "clear transient paths for",
    );
    assertPersistenceOwnerHealthy();
  }
  const normalizedPaths = [...new Set(
    (Array.isArray(pathKeys) ? pathKeys : [pathKeys])
      .map(normalizeTransientPath),
  )];
  const pathSet = getTransientPathSet(table);
  if (enabled && rowSubsplit.tableHasSplit(table)) {
    // Rock rows are cut from the live record at flush time; a marker cannot address them.
    throw new Error(`transient paths are not supported on ${table}: its entities are stored as split rows`);
  }
  if (enabled) {
    for (const normalizedPath of normalizedPaths) {
      if (pathSet.has(normalizedPath)) continue;
      pathSet.add(normalizedPath);
      transientRowIndex.add(table, normalizedPath);
      const { key, segments } = transientRowIndex.address(table, normalizedPath);
      // Existing durable/in-flight rows must disappear on the next flush.
      // New transient rows need no dirty work; they have never reached disk.
      if (!passiveReaderMarker && (key === null || flushBaselines[table]?.has(key) || inFlightFlushes.has(table))) markRowDirty(table, segments);
    }
  } else {
    // A cleared marker puts a row back into the flush snapshot that its last
    // write deliberately kept out, so nothing has it in the dirty set. Mark it
    // here, or a row that stays live after its marker clears -- loot a player
    // took out of a runtime-only container -- never reaches disk once the
    // table is back on the partial-flush path.
    const clearedPaths = clearTransientPathsForPrefixes(table, normalizedPaths);
    for (const clearedPath of clearedPaths) {
      markRowDirty(table, getSegments(clearedPath));
    }
    if (clearedPaths.length > 0) {
      scheduleFlush(table);
    }
  }
}

function cloneForFlush(value) {
  return JSON.parse(JSON.stringify(value));
}

function deletePath(target, pathKey) {
  const segments = getSegments(pathKey);
  if (segments.length === 0) {
    return {};
  }

  let current = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (
      current === null ||
      typeof current !== "object" ||
      !(segment in current)
    ) {
      return target;
    }
    current = current[segment];
  }

  const finalKey = segments[segments.length - 1];
  if (current && typeof current === "object" && finalKey in current) {
    delete current[finalKey];
  }
  return target;
}

function buildFlushSnapshot(table) {
  const source = cache[table];
  const pathSet = transientPaths[table];
  if (!pathSet || pathSet.size === 0) {
    return source;
  }

  const snapshot = cloneForFlush(source);
  for (const transientPath of pathSet) {
    deletePath(snapshot, transientPath);
  }
  return snapshot;
}

// Map each transient marker onto the one stored row it sits in, so the partial
// flush can leave those rows out without cloning the whole table the way
// buildFlushSnapshot does. Returns null when a marker spans several rows (the
// table root, or a whole row group), which only the full diff handles.
function indexTransientRows(table) {
  const index = new Map(); // rowKey -> { whole, subPaths }
  const pathSet = transientPaths[table];
  if (!pathSet || pathSet.size === 0) {
    return index;
  }
  const groups = sqliteStore.rowGroupsFor(table);
  for (const transientPath of pathSet) {
    const segments = getSegments(transientPath);
    if (segments.length === 0) {
      return null;
    }
    let rowKey = segments[0];
    let rowDepth = 1;
    if (groups && groups.includes(segments[0])) {
      if (segments.length === 1) {
        return null;
      }
      rowKey = `${segments[0]}${sqliteStore.ROW_KEY_SEP}${segments[1]}`;
      rowDepth = 2;
    }
    let entry = index.get(rowKey);
    if (!entry) {
      entry = { whole: false, subPaths: [] };
      index.set(rowKey, entry);
    }
    if (segments.length === rowDepth) {
      entry.whole = true;
    } else {
      entry.subPaths.push(`/${segments.slice(rowDepth).join("/")}`);
    }
  }
  return index;
}

// The stored value of one row as buildFlushSnapshot would have produced it.
function flushRowValue(table, rowKey, transientRows) {
  const value = sqliteStore.rowValueForKey(table, cache[table] || {}, rowKey);
  const entry = transientRows.get(rowKey);
  if (!entry || value === undefined) {
    return value;
  }
  if (entry.whole) {
    return undefined;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const rowSnapshot = cloneForFlush(value);
  for (const subPath of entry.subPaths) {
    deletePath(rowSnapshot, subPath);
  }
  return rowSnapshot;
}

function ensureDataFile(filePath) {
  if (!fs.existsSync(filePath)) {
    safeWriteFileSync(filePath, JSON.stringify({}, null, 2));
  }
}

function safeWriteFileSync(filePath, contents) {
  let backupStage = null;
  let dataStage = null;
  try {
    // Acquire before preparing any owner publication, then revalidate the
    // exact durable fence after the comparatively expensive write + fsync.
    ensureSqliteReady();
    const ownerFence = requirePersistenceOwnerFence();
    if (fs.existsSync(filePath)) {
      try {
        backupStage = stageFileCopyAtomicSync(filePath, `${filePath}.bak`);
      } catch (error) {
        dbWarn(`backup copy failed for ${path.basename(filePath)}: ${error.message}`);
      }
    }
    dataStage = stageFileAtomicSync(filePath, contents);
    sqliteStore.withPersistenceOwnerPublicationSync(ownerFence, () => {
      if (backupStage) backupStage.publish();
      dataStage.publish();
    });
  } catch (error) {
    if (error && error.code === "PERSISTENCE_OWNER_STALE") {
      failPersistenceOwner(error);
      throw persistenceOwnerFailure;
    }
    throw error;
  } finally {
    try {
      if (backupStage) backupStage.discard();
    } catch (_) {
      // ignored: removing a staged backup file is cleanup; the write's outcome is already decided
    }
    try {
      if (dataStage) dataStage.discard();
    } catch (_) {
      // ignored: removing a staged data file is cleanup; the write's outcome is already decided
    }
  }
}

function readParsedJsonFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (String(raw || "").trim().length === 0) {
      return {
        success: false,
        raw,
        error: new SyntaxError("Unexpected end of JSON input"),
      };
    }
    return {
      success: true,
      raw,
      data: JSON.parse(raw),
    };
  } catch (error) {
    return {
      success: false,
      raw: null,
      error,
    };
  }
}

function getRecoveryCandidates(table) {
  const filePath = dataFilePath(table);
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const candidates = [];
  const backupPath = backupFilePath(table);
  if (fs.existsSync(backupPath)) {
    candidates.push(backupPath);
  }
  if (fs.existsSync(directory)) {
    const tempCandidates = fs.readdirSync(directory)
      .filter((name) => name.startsWith(`${baseName}.tmp-`))
      .map((name) => path.join(directory, name))
      .sort((left, right) => {
        try {
          return fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs;
        } catch (error) {
          // ignored: a temp file that vanished during the sort keeps its place (0)
          return 0;
        }
      });
    candidates.push(...tempCandidates);
  }
  return candidates;
}

function tryRecoverTableFile(table) {
  const filePath = dataFilePath(table);
  for (const candidatePath of getRecoveryCandidates(table)) {
    const parsedCandidate = readParsedJsonFile(candidatePath);
    if (!parsedCandidate.success) {
      continue;
    }
    cache[table] = parsedCandidate.data;
    safeWriteFileSync(filePath, parsedCandidate.raw);
    dbWarn(`recovered ${table} from ${path.basename(candidatePath)}`);
    return Buffer.byteLength(parsedCandidate.raw, "utf8");
  }
  return null;
}

function readParsedTableFile(table, filePath) {
  const arrayKey = LARGE_JSON_ARRAY_TABLES.get(table);
  if (!arrayKey) {
    return readParsedJsonFile(filePath);
  }
  try {
    const streamed = largeJsonArrayTableReader.read(filePath, arrayKey);
    return {
      success: true,
      raw: null,
      data: streamed.data,
      bytes: streamed.bytes,
    };
  } catch (error) {
    return {
      success: false,
      raw: null,
      error,
    };
  }
}

function passiveJsonReadError(table, kind, cause = null) {
  const filePath = dataFilePath(table);
  const missing = kind === "missing";
  const error = new Error(
    `gameStore role ${PROCESS_ROLE} cannot load ${table}: ${filePath} ` +
      `${missing ? "does not exist" : "is not valid JSON"}; passive readers do not repair or publish store files`,
    cause ? { cause } : undefined,
  );
  error.code = missing
    ? "GAMESTORE_READER_JSON_MISSING"
    : "GAMESTORE_READER_JSON_INVALID";
  error.processRole = PROCESS_ROLE;
  error.table = table;
  error.filePath = filePath;
  return error;
}

function roleMayPublishTable(table) {
  return persistenceRoles.roleMayMutateTable(PROCESS_ROLE, table);
}

// Whether this process's role is allowed to create or write `table`.
//
// Read paths that bootstrap durable state on demand -- seeding a table, writing
// back a normalised payload -- ask this first so a passive process can skip the
// part it may not persist and still hand back the derived value, instead of
// throwing GAMESTORE_PROCESS_OWNERSHIP_VIOLATION out of a getter.
function mayMutateTable(table) {
  return roleMayPublishTable(table);
}

// ── Cache loading ───────────────────────────────────────────────────

// If a legacy data.json with content exists for a not-yet-migrated table, hand
// it back so loadSqliteTable can seed SQLite from it once.
function readLegacyJsonSeed(table) {
  const filePath = dataFilePath(table);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const parsed = readParsedJsonFile(filePath);
  if (parsed.success && parsed.data && typeof parsed.data === "object") {
    return parsed.data;
  }
  return null;
}

function loadSqliteTable(table) {
  ensureSqliteReady();
  const maySeed = OWNS_PERSISTENCE &&
    persistenceRoles.roleMayMutateTable(PROCESS_ROLE, table);
  // Only the table's durable owner may perform first-load JSON seeding. Reader
  // and sibling-owner processes SELECT an existing baseline without creating a
  // table or touching _migrations.
  if (maySeed && !sqliteStore.isMigrated(table)) {
    const ownerFence = requirePersistenceOwnerFence();
    const seed = readLegacyJsonSeed(table);
    if (seed && Object.keys(seed).length > 0) {
      sqliteStore.replaceAll(table, seed, ownerFence);
    }
    sqliteStore.markMigrated(table, ownerFence);
  }
  // Build the cache (assembled) and the flush baseline (one entry per stored
  // row) from the raw rows, so the baseline keys line up with what
  // flushSqliteTable diffs — including per-entity rows for wrapper tables.
  const rawRows = sqliteStore.loadExistingRows(table);
  const parsedRows = {};
  const baseline = new Map();
  rowSubsplit.resetSavedRows(table);
  const rowGroups = sqliteStore.rowGroupsFor(table);
  let bytes = 0;
  let olderLayoutRows = 0;
  let chunkRows = 0;
  for (const { key, json } of rawRows) {
    const value = JSON.parse(json);
    parsedRows[key] = value;
    // A supported legacy group blob still contains durable siblings that are
    // not separate rows. Convert the whole group once before a partial flush
    // can replace its blob with the empty skeleton and lose those siblings.
    if (
      rowGroups && rowGroups.includes(key) &&
      value && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length > 0
    ) {
      fullDirty.add(table);
    }
    // A system record saved before the rock rows were split still holds its rocks itself.
    // Convert the whole table in the next save (one journal batch), exactly like a legacy
    // group blob above; a half-finished conversion (stray rock rows) is handled the same way.
    if (rowSubsplit.tableHasSplit(table)) {
      const sepAt = key.indexOf(sqliteStore.ROW_KEY_SEP);
      const spec = sepAt > 0 && key.indexOf(sqliteStore.ROW_KEY_SEP, sepAt + 1) < 0
        ? rowSubsplit.specFor(table, key.slice(0, sepAt)) : null;
      if (spec && rowSubsplit.isOlderLayoutRecord(spec, value)) {
        olderLayoutRows += 1;
        fullDirty.add(table);
      } else if (rowSubsplit.parseChunkRowKey(key)) {
        chunkRows += 1;
      }
    }
    // Stock 261115.2 (adapted to LU's fingerprint baseline): fingerprint SQLite's
    // own text instead of a second JSON.stringify of the value just parsed from
    // it (stock measured that pass at about a quarter of the load CPU). The text
    // differs from JSON.stringify's only when a row was not written by it; such a
    // row reads as changed once and is written again, which normalizes it.
    const serialized = typeof json === "string" ? json : JSON.stringify(value);
    rowSubsplit.noteSavedRow(table, key, serialized);
    baseline.set(key, fingerprintRowText(serialized));
    bytes += serialized.length;
  }
  if (olderLayoutRows > 0) {
    dbLog(`${table}: ${olderLayoutRows} system row(s) in the older layout (rocks inside the system row)` +
      (chunkRows > 0 ? ` beside ${chunkRows} rock row(s) of an interrupted conversion, which the older rows override` : "") +
      "; the next save writes them as small rock rows, once.");
    // Nothing else need write this table soon, so ask for that save instead of waiting for one.
    if (OWNS_PERSISTENCE && persistenceRoles.roleMayMutateTable(PROCESS_ROLE, table)) {
      scheduleFlush(table);
    }
  }
  cache[table] = sqliteStore.assembleFromRows(table, parsedRows);
  flushBaselines[table] = baseline;
  return bytes;
}

// A large read-only static table that referenceData already parsed is reused instead of parsed a
// second time (see services/_shared/staticTableShare.js). Returns the file size for the preload
// log, or null when there is nothing to reuse.
function adoptSharedStaticTable(table, filePath) {
  const shared = takeSharedStaticTable(table, filePath);
  if (shared === undefined) {
    return null;
  }
  cache[table] = shared;
  return fs.statSync(filePath).size;
}

// A LAZY_STATIC_TABLES table loaded after boot means a new reader started going through the store:
// it parses on the calling thread (dungeonAuthority ~1-2 s) and holds a second copy of the table
// (~200 MB for dungeonAuthority). Say so once per table, with the first caller outside this file.
const warnedLazyLoads = new Set();
function warnLazyStaticLoad(table) {
  if (!preloaded || !LAZY_STATIC_TABLES.has(table) || warnedLazyLoads.has(table)) {
    return;
  }
  warnedLazyLoads.add(table);
  const caller = String(new Error().stack || "")
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .find((line) => !line.includes(__filename)) || "unknown caller";
  log.warn(
    `[DATABASE] static table '${table}' loaded through the store after preloadAll ` +
    `(skipped at boot to save memory; parses on this thread and holds a second copy): ${caller}`,
  );
}

function loadTable(table) {
  warnLazyStaticLoad(table);
  if (isSqliteTable(table)) {
    return loadSqliteTable(table);
  }
  const filePath = dataFilePath(table);
  if (!roleMayPublishTable(table)) {
    if (!fs.existsSync(filePath)) {
      throw passiveJsonReadError(table, "missing");
    }
    const adoptedBytes = adoptSharedStaticTable(table, filePath);
    if (adoptedBytes !== null) {
      return adoptedBytes;
    }
    const parsed = readParsedTableFile(table, filePath);
    if (!parsed.success) {
      throw passiveJsonReadError(table, "invalid", parsed.error);
    }
    cache[table] = parsed.data;
    offerSharedStaticTable(table, filePath, parsed.data);
    return parsed.bytes ?? Buffer.byteLength(parsed.raw, "utf8");
  }
  // An owner must prove its durable lease before observing, caching, creating,
  // or repairing JSON state. This prevents a contender from constructing a
  // stale mutable cache while another process owns the role.
  ensureSqliteReady();
  ensureDataFile(filePath);
  const adoptedBytes = adoptSharedStaticTable(table, filePath);
  if (adoptedBytes !== null) {
    return adoptedBytes;
  }
  const parsedMain = readParsedTableFile(table, filePath);
  if (parsedMain.success) {
    cache[table] = parsedMain.data;
    offerSharedStaticTable(table, filePath, parsedMain.data);
    return parsedMain.bytes ?? Buffer.byteLength(parsedMain.raw, "utf8");
  }

  if (
    RECOVERABLE_EMPTY_TABLES.has(table) &&
    String(parsedMain.raw || "").trim().length === 0
  ) {
    cache[table] = {};
    safeWriteFileSync(filePath, JSON.stringify({}, null, 2));
    dbWarn(`recovered empty ${table} table with default {}`);
    return 2;
  }

  const recoveredBytes = tryRecoverTableFile(table);
  if (recoveredBytes !== null) {
    return recoveredBytes;
  }

  throw parsedMain.error;
}

// SQLite tables this process loaded before preloadAll (table -> { ms, bytes }).
// Module loading already reads some of the largest: the space runtime
// singleton prunes expired space items when it is constructed, which loads
// items (and characters) before the preload.
const earlyLoadedSqliteTables = new Map();

function loadTableForAccess(table) {
  if (preloaded) return loadTable(table);
  const t0 = Date.now();
  const bytes = loadTable(table);
  if (isSqliteTable(table)) {
    earlyLoadedSqliteTables.set(table, { ms: Date.now() - t0, bytes });
  }
  return bytes;
}

// preloadAll keeps an owned SQLite table that is already cached.
// Its cache is this process's continuation of that load: this process is the
// table's only writer, every in-process write goes through the cache and is
// tracked dirty against the baseline of that same load, and nothing between
// module loading and the preload writes SQLite directly (static-table sync and
// content packs touch JSON files only; JSON tables are always reloaded).
// Reloading instead read the table a second time, replaced the cache object
// while itemStore kept its reference to the first one (readers split between
// two copies until itemStore's next root write), and dropped the unflushed
// removals of the expired space items pruned during module loading.

/**
 * Preload every table directory under data/ into memory.
 * Called once at startup before the TCP server accepts connections.
 */
function preloadAll() {
  if (preloaded) return;

  const totalStart = Date.now();
  // First run / fresh container: the data directory may not exist yet.
  if (!fs.existsSync(DATA_DIR)) {
    if (PROCESS_ROLE === persistenceRoles.ROLE.READER) {
      const error = new Error(
        `gameStore reader data directory does not exist: ${DATA_DIR}`,
      );
      error.code = "GAMESTORE_READER_DATA_DIR_MISSING";
      error.filePath = DATA_DIR;
      throw error;
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true });
  const tableDirectories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (PROCESS_ROLE === persistenceRoles.ROLE.READER) {
    const missingJson = tableDirectories.find((table) =>
      !isSqliteTable(table) && !fs.existsSync(dataFilePath(table)));
    if (missingJson) {
      throw passiveJsonReadError(missingJson, "missing");
    }
  }
  const tables = tableDirectories.filter((table) =>
    fs.existsSync(dataFilePath(table)) &&
    !LAZY_STATIC_TABLES.has(table) &&
    (
      !isSqliteTable(table) ||
      persistenceRoles.roleMayMutateTable(PROCESS_ROLE, table)
    ));

  // SQLite-backed tables may not have a data.json directory. Automatically
  // preload only this process's owned tables; foreign durable state remains
  // available through an explicit strict readPersisted call.
  for (const sqliteTable of SQLITE_TABLES) {
    if (
      persistenceRoles.roleMayMutateTable(PROCESS_ROLE, sqliteTable) &&
      !tables.includes(sqliteTable)
    ) {
      tables.push(sqliteTable);
    }
  }

  dbLog(`preloading ${tables.length} tables into memory...`);

  let totalBytes = 0;
  const timings = [];
  const reused = [];

  for (const table of tables) {
    // Port 261115.2: only the persistence owner keeps an early load. It took
    // the owner lease and recovered the journal before that load
    // (ensureSqliteReady), so no other writer can have changed the table since.
    const early = OWNS_PERSISTENCE && isSqliteTable(table) && (table in cache)
      ? earlyLoadedSqliteTables.get(table) : undefined;
    if (early) {
      reused.push({ table, ...early });
      continue;
    }
    renewPersistenceOwnerLeaseAtBoundary();
    const t0 = Date.now();
    const bytes = loadTable(table);
    renewPersistenceOwnerLeaseAtBoundary();
    const elapsed = Date.now() - t0;
    totalBytes += bytes;
    timings.push({ table, bytes, elapsed });
  }

  const totalElapsed = Date.now() - totalStart;

  // Log per-table, sorted slowest first
  timings.sort((a, b) => b.elapsed - a.elapsed);
  for (const { table, bytes, elapsed } of timings) {
    const sizeMB = (bytes / 1024 / 1024).toFixed(1);
    const name = table.padEnd(25);
    const time = String(elapsed).padStart(5) + "ms";
    const size = `(${sizeMB} MB)`.padStart(11);
    dbLog(`  ${pc.cyan(name)} ${pc.white(time)}  ${pc.dim(size)}`);
  }
  for (const { table, ms, bytes } of reused.sort((a, b) => b.ms - a.ms)) {
    dbLog(`  ${pc.cyan(table.padEnd(25))} reused: loaded before the preload in ${ms}ms ` +
      pc.dim(`(${(bytes / 1024 / 1024).toFixed(1)} MB)`));
  }

  const totalMB = (totalBytes / 1024 / 1024).toFixed(1);
  dbLog(
    `${pc.green("cache ready")} — ${tables.length} tables, ` +
    `${totalMB} MB loaded in ${pc.bold(totalElapsed + "ms")}` +
    (reused.length ? `; ${reused.length} already loaded table(s) kept` : ""),
  );
  preloaded = true;
}

// ── Debounced async flush ───────────────────────────────────────────

function advanceFlushBaseline(table, upserts = [], deletes = []) {
  let baseline = flushBaselines[table];
  if (!baseline) {
    baseline = new Map();
    flushBaselines[table] = baseline;
  }
  for (const [rowKey, serialized] of upserts) {
    const systemKey = rockRows.systemKeyOf(table, rowKey);
    if (systemKey !== rowKey) { baseline.set(systemKey, rockRows.NEWER_THAN_BASELINE); continue; }
    rowSubsplit.noteSavedRow(table, rowKey, serialized);
    baseline.set(rowKey, fingerprintRowText(serialized));
  }
  for (const rowKey of deletes) {
    rowSubsplit.forgetSavedRow(table, rowKey);
    baseline.delete(rowKey);
  }
}

function rebuildFlushBaselineFromDisk(table) {
  ensureSqliteReady();
  const baseline = new Map();
  rowSubsplit.resetSavedRows(table);
  for (const { key, json } of sqliteStore.loadRows(table)) {
    const serialized = JSON.stringify(JSON.parse(json));
    rowSubsplit.noteSavedRow(table, key, serialized);
    baseline.set(key, fingerprintRowText(serialized));
  }
  flushBaselines[table] = baseline;
}

function handlePersistenceWorkerAcknowledged(operation) {
  if (!operation || !operation.table || operation.operationId === undefined) {
    throw new Error("persistence worker returned an invalid durable acknowledgment");
  }
  directFailureLogged.delete(operation.table);
  const inFlight = inFlightFlushes.get(operation.table);
  if (!inFlight) {
    if (
      operation.operationId <=
      (lastCompletedPersistenceOperationId.get(operation.table) || 0)
    ) {
      return;
    }
    throw new Error(
      `unexpected persistence acknowledgment ${operation.operationId} for ${operation.table}`,
    );
  }
  if (inFlight.operationId !== operation.operationId) {
    throw new Error(
      `stale persistence acknowledgment ${operation.operationId} cannot resolve ` +
        `${inFlight.operationId} for ${operation.table}`,
    );
  }

  advanceFlushBaseline(operation.table, inFlight.upserts, inFlight.deletes);
  inFlightFlushes.delete(operation.table);
  sharedSyncWaitBudget.acknowledge(operation.table, operation.operationId);
  if (inFlight.direct === true) {
    // The epoch moves to this batch's own mark, never past a mark taken after it.
    const mark = Number.isFinite(inFlight.journalMark) ? inFlight.journalMark : getTableJournalMark(operation.table);
    tableJournalEpochs.set(operation.table, Math.max(getTableJournalEpoch(operation.table), mark));
  }
  lastCompletedPersistenceOperationId.set(operation.table, operation.operationId);
  resolveTableFlushWaiter(operation.table);
  scheduleQueuedTableFlushes();
  clearFlushRetry(operation.table);

  // Mutations made after this batch was captured kept their dirty-row keys.
  // Once the acknowledged baseline is current, let their normal debounce run.
  if (
    dirty.has(operation.table) &&
    (!flushTimers[operation.table] || queuedTableFlushes.has(operation.table)) &&
    process[TEST_STORE_CLEANUP_IN_PROGRESS_SYMBOL] !== true
  ) {
    scheduleFlush(operation.table);
  }
}

function handlePersistenceWorkerRecovered(operations = []) {
  if (!Array.isArray(operations)) {
    throw new Error("persistence recovery callback must provide an operation array");
  }
  const recoveredTables = [];
  for (const operation of operations) {
    if (!operation || !operation.table || operation.operationId === undefined) {
      throw new Error("persistence recovery callback contained an invalid operation");
    }
    const inFlight = inFlightFlushes.get(operation.table);
    if (inFlight) {
      if (inFlight.operationId !== operation.operationId) {
        throw new Error(
          `stale recovery ${operation.operationId} cannot resolve ` +
            `${inFlight.operationId} for ${operation.table}`,
        );
      }
      advanceFlushBaseline(operation.table, inFlight.upserts, inFlight.deletes);
      inFlightFlushes.delete(operation.table);
      sharedSyncWaitBudget.acknowledge(operation.table, operation.operationId);
    } else if (
      operation.operationId >
      (lastCompletedPersistenceOperationId.get(operation.table) || 0)
    ) {
      // Controller recovery can happen after cache construction without a
      // surviving in-memory in-flight record. Rebuild successfully before the
      // operation is considered reconciled.
      rebuildFlushBaselineFromDisk(operation.table);
    }
    lastCompletedPersistenceOperationId.set(
      operation.table,
      Math.max(
        operation.operationId,
        lastCompletedPersistenceOperationId.get(operation.table) || 0,
      ),
    );
    recoveredTables.push(operation.table);
  }
  scheduleQueuedTableFlushes();
  for (const table of new Set(recoveredTables)) {
    resolveTableFlushWaiter(table);
    clearFlushRetry(table);
    if (
      dirty.has(table) &&
      (!flushTimers[table] || queuedTableFlushes.has(table)) &&
      process[TEST_STORE_CLEANUP_IN_PROGRESS_SYMBOL] !== true
    ) {
      scheduleFlush(table);
    }
  }
}

// Persist a SQLite-backed table by diffing its current cache state against
// the last-persisted baseline and upserting/deleting only the rows that
// actually changed — no whole-table rewrite.
// Every dirty key that belongs to the same group + entity as one of `scopedKeys`: its record row and all
// its chunk rows (rowSubsplit) - one system. ONE pass over the dirty set: O(D + K) (FINAL-76 F1; the
// per-key scan this replaces was O(K x D) parseChunkRowKey calls, seconds of game-thread CPU on a bulk
// custody fence). Only a subsplit table stores chunk rows; everywhere else a key's only sibling is its
// own record row, which is already scoped.
function expandScopedSiblings(table, scopedKeys) {
  const set = dirtyRowKeys[table];
  if (!set || !rowSubsplit.tableHasSplit(table)) return scopedKeys;
  const systems = new Set();
  for (const key of scopedKeys) {
    const chunk = rowSubsplit.parseChunkRowKey(key);
    if (chunk) { systems.add(`${chunk.group}${sqliteStore.ROW_KEY_SEP}${chunk.entityKey}`); continue; }
    const at = String(key).indexOf(sqliteStore.ROW_KEY_SEP);
    if (at < 0) continue;
    const rest = String(key).slice(at + 1);
    if (rest.includes(rowSubsplit.SEP)) continue;
    systems.add(String(key));
  }
  if (systems.size === 0) return scopedKeys;
  for (const candidate of set) {
    if (scopedKeys.has(candidate)) continue;
    const chunk = rowSubsplit.parseChunkRowKey(candidate);
    if (systems.has(chunk ? `${chunk.group}${sqliteStore.ROW_KEY_SEP}${chunk.entityKey}` : candidate)) scopedKeys.add(candidate);
  }
  return scopedKeys;
}

// Remove the flushed keys from the table's dirty-row set; report whether other keys are still owed (scopedOut.remaining).
function releaseScopedKeys(table, scopedKeys, options) {
  const set = dirtyRowKeys[table];
  if (set) for (const key of scopedKeys) { set.delete(key); rockRows.release(table, key); }
  const remaining = set ? set.size : 0;
  if (remaining === 0) delete dirtyRowKeys[table];
  if (options.scopedOut) { options.scopedOut.scoped = true; options.scopedOut.remaining = remaining; }
}

// The dirty-row keys write() records for these paths (arrays of path segments), resolved by the SAME function so they cannot drift.
function rowKeysForPaths(table, paths) {
  const keys = new Set();
  const saved = dirtyRowKeys[table], savedFull = fullDirty.has(table);
  dirtyRowKeys[table] = keys;
  try {
    for (const segments of Array.isArray(paths) ? paths : []) {
      if (!Array.isArray(segments) || segments.length === 0) return null;   // a root path scopes nothing
      markRowDirtyKeys(table, segments);
    }
    if (!savedFull && fullDirty.has(table)) return null;                      // a whole-group path scopes nothing
    return keys;
  } finally {
    if (saved === undefined) delete dirtyRowKeys[table]; else dirtyRowKeys[table] = saved;
    if (!savedFull) fullDirty.delete(table);
  }
}

function flushSqliteTable(table, options = {}) {
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "flush");
  assertPersistenceOwnerHealthy();
  ensureSqliteReady();
  if (
    persistenceWorker.isEnabled() &&
    !persistenceWorker.isActive() &&
    inFlightFlushes.size > 0
  ) {
    // A replacement controller/worker must reconcile the prior durable journal
    // before a new batch is created. This is triggered by the next real flush
    // of a dirty table: a write's debounce or a failed flush's retry.
    persistenceWorker.recover(SQLITE_DB_PATH);
  }
  if (inFlightFlushes.has(table)) {
    // Per-table single-flight is part of the persistence protocol. A second
    // diff against the still-unacknowledged baseline could omit a tombstone
    // (for example, insert then delete before the first acknowledgment).
    dirty.add(table);
    return 0;
  }
  // b22 A2 step 3: backpressure. With 16 ops or 64 MB already queued behind the
  // worker, keep the rows dirty (they merge into the next diff) instead of queueing
  // more. A synchronous caller never skips: it waits for its own seq below.
  if (options.sync !== true && directLaneEnabled() && persistenceWorker.directSaturated()) {
    dirty.add(table);
    directBackpressureSkips += 1;
    scheduleFlush(table);
    return 0;
  }
  const diffStartedAt = performance.now();
  let baseline = flushBaselines[table];
  if (!baseline) {
    baseline = new Map();
    rowSubsplit.resetSavedRows(table);
    flushBaselines[table] = baseline;
  }

  // Row-scoped sync flush (blocker 12): only the caller's row keys, only when the table is cleanly tracked (no root write owed,
  // direct lane, dirty-row tracking on); anything else falls back to the whole-table flush, exactly as before.
  let scopedKeys = null;
  if (ROW_SCOPED_FLUSH && options.onlyKeys instanceof Set && options.onlyKeys.size > 0 && DIRTY_ROWS_TRACKING &&
      directLaneEnabled() && dirtyRowKeys[table] && !fullDirty.has(table)) {
    scopedKeys = new Set([...options.onlyKeys].filter(key => dirtyRowKeys[table].has(key)));
    // Nothing else is dirty (read in this same synchronous step as the diff + submit below): this IS the whole-table flush, so it takes the
    // normal path and its ack moves the epoch like any other (R27 C1). A write landing after the submit re-dirties and gets a later mark.
    // FINAL-76 F1: this O(1) check comes FIRST; a bulk fence that names the whole dirty set (genesis / orphan return) then pays no sibling work.
    if (scopedKeys.size === 0 || scopedKeys.size >= dirtyRowKeys[table].size) {
      scopedKeys = null;
    } else {
      // R27 finding 1: the unit of a scoped fence is the SYSTEM (entity), not one chunk row: a subsplit table (legacy layout) marks only the rock's chunk row,
      // so add every dirty key of the same group+entity (its record row and all its chunks); a first-visit system is then durable whole or not at all.
      // One O(D + K) pass (FINAL-76 F1); the size check above already dropped the whole-table case, but expansion can still reach it (all siblings scoped).
      scopedKeys = expandScopedSiblings(table, scopedKeys);
      if (scopedKeys.size >= dirtyRowKeys[table].size) scopedKeys = null;
    }
  }
  const trackedKeys = scopedKeys || dirtyRowKeys[table];
  // Localized changes resolve transient exclusions per touched row. A native
  // removal must not clone/serialize unrelated live transient ships to fence
  // its tombstones. Root/group writes retain the conservative full diff.
  const usePartial =
    DIRTY_ROWS_TRACKING &&
    trackedKeys &&
    !fullDirty.has(table);

  // b24 D1.4: an open cursor whose table was root-written (full diff owed), reloaded or
  // re-baselined is dropped; the dirty-row keys it covered were never cleared, so the
  // ordinary diff below sees all of them.
  let cursor = openDiffCursors > 0 ? diffCursors.get(table) : undefined;
  if (cursor && (!usePartial || cursor.cacheRef !== cache[table] || cursor.baselineRef !== baseline)) {
    closeDiffCursor(table);
    cursor = undefined;
  }
  if (cursor && scopedKeys) {
    // R27 C4 (starvation): a scoped fence must not restart the seeded backlog's budgeted diff. The cursor stays open; the fenced keys leave it
    // (pending ones are dropped, computed results discarded: the scoped diff below is their only writer), then it carries on at its next turn.
    // Seeded-backlog age (G1-B/G3b): how long the budgeted diff of the un-fenced rows has been open while player fences keep passing it.
    const backlogAgeMs = Date.now() - cursor.startedAtMs;
    if (backlogAgeMs >= Number(process.env.EVEJS_SCOPED_BACKLOG_WARN_MS ?? 10000)) {
      const last = scopedBacklogWarnedAt.get(table);
      if (last && Date.now() - last.atMs < SCOPED_BACKLOG_REPEAT_MS) last.held += 1;
      else {
        dbWarn(`[DATABASE] row-scoped fence on ${table}: the budgeted diff of the other dirty rows has been open ${Math.round(backlogAgeMs / 1000)} s ` +
          `(${cursor.keys.length - cursor.index} of ${cursor.keysPlanned} rows still to diff, ${cursor.slices} slice(s))` +
          (last?.held ? `, ${last.held} more fences since the last line` : ""));
        scopedBacklogWarnedAt.set(table, { atMs: Date.now(), held: 0 });
      }
    }
    cursor.keys = cursor.keys.filter((key, index) => index < cursor.index || !scopedKeys.has(key));
    for (const key of scopedKeys) { cursor.results.delete(key); if (cursor.touched) cursor.touched.delete(key); }
    cursor = undefined;
  }
  if (!cursor && usePartial && options.budgeted === true && budgetedDiffEnabled(table)) {
    cursor = openDiffCursor(table, rowSubsplit.expandTrackedKeys(table, trackedKeys, cache[table] || {}, baseline));
  }
  if (cursor) {
    // A debounce turn spends one slice; any other caller (sync flush, durable handoff,
    // shutdown) finishes the cursor now, so there is never a second batch or cursor.
    // LU T3a: a debounce slice also stops at a time budget. Starvation bound: once a cursor has had
    // budgetedDiffMaxTurns() slices (writes keep re-queuing rows), it finishes in this turn, so a
    // capped slice can delay a save but never stop it.
    const bounded = options.budgeted === true && cursor.slices >= budgetedDiffMaxTurns();
    if (bounded) flushStats.budgetedTurnBound = (flushStats.budgetedTurnBound || 0) + 1;
    const sliced = options.budgeted === true && !bounded;
    const finished = runDiffCursor(table, cursor, sliced ? budgetedDiffSliceBytes() : Infinity,
      sliced ? budgetedDiffSliceMs() : Infinity);
    mainThreadBlockLedger.recordPhase("diff", table, diffStartedAt, performance.now() - diffStartedAt);
    if (!finished) {
      dirty.add(table);
      scheduleDiffSlice(table);
      return 0;
    }
    closeDiffCursor(table);
  }
  const snapshot = cursor || usePartial ? cache[table] || {} : buildFlushSnapshot(table) || {};

  const upserts = [];
  const deletes = [];
  // b23 D1.0: rows and bytes this diff re-serialised (mainThreadBlockLedger).
  let serializedRows = 0;
  let serializedBytes = 0;

  if (cursor) {
    for (const [rowKey, serialized] of cursor.results) {
      if (serialized === null) deletes.push(rowKey);
      else if (Array.isArray(serialized)) upserts.push(...serialized); // C50 F3: rock pairs of one system
      else upserts.push([rowKey, serialized]);
    }
    serializedRows = cursor.totalRows;
    serializedBytes = cursor.totalBytes;
    lastClosedDiffCursor = cursor;
    flushStats.partial += 1;
    flushStats.budgeted = (flushStats.budgeted || 0) + 1;
  } else if (usePartial) {
    // Re-serialize ONLY the rows write()/remove() recorded as touched. Each
    // tracked key resolves directly to its stored value (or undefined => the row
    // was removed or is transient) via transientRowIndex.value, which mirrors
    // explodeToRows over buildFlushSnapshot exactly.
    // LU T3a: one synchronous pass, so a split field is bucketed once for all its rows.
    rowSubsplit.withChunkMemo(() => {
      for (const rowKey of rowSubsplit.expandTrackedKeys(table, trackedKeys, snapshot, baseline)) {
        const value = transientRowIndex.value(table, snapshot, rowKey, transientPaths[table]);
        if (value === undefined) {
          if (baseline.has(rowKey)) {
            deletes.push(rowKey);
          }
          continue;
        }
        const rocks = rockRows.capture(table, rowKey, value, baseline);
        if (rocks) {
          for (const pair of rocks) {
            upserts.push(pair);
            serializedRows += 1;
            serializedBytes += pair[1].length;
          }
          continue;
        }
        const serialized = JSON.stringify(value);
        serializedRows += 1;
        serializedBytes += serialized.length;
        if (baseline.get(rowKey) !== fingerprintRowText(serialized)) {
          upserts.push([rowKey, serialized]);
        }
      }
    });
    flushStats.partial += 1;
  } else {
    // Full diff (default / fallback): flatten the whole table to its stored rows
    // and diff every one against the baseline. We re-serialize every row because
    // a root write("/") can't tell write() which entity changed — the diff finds
    // it. The disk write (the expensive part) is already minimal; this is CPU
    // only, on a 2s debounce.
    const rows = sqliteStore.explodeToRows(table, snapshot);
    const present = new Set();
    for (const rowKey of Object.keys(rows)) {
      present.add(rowKey);
      const serialized = JSON.stringify(rows[rowKey]);
      serializedRows += 1;
      serializedBytes += serialized.length;
      if (baseline.get(rowKey) !== fingerprintRowText(serialized)) {
        upserts.push([rowKey, serialized]);
      }
    }
    for (const rowKey of baseline.keys()) {
      if (!present.has(rowKey)) {
        deletes.push(rowKey);
      }
    }
    flushStats.full += 1;
    flushStats.fullByTable[table] = (flushStats.fullByTable[table] || 0) + 1;
  }

  if (!cursor) mainThreadBlockLedger.recordPhase("diff", table, diffStartedAt, performance.now() - diffStartedAt);
  // b29 perf M1: what the diff really sends to disk next to what it re-packed (O(changed rows)).
  let writtenBytes = 0;
  for (const upsert of upserts) writtenBytes += upsert[1].length;
  mainThreadBlockLedger.recordFlushRows(table, serializedRows, serializedBytes, usePartial,
    { writtenRows: upserts.length, writtenBytes, deletedRows: deletes.length });
  if (upserts.length === 0 && deletes.length === 0) {
    if (scopedKeys) {
      // Nothing owed for these keys; the rest of the table is still dirty, so the epoch does NOT move (a resumable fence of another caller
      // reads 'epoch > my mark' as 'my rows are durable').
      releaseScopedKeys(table, scopedKeys, options);
      return 0;
    }
    bumpTableJournalEpoch(table);
    fullDirty.delete(table);
    delete dirtyRowKeys[table];
    rockRows.releaseTable(table);
    dirtySince.delete(table);
    return 0;
  }

  if (directLaneEnabled()) {
    // The worker commits journal + apply in one transaction, in submission order for
    // every table. The main thread only diffed and posts; nothing touches SQLite here.
    // F3 W2 (go1q 77b): the main thread decides 'jumpable' here, with the batch in hand (caller allowlist + size + row scope +
    // no player-cycle batch still pending). The worker only honours the flag and re-checks its own guards.
    const jumpable = smallJumpable(table, options.caller, upserts, deletes, scopedKeys !== null);
    const submitted = persistenceWorker.submitDirect(SQLITE_DB_PATH, table, upserts, deletes, { jumpable });
    inFlightFlushes.set(table, {
      operationId: submitted.operationId, table, upserts, deletes, direct: true, submittedToWorker: true,
      // A scoped batch must not advance the journal epoch: it carries only some of the dirty rows. Its mark is the current epoch (no-op at ack).
      journalMark: scopedKeys ? getTableJournalEpoch(table) : takeTableJournalMark(table),
    });
    // No epoch bump here: on the direct lane the batch is durable when the worker
    // acknowledges it, and the epoch is what resumable fences read as "my rows are durable".
    if (scopedKeys) {
      releaseScopedKeys(table, scopedKeys, options);
    } else {
      fullDirty.delete(table);
      delete dirtyRowKeys[table];
      rockRows.releaseTable(table);
      dirtySince.delete(table);
    }
    if (options.sync === true) {
      const waited = options.syncWait
        ? options.syncWait.wait(table, submitted.operationId, persistenceWorker.waitDirect)
        : persistenceWorker.waitDirect(submitted.operationId, options.syncDeadline?.left(), options.caller);
      if (!waited.durable) {
        if (waited.timedOut === true) persistenceWorker.noteFenceGaveUp(submitted.operationId, options.caller);
        throw directWaitFailure(waited);
      }
    }
    return upserts.length + deletes.length;
  }

  // The journal INSERT is synchronous by design: the exact batch and its
  // AUTOINCREMENT identity must be durable before dirty tracking is released or
  // any asynchronous worker can observe the operation.
  const operation = sqliteStore.enqueuePersistenceOperation(
    table,
    upserts,
    deletes,
    requirePersistenceOwnerFence(),
  );
  const useWorker = persistenceWorker.isEnabled() && options.sync !== true;
  inFlightFlushes.set(table, { ...operation, submittedToWorker: useWorker });
  bumpTableJournalEpoch(table);
  fullDirty.delete(table);
  delete dirtyRowKeys[table];
  rockRows.releaseTable(table);

  // A synchronous caller may block, so it reconciles the journal directly on
  // the main connection. Async writes retain the outbox row until the matching
  // worker acknowledgment is durably consumed.
  if (useWorker) {
    try {
      persistenceWorker.submitWrite(SQLITE_DB_PATH, table, upserts, deletes, {
        operationId: operation.operationId,
        // The enqueue receipt lets the journal match its row without re-parsing it.
        receipt: operation,
      });
    } catch (error) {
      // The exact journal row and in-flight record deliberately remain intact.
      // Startup or an explicit synchronous reconciliation can replay it without
      // substituting an approximate full-state diff.
      throw error;
    }
  } else {
    try {
      const reconciled = sqliteStore.reconcilePersistenceOperation(
        operation.operationId,
        table,
        requirePersistenceOwnerFence(),
      );
      if (!reconciled) {
        throw new Error(
          `persistence operation ${operation.operationId} disappeared before reconciliation`,
        );
      }
    } catch (error) {
      // The journal remains authoritative if the transaction rolled back.
      throw error;
    }
    advanceFlushBaseline(table, operation.upserts, operation.deletes);
    inFlightFlushes.delete(table);
  }
  return upserts.length + deletes.length;
}

// b22 A2 step 3. EVEJS_PERSISTENCE_DIRECT=0 restores the main-thread journal path.
let directBackpressureSkips = 0;
function directLaneEnabled() {
  return persistenceWorker.isEnabled() && process.env.EVEJS_PERSISTENCE_DIRECT !== "0";
}

// go1q 85 (DIAG c34 stock fence, Q4): how many row keys of `table` are written but not flushed yet,
// or null when a row-scoped fence cannot narrow the batch at all (row-scoped flush or dirty-row
// tracking off, the direct lane off, or the table owes a full diff / is not SQLite). A caller that
// holds a row-scoped fence compares its own key count with this: a scope that names the whole dirty
// set makes flushSqliteTable take the whole-table flush anyway, so it has nothing to gain from the
// synchronous lane and should ask for the queued handoff instead (no wait while the worker is free).
function getDirtyRowCount(table) {
  if (!ROW_SCOPED_FLUSH || !DIRTY_ROWS_TRACKING || !directLaneEnabled() || !isSqliteTable(table)) return null;
  if (fullDirty.has(table)) return null;
  return dirtyRowKeys[table] ? dirtyRowKeys[table].size : 0;
}

// F3 W2 (go1q 77b, 7 Dec; Opus review C1/C2): a SMALL player-mining fence may jump a big npc/mining chunk train at its next
// boundary. The caller -> table map is 1:1, so a caller name can never mark a different table; a depletion fence must be the
// ROW-SCOPED one (the whole-table fallback keeps waiting); the size cap keeps the jumped transaction bounded (<=2 rows/64 KB);
// and no player-cycle batch may still be pending - the completed write must never pass its own intent/grant/depletion (R9).
// miningCargoCommits is tagged "mining.cargoCommit" only for the PLAYER commit path (miningCargoCommits.write); NPC/corp writes
// use "mining.cargoCommitNpc" and are never jumpable. Rollback: EVEJS_DIRECT_JUMP_SMALL='' (also stops the worker honouring it).
const SMALL_JUMP_CALLER_TABLE = new Map([
  ["mining.cargoCommit", "miningCargoCommits"],
  ["mining.cargoDepletion", "miningRuntimeState"],
  ["mining.itemsGrant", "items"],
]);
const SMALL_JUMP_TABLES = new Set(SMALL_JUMP_CALLER_TABLE.values());
const SMALL_JUMP_MAX_ROWS = 2;
const SMALL_JUMP_MAX_BYTES = 64 * 1024;
function smallJumpable(table, caller, upserts, deletes, scoped) {
  if (SMALL_JUMP_CALLER_TABLE.get(caller) !== table) return false;
  if (caller === "mining.cargoDepletion" && scoped !== true) return false;
  if (upserts.length + deletes.length === 0 || upserts.length + deletes.length > SMALL_JUMP_MAX_ROWS) return false;
  let bytes = 0;
  for (const [key, json] of upserts) bytes += key.length + json.length;
  for (const key of deletes) bytes += key.length;
  if (bytes > SMALL_JUMP_MAX_BYTES) return false;
  return !persistenceWorker.hasPendingDirectOn(SMALL_JUMP_TABLES);
}

// A failed direct batch blocked every later batch behind it. Put exactly its rows back under dirty-row tracking so the next
// flush re-diffs them: no full-table diff, the baseline was never advanced.
// A single-transaction batch committed nothing, so a re-diff against the baseline is exact. A CHUNKED batch (X2: mining / dungeon in the
// world worker) may have committed chunks 1..k-1 before chunk k failed (failure.mayBePartial): a key that is by now equal to the baseline,
// or absent in both memory and baseline, would send no statement and the committed chunk's row would stay on disk (stale / resurrected).
// So those keys get a sentinel baseline entry: present in memory -> the next diff upserts it, absent -> it deletes it (a delete of a row
// that never landed is harmless). R34 21:58 B1.
const directFailureLogged = new Map(); // table -> last logged failure text
function handleDirectLaneFailure(failure) {
  const table = failure && failure.table;
  // R23 28 Nov: a refused row is retried forever by design (strict lane); log each distinct
  // table + row key + schema error once, not on every retry. Cleared when the table next saves.
  const failureText = `persistence direct write failed${table ? ` for ${table}` : ""}: ${failure && failure.error}`;
  if (!table || directFailureLogged.get(table) !== failureText) {
    if (table) directFailureLogged.set(table, failureText);
    dbErr(failureText);
  }
  if (!table) return;
  const inFlight = inFlightFlushes.get(table);
  if (!inFlight || inFlight.operationId !== failure.operationId) return;
  sharedSyncWaitBudget.acknowledge(table, failure.operationId);
  inFlightFlushes.delete(table);
  let keys = dirtyRowKeys[table];
  if (!keys) { keys = new Set(); dirtyRowKeys[table] = keys; }
  // C50 F3: a rock key puts its SYSTEM back. Every row of the failed batch loses its rock entry, whole rows too: a rock written while
  // the batch was in flight must not narrow the retry of what that batch carried.
  const failedKeys = [...inFlight.upserts.map(([rowKey]) => rockRows.systemKeyOf(table, rowKey)), ...inFlight.deletes];
  for (const rowKey of failedKeys) { keys.add(rowKey); rockRows.release(table, rowKey); }
  if (failure.mayBePartial === true) {
    let baseline = flushBaselines[table];
    if (!baseline) { baseline = new Map(); flushBaselines[table] = baseline; }
    for (const rowKey of failedKeys) baseline.set(rowKey, "x2-may-be-partial");
  }
  dirty.add(table);
  resolveTableFlushWaiter(table);
  scheduleFlush(table);
}

// A failed or uncertain worker operation stays single-flight and journaled.
// Never replace it with a full-state diff: only its exact tombstones/upserts are
// safe to reconcile, either synchronously or during startup recovery.
function handlePersistenceWorkerError(table, error, failure) {
  dbErr(`persistence worker write failed${table ? ` for ${table}` : ""}: ${error}`);
  if (failure && table) {
    const inFlight = inFlightFlushes.get(table);
    if (inFlight && inFlight.operationId !== failure.operationId) {
      dbWarn(
        `ignored failure ${failure.operationId} while ${inFlight.operationId} is in flight for ${table}`,
      );
    }
  }
}
persistenceWorker.onAcknowledged(handlePersistenceWorkerAcknowledged);
persistenceWorker.onDirectAcknowledged(handlePersistenceWorkerAcknowledged);
persistenceWorker.onDirectFailed(handleDirectLaneFailure);
// A refused row is set aside so the rest of its batch, its table and the next
// start still save. The writer that produced it has a bug; name the row loudly.
sqliteStore.onRejectedRows((rows) => {
  for (const row of rows) {
    dbErr(
      `save refused ${row.kind} of ${row.table} row ${JSON.stringify(row.key)} ` +
        `(operation ${row.operationId}): ${row.error}. The rest of the save went through; ` +
        "the refused row is kept in _persistence_rejected_rows.",
    );
  }
});
persistenceWorker.onRecovered(handlePersistenceWorkerRecovered);
persistenceWorker.onError(handlePersistenceWorkerError);
persistenceWorker.onOwnerError(failPersistenceOwner);
// Not a failure: the keeper missed a renewal window, then confirmed against the
// owner row that the role is still ours. Storage was too slow to renew inside
// busy_timeout, which is worth saying out loud before it becomes an outage.
persistenceWorker.onOwnerRecovered((recovery) => {
  // #628 N1.2: the keeper's recovery ends the write path's reclaim back-off too.
  if (recovery && recovery.recovered) clearOwnerReclaimBackoff();
  if (recovery && recovery.recovered && recovery.leaseExpiresAt && persistenceOwnerFence) {
    persistenceOwnerFence = {
      ...persistenceOwnerFence,
      leaseExpiresAt: recovery.leaseExpiresAt,
    };
  }
  const cause = (recovery && recovery.reason) || "unknown cause";
  dbWarn(
    recovery && recovery.recovered
      ? `persistence owner lease for ${PROCESS_ROLE} lapsed and was reclaimed ` +
          `unclaimed: ${cause}`
      : `persistence owner lease for ${PROCESS_ROLE} lapsed and the owner row ` +
          `could not be read; keeping the role: ${cause}`,
  );
});
persistenceCallbacksReady = true;

// Record which stored row a successful write/remove touched, for the flush fast
// path. Conservative: anything that can't be mapped to a single localizable row
// (root writes, whole-group writes, an empty path) marks the table fullDirty so
// the next flush uses the exact full diff. No-op when tracking is disabled or
// the table is not SQLite-backed.
function budgetedDiffSliceBytes() {
  const configured = Number(process.env.EVEJS_BUDGETED_DIFF_SLICE_BYTES);
  return Number.isFinite(configured) && configured > 0 ? configured : BUDGETED_DIFF_SLICE_BYTES_DEFAULT;
}

// LU T3a (20 Nov 2026): the byte budget does not bound time - a row's cost is not its size (an
// emptied 32-rock row counts 64 bytes but used to scan every rock of its system). Second budget:
// milliseconds per slice. Test/rollback knobs only: EVEJS_BUDGETED_DIFF_SLICE_MS (0 = no time
// cap), EVEJS_BUDGETED_DIFF_MAX_TURNS (slices before a cursor finishes in one turn).
const BUDGETED_DIFF_SLICE_MS_DEFAULT = 8;
const BUDGETED_DIFF_MAX_TURNS_DEFAULT = 400;
function budgetedDiffSliceMs() {
  const raw = process.env.EVEJS_BUDGETED_DIFF_SLICE_MS;
  if (raw === undefined || raw === "") return BUDGETED_DIFF_SLICE_MS_DEFAULT;
  const configured = Number(raw);
  if (!Number.isFinite(configured) || configured < 0) return BUDGETED_DIFF_SLICE_MS_DEFAULT;
  return configured === 0 ? Infinity : configured;
}

function budgetedDiffMaxTurns() {
  const configured = Number(process.env.EVEJS_BUDGETED_DIFF_MAX_TURNS);
  return Number.isFinite(configured) && configured >= 1 ? Math.trunc(configured) : BUDGETED_DIFF_MAX_TURNS_DEFAULT;
}

function budgetedDiffEnabled(table) {
  return BUDGETED_DIFF_TABLES.has(table) && process.env.EVEJS_BUDGETED_DIFF !== "0";
}

function openDiffCursor(table, keys) {
  const cursor = {
    table, keys: [...keys], index: 0, results: new Map(), touched: null,
    cacheRef: cache[table], baselineRef: flushBaselines[table],
    slices: 0, totalRows: 0, totalBytes: 0, keysPlanned: 0, maxRowBytes: 0,
    lastSliceBytes: 0, lastSliceMs: 0, startedAtMs: Date.now(),
    maxSliceMs: 0, timeCappedSlices: 0,
  };
  cursor.keysPlanned = cursor.keys.length;
  diffCursors.set(table, cursor);
  openDiffCursors = diffCursors.size;
  return cursor;
}

function closeDiffCursor(table) {
  if (diffCursors.delete(table)) openDiffCursors = diffCursors.size;
}

function noteDiffCursorTouch(table, segments) {
  const cursor = diffCursors.get(table);
  if (!cursor) return;
  // The same keys markRowDirty is about to record, into the cursor's own set.
  const saved = dirtyRowKeys[table];
  const touched = cursor.touched || new Set();
  dirtyRowKeys[table] = touched;
  try { markRowDirtyKeys(table, segments); } finally { dirtyRowKeys[table] = saved; }
  cursor.touched = touched;
}

// Diff the cursor's rows until the budget is spent (at least one row per slice) or it is done.
// Touched rows are re-queued and re-diffed; a later result for a row replaces the earlier one.
// Returns true when every row is diffed and nothing was touched since.
function runDiffCursor(table, cursor, budgetBytes, budgetMs = Infinity) {
  const sliceStartedAt = performance.now();
  cursor.slices += 1;
  // Known gap (ruling rule 3): a cache object changed in place, without write(), after its
  // slice is not re-diffed. The test lanes' lost-write detector checks every slice.
  mutationDetector.observe(table, "/", cache[table], getTableMutationRevision(table));
  // The cursor keeps its chunk memo across slices while nothing writes the table: a time-capped
  // slice may diff a single row, and re-bucketing a 5,700-rock system for each one would spread
  // the old cost over many turns instead of removing it. Any write()/remove() bumps the revision.
  const revision = getTableMutationRevision(table);
  if (!cursor.chunkMemo || cursor.chunkMemoRevision !== revision) {
    cursor.chunkMemo = new WeakMap();
    cursor.chunkMemoRevision = revision;
  }
  // The time budget runs from here: the lost-write detector above is armed only by the test env
  // files, and its whole-table check must not leave a test-lane slice over budget before its first row.
  const budgetStartedAt = performance.now();
  const done = rowSubsplit.withChunkMemo(
    () => runDiffCursorSlice(table, cursor, budgetBytes, budgetMs, budgetStartedAt), cursor.chunkMemo);
  cursor.lastSliceMs = performance.now() - sliceStartedAt;
  if (cursor.lastSliceMs > cursor.maxSliceMs) cursor.maxSliceMs = cursor.lastSliceMs;
  return done;
}

function runDiffCursorSlice(table, cursor, budgetBytes, budgetMs, sliceStartedAt) {
  const snapshot = cache[table] || {};
  const baseline = flushBaselines[table];
  let spent = 0;
  let rows = 0;
  let done = false;
  while (true) {
    if (cursor.index >= cursor.keys.length) {
      if (!cursor.touched || cursor.touched.size === 0) { done = true; break; }
      const touched = cursor.touched;
      cursor.touched = null;
      cursor.keys = [...rowSubsplit.expandTrackedKeys(table, touched, snapshot, baseline)];
      cursor.index = 0;
      continue;
    }
    if (spent >= budgetBytes) break;
    // At least one row per slice; after it, the time budget (checked per row) ends the slice too.
    if (rows > 0 && budgetMs !== Infinity && performance.now() - sliceStartedAt >= budgetMs) {
      cursor.timeCappedSlices += 1;
      break;
    }
    const rowKey = cursor.keys[cursor.index++];
    rows += 1;
    const value = transientRowIndex.value(table, snapshot, rowKey, transientPaths[table]);
    if (value === undefined) {
      if (baseline.has(rowKey)) cursor.results.set(rowKey, null);
      else cursor.results.delete(rowKey);
      spent += BUDGETED_DIFF_DELETE_COST;
      continue;
    }
    const rocks = rockRows.capture(table, rowKey, value, baseline);
    if (rocks) {
      let bytes = 0;
      for (const [, text] of rocks) bytes += text.length;
      spent += bytes;
      cursor.totalRows += rocks.length;
      cursor.totalBytes += bytes;
      if (bytes > cursor.maxRowBytes) cursor.maxRowBytes = bytes;
      cursor.results.set(rowKey, rocks);
      continue;
    }
    const serialized = JSON.stringify(value);
    spent += serialized.length;
    cursor.totalRows += 1;
    cursor.totalBytes += serialized.length;
    if (serialized.length > cursor.maxRowBytes) cursor.maxRowBytes = serialized.length;
    if (baseline.get(rowKey) !== fingerprintRowText(serialized)) cursor.results.set(rowKey, serialized);
    else cursor.results.delete(rowKey);
  }
  cursor.lastSliceBytes = spent;
  return done;
}

// R27 C2 (key-set drift guard): a caller that fences with onlyPaths opens a write scope BEFORE its write(); every dirty key its own writes mark
// since is recorded. flushTableSync(table, { onlyPaths, writeScope }) falls back to the whole-table flush (and says so) when the writes touched
// a row the caller did not name. A scope that is never ended expires by itself.
const writeScopes = new Map();   // table -> Set(scope)
const WRITE_SCOPE_FULL = "\u0000full";
const WRITE_SCOPE_TTL_MS = 10000;
function beginWriteScope(table) {
  const scope = { keys: new Set(), expiresAtMs: Date.now() + WRITE_SCOPE_TTL_MS, end() {
    const set = writeScopes.get(table);
    if (set) { set.delete(scope); if (set.size === 0) writeScopes.delete(table); }
  } };
  let set = writeScopes.get(table);
  if (!set) { set = new Set(); writeScopes.set(table, set); }
  set.add(scope);
  return scope;
}
function recordScopedWrite(table, segments) {
  const set = writeScopes.get(table);
  if (!set) return;
  const now = Date.now();
  let keys;
  for (const scope of [...set]) {
    if (scope.expiresAtMs < now) { scope.end(); continue; }
    if (keys === undefined) keys = rowKeysForPaths(table, [segments]);
    if (keys === null) scope.keys.add(WRITE_SCOPE_FULL); else for (const key of keys) scope.keys.add(key);
  }
}

// R27 C4: when the table first became dirty again after its last submit (oldest un-submitted write); read by getPersistenceCounters.
const dirtySince = new Map();

function markRowDirty(table, segments) {
  if (!DIRTY_ROWS_TRACKING || !isSqliteTable(table)) {
    return;
  }
  if (!dirtySince.has(table)) dirtySince.set(table, Date.now());
  if (writeScopes.size > 0) recordScopedWrite(table, segments);
  if (fullDirty.has(table)) {
    return;
  }
  // b24 D1.4: a row touched while its table's diff cursor is open is diffed again before the
  // commit, so the one batch carries its latest value (or its deletion).
  if (openDiffCursors > 0) noteDiffCursorTouch(table, segments);
  rockRows.noteWrite(table, segments, dirtyRowKeys[table]);
  markRowDirtyKeys(table, segments);
}

function markRowDirtyKeys(table, segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    fullDirty.add(table); // root write/overwrite — whole table may have changed
    return;
  }
  const groups = sqliteStore.rowGroupsFor(table);
  const first = segments[0];
  if (groups && groups.includes(first)) {
    if (segments.length === 1) {
      fullDirty.add(table); // wrote/removed the whole group blob
      return;
    }
    let set = dirtyRowKeys[table];
    if (!set) {
      set = new Set();
      dirtyRowKeys[table] = set;
    }
    // Tables whose entities are themselves split into rock rows: a write below the rocks
    // marks the one rock row; anything above marks the record and (by wildcard) its rock rows.
    const subKeys = rowSubsplit.dirtyKeysForPath(table, segments);
    if (subKeys) {
      for (const subKey of subKeys) set.add(subKey);
      set.add(first);
      return;
    }
    set.add(`${first}${sqliteStore.ROW_KEY_SEP}${segments[1]}`); // the entity row
    set.add(first); // the group skeleton row, to match explodeToRows' output
    return;
  }
  let set = dirtyRowKeys[table];
  if (!set) {
    set = new Set();
    dirtyRowKeys[table] = set;
  }
  set.add(first); // flat / scalar top-level row
}

// A root write normally cannot prove which rows changed, so it correctly falls
// back to a full diff. Owner modules that already have a complete mutation
// change-set may provide exact paths and retain root-write cache semantics while
// still localizing the durable rows. An empty/invalid hint is never trusted.
function getKnownRootWriteSegments(knownChangedPaths) {
  if (!Array.isArray(knownChangedPaths) || knownChangedPaths.length === 0) {
    return null;
  }

  const changedSegments = [];
  for (const pathKey of knownChangedPaths) {
    if (typeof pathKey !== "string" || !pathKey.startsWith("/")) {
      return null;
    }
    const segments = getSegments(pathKey);
    if (segments.length === 0) {
      return null;
    }
    changedSegments.push(segments);
  }
  return changedSegments;
}

function markRootWriteDirty(table, changedSegments) {
  if (!changedSegments) {
    markRowDirty(table, []);
    return;
  }
  for (const segments of changedSegments) {
    markRowDirty(table, segments);
    if (fullDirty.has(table)) {
      return;
    }
  }
  rockRows.releaseTable(table); // C50 F3: the cache object was replaced; whole rows
}

// A failed multi-row compensation must not leak a partial preimage through a
// debounce, explicit fence or shutdown. The owning service retains its release
// handle until every compensation row has been staged coherently.
function holdTableFlush(table) {
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "hold flush");
  assertPersistenceOwnerHealthy();
  tableFlushHolds.set(table, (tableFlushHolds.get(table) || 0) + 1);
  if (flushTimers[table]) clearTimeout(flushTimers[table]);
  delete flushTimers[table];
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = tableFlushHolds.get(table) - 1;
    if (remaining > 0) tableFlushHolds.set(table, remaining);
    else {
      tableFlushHolds.delete(table);
      if (dirty.has(table)) scheduleFlush(table);
      const waiters = tableFlushHoldWaiters.get(table);
      if (waiters) {
        tableFlushHoldWaiters.delete(table);
        for (const resolve of waiters) resolve();
      }
    }
  };
}

// Resolves once no hold remains on the table (a release may re-take one for another row, so
// callers loop on tableFlushHolds.has()). Never resolves while the hold stands, like stock's
// group save, which leaves held tables out of its group and keeps the waiter waiting.
function waitForTableFlushHold(table) {
  if (!tableFlushHolds.has(table)) return Promise.resolve();
  return new Promise((resolve) => {
    let waiters = tableFlushHoldWaiters.get(table);
    if (!waiters) tableFlushHoldWaiters.set(table, waiters = new Set());
    waiters.add(resolve);
  });
}

function scheduleFlush(table) {
  dirty.add(table);
  // b24 D1.4: a write must not push an open cursor's next slice back by the debounce.
  if (openDiffCursors > 0 && flushTimers[table] && diffCursors.has(table)) return;

  if (flushTimers[table]) {
    clearTimeout(flushTimers[table]);
    delete flushTimers[table];
  }
  if (tableFlushHolds.has(table)) {
    delete flushTimers[table];
    return;
  }

  if (suspendedTableFlushes.has(table)) return;
  // A previously requested durable fence may finish after acknowledgment even
  // for a manual table; suspension and flush prerequisites remain hard fences.
  if (manualFlushTables.has(table) && !queuedTableFlushes.has(table)) return;

  // Stock 261126.2: a table written more often than the debounce must still flush by its
  // first-unsaved-write deadline. performance.now() follows the real clock as setTimeout
  // does; the harness may drive Date.now() as game time.
  const now = performance.now();
  if (flushDeadlines[table] === undefined) flushDeadlines[table] = now + FLUSH_MAX_WAIT_MS;
  const debounceMs = (queuedTableFlushes.has(table) || deferredBackgroundFlushes.has(table)) &&
    inFlightFlushes.size === 0 ? 0 : FLUSH_DELAY_MS;
  const timer = setTimeout(() => runFlushTimer(table),
    Math.max(0, Math.min(debounceMs, flushDeadlines[table] - now)));
  // A debounce is not a reason to keep a process alive. The server's loop never
  // empties, so this changes nothing there; a test process that wrote once and
  // finished used to sit idle for the full two seconds waiting for a flush that
  // the `exit` handler's flushAllSync() performs anyway.
  if (typeof timer.unref === "function") timer.unref();
  flushTimers[table] = timer;
}

// b24 D1.4: the next slice runs on a later event-loop turn, so ticks run in between.
function scheduleDiffSlice(table) {
  if (flushTimers[table]) clearTimeout(flushTimers[table]);
  const timer = setTimeout(() => runFlushTimer(table), 0);
  if (typeof timer.unref === "function") timer.unref();
  flushTimers[table] = timer;
}

let lastClosedDiffCursor = null;
function diffCursorStateForTests(table) {
  const open = diffCursors.get(table);
  const cursor = open || (lastClosedDiffCursor && lastClosedDiffCursor.table === table ? lastClosedDiffCursor : null);
  if (!cursor) return { active: false };
  const { slices, totalRows, totalBytes, keysPlanned, maxRowBytes, lastSliceBytes, lastSliceMs,
    maxSliceMs, timeCappedSlices } = cursor;
  return { active: Boolean(open), slices, totalRows, totalBytes, keysPlanned, maxRowBytes, lastSliceBytes, lastSliceMs,
    maxSliceMs, timeCappedSlices };
}

function runFlushTimer(table) {
  delete flushTimers[table];
  // Port 261126.2 (F1): a sink table of flushTablesAsync waits, by timer only, until its source table has been handed to
  // the lane (no longer dirty); the wait is bounded so a stuck source can never starve it.
  const ordering = flushOrderedAfter.get(table);
  if (ordering) {
    if (dirty.has(ordering.source) && Date.now() < ordering.untilMs) {
      const timer = setTimeout(() => runFlushTimer(table), FLUSH_ORDER_POLL_MS);
      if (typeof timer.unref === "function") timer.unref();
      flushTimers[table] = timer;
      return;
    }
    flushOrderedAfter.delete(table);
  }
  // A diff slice does not touch the writer; only its final commit queues behind the worker.
  if (DURABLE_FENCE_QUEUE && inFlightFlushes.size > 0 && persistenceWorker.isActive() && !diffCursors.has(table)) {
    const now = Date.now();
    const deadline = deferredBackgroundFlushes.get(table) ?? now + BACKGROUND_FLUSH_MAX_DEFER_MS;
    if (now < deadline) {
      // The acknowledgment reschedules it (scheduleQueuedTableFlushes); this
      // timer is only the bound for a worker that stays busy.
      deferredBackgroundFlushes.set(table, deadline);
      const timer = setTimeout(() => runFlushTimer(table), deadline - now);
      if (typeof timer.unref === "function") timer.unref();
      flushTimers[table] = timer;
      return;
    }
  }
  deferredBackgroundFlushes.delete(table);
  mainThreadBlockLedger.measure("gameStore.flushTimer", table, () => flushTable(table, { budgeted: true }));
}

function setTableAutoFlush(table, enabled = true) {
  const normalizedTable = String(table || "").trim();
  if (!normalizedTable) {
    return { success: false, errorMsg: "TABLE_REQUIRED" };
  }
  if (enabled === false) {
    manualFlushTables.add(normalizedTable);
    if (flushTimers[normalizedTable]) {
      clearTimeout(flushTimers[normalizedTable]);
      delete flushTimers[normalizedTable];
    }
    return { success: true, autoFlush: false };
  }
  manualFlushTables.delete(normalizedTable);
  if (dirty.has(normalizedTable) && !suspendedTableFlushes.has(normalizedTable)) {
    scheduleFlush(normalizedTable);
  }
  return { success: true, autoFlush: true };
}

function registerTableFlushPrerequisite(table, key, callback) {
  const normalizedTable = String(table || "").trim();
  const normalizedKey = String(key || "").trim();
  if (!normalizedTable || !normalizedKey || typeof callback !== "function") {
    return { success: false, errorMsg: "FLUSH_PREREQUISITE_INVALID" };
  }
  let prerequisites = tableFlushPrerequisites.get(normalizedTable);
  if (!prerequisites) {
    prerequisites = new Map();
    tableFlushPrerequisites.set(normalizedTable, prerequisites);
  }
  prerequisites.set(normalizedKey, callback);
  return { success: true, registered: true, key: normalizedKey };
}

function unregisterTableFlushPrerequisite(table, key) {
  const normalizedTable = String(table || "").trim();
  const normalizedKey = String(key || "").trim();
  const prerequisites = tableFlushPrerequisites.get(normalizedTable);
  const removed = Boolean(prerequisites && prerequisites.delete(normalizedKey));
  if (prerequisites && prerequisites.size === 0) {
    tableFlushPrerequisites.delete(normalizedTable);
  }
  return { success: true, removed };
}

function runTableFlushPrerequisites(table) {
  const prerequisites = tableFlushPrerequisites.get(table);
  if (!prerequisites || prerequisites.size === 0) {
    return { success: true, checked: 0 };
  }
  if (activeTableFlushPrerequisites.has(table)) {
    return { success: false, errorMsg: "FLUSH_PREREQUISITE_REENTRANT" };
  }
  activeTableFlushPrerequisites.add(table);
  try {
    for (const [key, callback] of prerequisites) {
      let result;
      try {
        result = callback();
      } catch (error) {
        return {
          success: false,
          errorMsg: "FLUSH_PREREQUISITE_FAILED",
          prerequisite: key,
          cause: error && (error.code || error.message) || "UNKNOWN",
          ...(isPersistencePending(error) ? { pending: true, busy: true, timedOut: error.timedOut === true } : {}),
        };
      }
      if (result && typeof result.then === "function") {
        return {
          success: false,
          errorMsg: "FLUSH_PREREQUISITE_ASYNC_UNSUPPORTED",
          prerequisite: key,
        };
      }
      if (result === false || (result && result.success === false)) {
        return {
          success: false,
          errorMsg: result && result.errorMsg || "FLUSH_PREREQUISITE_FAILED",
          prerequisite: key,
          cause: "FLUSH_PREREQUISITE_REJECTED",
          ...(isPersistencePending(result) ? { pending: true, busy: true, timedOut: result.timedOut === true } : {}),
        };
      }
    }
    return { success: true, checked: prerequisites.size };
  } finally {
    activeTableFlushPrerequisites.delete(table);
  }
}

function flushTable(table, options = {}) {
  // 261108.1 holdTableFlush: a held table never flushes, forced or not (the owner releases it
  // once its compensation rows are staged). Checked before LU's suspension head.
  if (tableFlushHolds.has(table)) {
    return { success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false, handedOff: false };
  }
  if (suspendedTableFlushes.has(table) && options.force !== true) {
    return {
      success: false,
      errorMsg: "FLUSH_SUSPENDED",
      reason: suspendedTableFlushes.get(table),
      flushed: false,
      handedOff: false,
    };
  }
  if (!dirty.has(table)) {
    resolveTableFlushWaiter(table);
    // b22.x A2: nothing new to post, but the table's last DIRECT batch may still be unacknowledged.
    // It is not durable until the worker acks it (a kill before the ack loses it), so a second fence
    // on the same rows (capsuleerRecovery settleAwaiting -> storage.fence(), any re-fencer) must read
    // pending, exactly like the post that sent it. The ack bumps the epoch and resolves the waiter.
    // A legacy-lane in-flight batch is already in the journal (replayed on restart): durable.
    const awaitingAck = inFlightFlushes.get(table)?.direct === true;
    return {
      success: true,
      errorMsg: null,
      flushed: false,
      handedOff: inFlightFlushes.has(table),
      blocked: false,
      pendingDirty: awaitingAck,
      rows: 0,
    };
  }
  // 0.12.6 cancels the pending debounce before the shared body deletes the timer key.
  // Living Universe owns the head above (suspension check, structured returns) and defers
  // dirty.delete(table) until after runTableFlushPrerequisites, which is what the already
  // merged body below expects.
  if (flushTimers[table]) {
    clearTimeout(flushTimers[table]);
  }
  delete flushTimers[table];
  // All these tables share one SQLite writer. A queued source checkpoint must
  // also wait for another table's worker batch: otherwise saving its recipient
  // intent would merely move the same lock wait to a new journal INSERT.
  if (queuedTableFlushes.has(table) && inFlightFlushes.size > 0 && persistenceWorker.isActive()) {
    persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "flush");
    assertPersistenceOwnerHealthy();
    return { success: true, errorMsg: null, flushed: false, handedOff: false,
      blocked: true, pendingDirty: true, rows: 0 };
  }
  const prerequisiteResult = runTableFlushPrerequisites(table);
  if (!prerequisiteResult.success) {
    return {
      ...prerequisiteResult,
      flushed: false,
      handedOff: false,
      pendingDirty: true,
    };
  }
  dirty.delete(table);
  delete flushDeadlines[table];
  deferredBackgroundFlushes.delete(table);

  try {
    persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "flush");
    assertPersistenceOwnerHealthy();
    if (isSqliteTable(table)) {
      const wasInFlight = inFlightFlushes.has(table);
      // The journal insert runs on the main connection here too, not only on the sync path.
      const rows = mainThreadBlockLedger.measureSave("gameStore.flushTable", table, () =>
        flushSqliteTable(table, { budgeted: options.budgeted === true }), sqliteStore.recordSaveDiagnostic);
      // Direct lane: a batch just posted to the worker is not durable until it is
      // acknowledged. Every "is this handoff durable" check reads blocked/pendingDirty, so
      // report it as pending; the epoch and the flush waiter resolve on the ack.
      const awaitingAck = inFlightFlushes.get(table)?.direct === true;
      const pendingDirty = dirty.has(table) || awaitingAck;
      clearFlushRetry(table);
      resolveTableFlushWaiter(table);
      return {
        success: true,
        errorMsg: null,
        flushed: rows > 0,
        handedOff: inFlightFlushes.has(table),
        blocked: wasInFlight && pendingDirty,
        pendingDirty,
        rows,
      };
    }
    const data = buildFlushSnapshot(table);
    const json = JSON.stringify(data, null, 2);
    safeWriteFileSync(dataFilePath(table), json);
    bumpTableJournalEpoch(table);
    clearFlushRetry(table);
    resolveTableFlushWaiter(table);
    return { success: true, errorMsg: null, flushed: true, handedOff: false, rows: 1 };
  } catch (err) {
    dbErr(`flush FAILED for ${table}: ${err.message}`);
    dirty.add(table);
    scheduleFlushRetry(table);
    return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, handedOff: false };
  }
}

// Force the current dirty batch into the SQLite persistence journal now,
// without waiting for the ordinary quiet-period debounce. SQLite-backed
// tables are then applied by the persistence worker; the journal insert made
// by flushSqliteTable is synchronous, so a successful return is a durable
// handoff even though the final table update remains asynchronous.
// Port 261126.2 (exports check): stock's multi-table async flush, used by stock's reworked
// skillQueueRuntime.commitDurableSkillState. LU equivalent = the LU per-table hand-off
// (flushTableAsync owns the fence, budget and waiter accounting), one call per unique table.
function registerTableFlushOrder(tables) {
  const ordered = [...new Set(tables)];
  for (let index = 1; index < ordered.length; index++) {
    const sources = flushOrderPairs.get(ordered[index]) || new Set();
    sources.add(ordered[index - 1]);
    flushOrderPairs.set(ordered[index], sources);
  }
}

// Stable reorder: a registered source that sits after its sink moves to just before it; nothing else moves.
function orderForShutdownFlush(tables) {
  const out = [...tables];
  for (let pass = 0; pass < out.length; pass++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) {
      for (const source of flushOrderPairs.get(out[i]) || []) {
        const at = out.indexOf(source);
        if (at > i) { out.splice(at, 1); out.splice(i, 0, source); moved = true; i++; }
      }
    }
    if (!moved) break;
  }
  return out;
}

function flushTablesAsync(tables) {
  const ordered = [...new Set(tables)];
  registerTableFlushOrder(ordered);
  for (let index = 0; index < ordered.length; index++) {
    const source = ordered[index];
    const result = flushTableAsync(source);
    // The lane commits in submit order, one batch per table (no multi-table atomic submit), so the order of `tables` is
    // the order a crash can persist. A table still waiting behind its own in-flight batch has NOT entered the lane, and
    // flushTableAsync has just cleared its timer. A LATER table must not pass it: not through this loop, and not
    // through its own armed debounce timer (under load an ack takes seconds). So re-arm the blocked table and tell
    // runFlushTimer that each later table is ordered after it; only the timer path is ordered, a forced or shutdown
    // flush of any table is never refused.
    if (!result || result.blocked !== true) continue;
    scheduleFlush(source);
    const untilMs = Date.now() + FLUSH_ORDER_MAX_WAIT_MS;
    for (const table of ordered.slice(index + 1)) flushOrderedAfter.set(table, { source, untilMs });
    break;
  }
}

function flushTableAsync(table, options = {}) {
  if (!ensureCached(table)) {
    log.warn(`[DATABASE] database table: '${table}' not found!`);
    return { success: false, errorMsg: "TABLE_NOT_FOUND", flushed: false, handedOff: false };
  }
  if (flushTimers[table]) {
    clearTimeout(flushTimers[table]);
    delete flushTimers[table];
  }
  const queue = options.queue === true && DURABLE_FENCE_QUEUE;
  if (queue && dirty.has(table) && inFlightFlushes.size > 0) queuedTableFlushes.add(table);
  // b25: budgeted: a caller that already accepts a pending answer (blocked or pendingDirty)
  // spends one diff slice instead of finishing the whole cursor in this turn. b24 R1: 66 of
  // the 70 mining diff windows over 30 ms were such handoffs (~240 ms each, 2.8 MB).
  const asyncStartedAt = performance.now();
  const result = flushTable(table, { budgeted: options.budgeted === true });
  // b26: name the caller of a slow handoff too (syncCallers row, site "async <file:line>").
  mainThreadBlockLedger.recordAsyncCall(table, flushTableAsync, performance.now() - asyncStartedAt);
  if (result.success) resolveTableFlushWaiter(table);
  if (queue && result.blocked === true) queuedTableFlushes.add(table);
  // syncFallback: false keeps a caller that already retries a blocked handoff
  // (the X-Eve periodic handoff) off the synchronous reconcile when switched off.
  if (options.queue === true && !queue && options.syncFallback !== false &&
    (result.blocked === true || result.pendingDirty === true)) {
    return flushTableSync(table);
  }
  return result;
}

// Checkpoints can resume after the exact queued batch has also left the worker.
// Sharing the promise avoids retaining a waiter for every polling tick. A failed
// write remains pending; existing error/owner fencing and recovery still apply.
function waitForTableFlush(table) {
  if (!dirty.has(table) && !inFlightFlushes.has(table)) return Promise.resolve();
  let waiter = tableFlushWaiters.get(table);
  if (!waiter) {
    let resolve;
    const completion = new Promise(done => { resolve = done; });
    waiter = { completion, resolve };
    tableFlushWaiters.set(table, waiter);
  }
  queuedTableFlushes.add(table);
  if (!inFlightFlushes.has(table)) scheduleFlush(table);
  return waiter.completion;
}

// LU stock seam (port 261126.2, W5 BT-1'): one promise for every table that is dirty or in flight right now (each through
// waitForTableFlush: it schedules the flush and resolves at the worker's ack). A boot caller awaits it so that the
// synchronous flush that follows finds nothing heavy in flight.
function waitForDirtyTableFlushes() {
  // A held or suspended table never flushes on its own: waiting for it would only run into the caller's budget, and the
  // synchronous flush that follows treats it exactly as before.
  const tables = [...new Set([...dirty, ...inFlightFlushes.keys()])]
    .filter(table => !tableFlushHolds.has(table) && !suspendedTableFlushes.has(table));
  return Promise.all(tables.map(table => waitForTableFlush(table))).then(() => tables);
}

function scheduleQueuedTableFlushes() {
  if (inFlightFlushes.size > 0 || process[TEST_STORE_CLEANUP_IN_PROGRESS_SYMBOL] === true) return;
  for (const table of queuedTableFlushes) {
    if (dirty.has(table)) scheduleFlush(table);
  }
  for (const table of deferredBackgroundFlushes.keys()) {
    if (!dirty.has(table)) deferredBackgroundFlushes.delete(table);
    else if (!queuedTableFlushes.has(table)) scheduleFlush(table);
  }
}

// Without a retry a failed table stayed dirty with no timer, so nothing saved
// it until some later write touched the same table. One timer per table: a
// write in the meantime replaces it with its ordinary debounce, and a hold,
// shutdown or test-store cleanup leaves the table to its own flush. The timer
// does not keep a process alive on its own.
// Port 261115.2: stock's retry goes through Living Universe's flush gate. A
// suspended table or a manual-flush table (not owed a queued fence) is never
// retried, exactly as scheduleFlush leaves it, and the timer runs
// runFlushTimer, so the worker-busy deferral and the diff cursor apply to it.
// Known limits, as in stock: a lost owner fence keeps retrying (one flush
// FAILED line per backoff step), and a batch the worker fails after it was
// handed off is not retried here.
function scheduleFlushRetry(table) {
  if (
    flushTimers[table] ||
    tableFlushHolds.has(table) ||
    suspendedTableFlushes.has(table) ||
    (manualFlushTables.has(table) && !queuedTableFlushes.has(table)) ||
    shutdownInProgress ||
    process[TEST_STORE_CLEANUP_IN_PROGRESS_SYMBOL] === true
  ) {
    return;
  }
  const delayMs = Math.min(
    (flushRetryDelays[table] || FLUSH_DELAY_MS) * 2,
    FLUSH_RETRY_MAX_DELAY_MS,
  );
  flushRetryDelays[table] = delayMs;
  const timer = setTimeout(() => {
    flushRetryTimers.delete(table);
    runFlushTimer(table);
  }, delayMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  flushTimers[table] = timer;
  flushRetryTimers.set(table, timer);
}

// A save of the table succeeded (flushTable, a worker ack or a recovery): the
// backoff starts again from the beginning, and a retry timer still waiting is
// dropped, so rows that are dirty again get the ordinary 2 s debounce instead
// of waiting out a backoff of up to a minute. A debounce that replaced the
// retry is left alone.
function clearFlushRetry(table) {
  delete flushRetryDelays[table];
  const timer = flushRetryTimers.get(table);
  if (timer === undefined) return;
  flushRetryTimers.delete(table);
  if (flushTimers[table] === timer) {
    clearTimeout(timer);
    delete flushTimers[table];
  }
}

function resolveTableFlushWaiter(table) {
  if (dirty.has(table) || inFlightFlushes.has(table)) return;
  const waiter = tableFlushWaiters.get(table);
  if (waiter) { tableFlushWaiters.delete(table); waiter.resolve(); }
  queuedTableFlushes.delete(table);
}

// Native mining checks before changing a finite source, so a busy table cannot
// leave a queued depletion without its still-running cycle's cargo credit.
function isTableFlushInFlight(table) {
  return table === undefined ? inFlightFlushes.size > 0 : inFlightFlushes.has(table);
}

// A domain that detects an uncertain multi-row mutation can quarantine its
// table before the event loop reaches the debounce timer. The last known-good
// durable image is then preserved across an orderly shutdown as well as a
// crash. Only a successful domain audit should resume persistence.
function suspendTableFlush(table, reason = "PERSISTENCE_SUSPENDED") {
  if (flushTimers[table]) {
    clearTimeout(flushTimers[table]);
    delete flushTimers[table];
  }
  suspendedTableFlushes.set(table, String(reason || "PERSISTENCE_SUSPENDED"));
  return { success: true, suspended: true, reason: suspendedTableFlushes.get(table) };
}

function resumeTableFlush(table) {
  suspendedTableFlushes.delete(table);
  if (dirty.has(table)) scheduleFlush(table);
  return { success: true, suspended: false };
}

function reconcileInFlightFlush(table, options = {}) {
  const inFlight = inFlightFlushes.get(table);
  if (!inFlight) {
    return false;
  }
  if (inFlight.direct === true) {
    // Sync caller: wait for the worker to commit this seq (and everything before it).
    const waited = mainThreadBlockLedger.measurePhase("wait-for-worker", table, () =>
      options.syncWait
        ? options.syncWait.wait(table, inFlight.operationId, persistenceWorker.waitDirect)
        : persistenceWorker.waitDirect(inFlight.operationId, options.syncDeadline?.left(), options.caller));
    if (!waited.durable) {
      if (waited.timedOut === true) persistenceWorker.noteFenceGaveUp(inFlight.operationId, options.caller);
      throw directWaitFailure(waited, `persistence operation ${inFlight.operationId} failed`);
    }
    if (inFlightFlushes.get(table) === inFlight) handlePersistenceWorkerAcknowledged(inFlight);
    return true;
  }
  const reconciled = mainThreadBlockLedger.measurePhase("wait-for-worker", table, () => inFlight.submittedToWorker
    ? persistenceWorker.reconcileWrite(SQLITE_DB_PATH, inFlight.operationId)
    : sqliteStore.reconcilePersistenceOperation(
      inFlight.operationId,
      table,
      requirePersistenceOwnerFence(),
    ));
  // The controller normally invokes the acknowledgment callback itself. Keep
  // this fallback explicit for injected controllers used by focused tests.
  if (inFlightFlushes.get(table) === inFlight) {
    handlePersistenceWorkerAcknowledged(reconciled || inFlight);
  }
  const remaining = inFlightFlushes.get(table);
  if (remaining && remaining.operationId === inFlight.operationId) {
    throw new Error(
      `persistence operation ${inFlight.operationId} remained unresolved after reconciliation`,
    );
  }
  return true;
}

// A synchronous flush stops the only thread that runs game logic: it either
// waits on the persistence worker (Atomics.wait) or runs the sqlite statements
// on the main connection. Either way the space tick that happened to be in
// progress simply loses that time, with nothing in its own profile to say so --
// so the whole call is reported to the block ledger, which is what
// space/tickStallWatch.js reads to name a multi-second tick.
// b25: ONE 5 s deadline across both waits of a default sync fence: the wait for the table's
// in-flight batch, then the wait for its own batch. Each gets its own 5 s, so one fence can
// hold the game thread about 10 s (R3 arm 1, 15 Nov: 1.4 s + 5 s = 6.4 s on a disk stall).
// The contract stays "durable within 5 s, else pending/timed out"; nothing is acknowledged
// early. ONLY the allow-listed LU tick-path callers below get the one deadline (review M2):
// each of them treats a timed-out fence as pending and runs the step again on the next pass.
// Every other caller -- all stock EveJS fences, and LU fences that roll back or cancel on a
// failed fence (stock.custody, lu.checkpoint, ...) -- keeps a full 5 s per wait, so a slow
// success never turns into a timeout that rolls back a batch which then still commits.
// Opted-in #430a fences (syncWaitMs) keep their shared budget, the shutdown flush keeps 5 s
// per wait. Rollback: EVEJS_SYNC_FENCE_ONE_DEADLINE=0.
//   economy.checkpoint-438  livingEconomyRuntime.js fenceEconomyState (default-wait branch):
//     the unlabelled economy checkpoints (the faction freight checkpoint left this label in
//     #430 b31: it is bounded now, economy.faction-freight) that share the
//     label and only report or ignore the result (livingEconomyRuntime.js 6856, 6865, 8743),
//     or fail an item that is retried with token-keyed credits (salvage: 10-salvageRecovery.js:40
//     -> livingSalvageFleet.js:171, at worst a salvage STALLED line).
const SYNC_FENCE_DEADLINE_MS = 5000; // persistenceWorker SYNC_WAIT_DEADLINE_MS
// #430: economy.faction-freight is bounded (boundedWait); listed so EVEJS_ECONOMY_BOUNDED_FENCE=0 gives back its old fence.
const SYNC_FENCE_ONE_DEADLINE_CALLERS = new Set(["economy.checkpoint-438", "economy.faction-freight"]);
function startSyncFenceDeadline(options) {
  if (options.syncWait || options.syncDeadline || shutdownInProgress) return options;
  if (!SYNC_FENCE_ONE_DEADLINE_CALLERS.has(options.caller)) return options;
  if (process.env.EVEJS_SYNC_FENCE_ONE_DEADLINE === "0") return options;
  const endsAt = performance.now() + SYNC_FENCE_DEADLINE_MS;
  return { ...options, syncDeadline: { left: () => Math.max(0, endsAt - performance.now()) } };
}

function flushTableSync(table, options = {}) {
  if (options.onlyPaths && !options.onlyKeys) {
    const onlyKeys = ROW_SCOPED_FLUSH && isSqliteTable(table) ? rowKeysForPaths(table, options.onlyPaths) : null;
    options = { ...options, onlyKeys: onlyKeys || undefined };
  }
  if (options.writeScope) {
    const scope = options.writeScope;
    scope.end();
    if (options.onlyKeys) {
      const drift = [...scope.keys].filter(key => !options.onlyKeys.has(key));
      if (drift.length > 0) {
        dbWarn(`[DATABASE] row-scoped fence on ${table} (caller=${options.caller || "untagged"}): its writes touched ${drift.length} row(s) it did not name ` +
          `(${drift.slice(0, 3).map(key => JSON.stringify(key)).join(", ")}) - flushing the whole table instead`);
        options = { ...options, onlyKeys: undefined };
      }
    }
  }
  // LU #430a: explicit opt-in only, with one deadline across reconcile + submit.
  if (Number.isFinite(options.syncWaitMs)) {
    options = { ...options, syncWait: sharedSyncWaitBudget.startWait(options.syncWaitMs, options.caller) };
  } else {
    options = startSyncFenceDeadline(options);
  }
  // b23 D1.0: name the code site that asked for this sync flush in the 10 s
  // telemetry window (runtimeTick.outsideTick.syncCallers). The stack is read in
  // the finally block and only for a call of 1 ms or more; cheaper ones count as "fast".
  const startedAt = performance.now();
  try {
    return mainThreadBlockLedger.measureSave("gameStore.flushTableSync", table, () =>
      flushTableSyncMeasured(table, options), sqliteStore.recordSaveDiagnostic,
    );
  } finally {
    mainThreadBlockLedger.recordSyncCall(table, flushTableSync, performance.now() - startedAt);
  }
}

function flushTableSyncMeasured(table, options = {}) {
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "flush");
  assertPersistenceOwnerHealthy();
  if (tableFlushHolds.has(table)) {
    // FINAL-76 F3: a direct (scoped) fence answers the hold as retryable, like handoffOrSync's
    // held answer (durableHandoff.js): callers turn busy into pending, not a hard failure.
    return { success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false, busy: true };
  }
  if (!ensureCached(table)) {
    log.warn(`[DATABASE] database table: '${table}' not found!`);
    return { success: false, errorMsg: "TABLE_NOT_FOUND" };
  }

  // The flush is the last moment a lost write is still attributable: after it,
  // the mutated value is on disk and looks exactly like one that was written
  // properly. Checking here catches the read-mutate-flush shape, which a
  // read-only check never sees.
  mutationDetector.observe(table, "/", cache[table], getTableMutationRevision(table));

  if (suspendedTableFlushes.has(table) && options.force !== true) {
    return {
      success: false,
      errorMsg: "FLUSH_SUSPENDED",
      reason: suspendedTableFlushes.get(table),
      flushed: false,
    };
  }

  if (flushTimers[table]) {
    clearTimeout(flushTimers[table]);
    delete flushTimers[table];
  }

  try {
    const sqliteTable = isSqliteTable(table);
    if (sqliteTable) {
      // A same-process close/reopen must route durable recovery through the
      // controller before either worker-bound or direct in-flight reconciliation
      // touches the connection.
      ensureSqliteReady();
    }
    const reconciled = sqliteTable ? reconcileInFlightFlush(table, options) : false;
    if (!dirty.has(table)) {
      resolveTableFlushWaiter(table);
      return { success: true, errorMsg: null, flushed: reconciled };
    }
    const prerequisiteResult = runTableFlushPrerequisites(table);
    if (!prerequisiteResult.success) {
      return {
        ...prerequisiteResult,
        flushed: false,
        pendingDirty: true,
      };
    }
    if (sqliteTable) {
      // sync: true reconciles directly on the main connection. Any earlier
      // async operation was resolved above before a newer diff was computed.
      const scopedOut = {};
      flushSqliteTable(table, { sync: true, syncWait: options.syncWait, syncDeadline: options.syncDeadline,
        caller: options.caller, onlyKeys: options.onlyKeys, scopedOut });
      if (scopedOut.scoped && scopedOut.remaining > 0) {
        // A scoped fence: the caller's rows are durable (waited for the ack above); the others stay dirty and scheduled, the epoch does not move.
        if (!flushTimers[table]) scheduleFlush(table);
        return { success: true, errorMsg: null, flushed: true, scoped: true, remainingDirtyKeys: scopedOut.remaining };
      }
    } else {
      safeWriteFileSync(
        dataFilePath(table),
        JSON.stringify(buildFlushSnapshot(table), null, 2),
      );
    }
    dirty.delete(table);
    bumpTableJournalEpoch(table);
    // A synchronous custody fence can finish another caller's queued save.
    // Release its acknowledgment only after the table is clean and out of flight.
    resolveTableFlushWaiter(table);
    delete flushDeadlines[table];
    if (options.log === true) {
      dbLog(`  ${pc.cyan(table)} ${pc.green("flushed")}`);
    }
    return { success: true, errorMsg: null, flushed: true };
  } catch (err) {
    dirty.add(table);
    // LU #430a: the resumable owner keeps its staged after-image. The worker
    // still owns this batch; it is pending, not an error or permission to roll back.
    if (options.syncWait && err && err.code === "PERSISTENCE_SYNC_WAIT_TIMEOUT") {
      queuedTableFlushes.add(table);
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    }
    if (err && err.code === "PERSISTENCE_SYNC_WAIT_TIMEOUT" && process.env.EVEJS_SYNC_FENCE_TIMEOUT_ERR !== "1") {
      // Save-timeout fix: the 5 s wait ran out but the batch stays queued in the worker and commits later (slow, not failed).
      // WRN here; the worker's stuck-save watchdog logs the ERR if that batch is still not durable after 60 s.
      dbWarn(`sync flush pending for ${table}: ${err.message} (worker slow, the batch stays queued and commits later)`);
    } else {
      dbErr(`sync flush FAILED for ${table}: ${err.message}`);
    }
    // #272 b20: SQLITE_BUSY is retryable. A busy journal INSERT leaves the dirty
    // row keys in place and a busy reconcile leaves its journaled batch in
    // flight, so the next flush lands the same rows; `busy` lets a caller retry
    // without rewriting everything it had already staged.
    // Perf C1: a sync fence that gave up after the 5 s deadline is busy-and-timed-out. The batch
    // stays in the worker FIFO and commits later; there is no main-connection fallback.
    if (err && err.code === "PERSISTENCE_SYNC_WAIT_TIMEOUT") {
      return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true };
    }
    return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: isSqliteBusyError(err) };
  }
}

function directWaitFailure(waited, fallback = "persistence worker direct write failed") {
  const failure = new Error(waited.error || fallback);
  failure.code = waited.timedOut === true ? "PERSISTENCE_SYNC_WAIT_TIMEOUT" : "PERSISTENCE_WORKER_WRITE_FAILED";
  // b23 L6: the worker says whether the batch that failed the lane met a locked database.
  if (waited.busy === true) failure.busy = true;
  return failure;
}

function isSqliteBusyError(error) {
  return Boolean(error) && (error.busy === true || error.code === "SQLITE_BUSY" || Number(error.errcode) === 5 ||
    /database is locked/i.test(String(error.message || "")));
}

// Stock 261126.2 API (careerProgress, industryInstallSettlementState, crimewatchRuntimeState
// await it): resolve once the table's latest state is durable. Port: it runs on LU's direct
// lane (flushTableAsync hand-off + the table flush waiter), not on stock's deferred lane, and
// answers "not durable" on a failed or still-busy write instead of throwing.
const DURABLE_FLUSH_WAIT_MS = 20000;
// stock 261130.2 adds includeSqliteCode so its scheduler can tell a busy flush (retry)
// from a real failure; LU's per-table durable fence answers it on the busy paths.
async function flushTableDurable(table, options = {}) {
  const withCode = (result) => (options.includeSqliteCode === true && result && result.busy === true
    ? { ...result, sqliteCode: "SQLITE_BUSY" } : result);
  if (!persistenceWorker.isEnabled() || !isSqliteTable(table)) return flushTableSync(table);
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "flush");
  assertPersistenceOwnerHealthy();
  if (!ensureCached(table)) return { success: false, errorMsg: "TABLE_NOT_FOUND", flushed: false };
  if (tableFlushHolds.has(table)) return { success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false };
  const wasDirty = dirty.has(table);
  const handoff = flushTableAsync(table, { queue: true });
  if (!handoff.success) {
    return withCode({ success: false, errorMsg: handoff.errorMsg || "FLUSH_ERROR", flushed: false,
      ...(handoff.busy === true ? { busy: true } : {}) });
  }
  let timer = null;
  const timedOut = await Promise.race([
    waitForTableFlush(table).then(() => false),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), DURABLE_FLUSH_WAIT_MS);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
  clearTimeout(timer);
  if (timedOut || dirty.has(table) || inFlightFlushes.has(table)) {
    return withCode({ success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut });
  }
  return { success: true, errorMsg: null, flushed: wasDirty || handoff.flushed === true };
}

// stock 261130.2 API: wait until every write made so far is on disk. Stock waits for its
// next group slot; LU has no group slot, so it takes the durable fence of every dirty or
// in-flight table (the same barrier, expressed over LU's per-table lane).
async function flushDurable() {
  const tables = [...new Set([...dirty, ...inFlightFlushes.keys()])];
  // D0: a held table cannot flush, and answering success while leaving it out would claim a
  // durability the call did not achieve. Wait for the hold to end, then flush, like stock's
  // group save.
  const results = await Promise.all(tables.map(async (table) => {
    let result = await flushTableDurable(table);
    while (result && result.errorMsg === "TABLE_FLUSH_HELD") {
      await waitForTableFlushHold(table);
      result = await flushTableDurable(table);
    }
    return result;
  }));
  const failed = results.find((result) => !result || result.success !== true);
  return failed
    ? { success: false, errorMsg: failed.errorMsg || "FLUSH_ERROR", flushed: false }
    : { success: true, errorMsg: null, flushed: tables.length > 0 };
}

function flushTablesSync(tables = []) {
  if (PROCESS_ROLE === persistenceRoles.ROLE.READER) {
    persistenceRoles.assertRoleMayMutateTable(
      PROCESS_ROLE,
      "__all_tables__",
      "flush",
    );
  }
  const uniqueTables = [...new Set(
    (Array.isArray(tables) ? tables : [tables]).filter((table) => Boolean(table)),
  )];
  const results = [];
  let success = true;

  for (const table of uniqueTables) {
    renewPersistenceOwnerLeaseAtBoundary();
    const result = flushTableSync(table);
    renewPersistenceOwnerLeaseAtBoundary();
    results.push({ table, ...result });
    if (!result.success) {
      success = false;
    }
  }

  return {
    success,
    results,
  };
}

/**
 * Synchronously flush ALL dirty tables.  Called on shutdown so
 * nothing is lost when the process exits.
 */
function flushAllSync(options = {}) {
  if (PROCESS_ROLE === persistenceRoles.ROLE.READER) {
    persistenceRoles.assertRoleMayMutateTable(
      PROCESS_ROLE,
      "__all_tables__",
      "flush",
    );
  }
  const flushStartedAtMs = Date.now();
  const dirtyTables = orderForShutdownFlush([...new Set([...dirty, ...inFlightFlushes.keys()])]);
  const results = [];
  if (dirtyTables.length === 0) {
    return { success: true, results };
  }

  dbLog(`shutdown flush — writing ${dirtyTables.length} dirty table(s)...`);

  let success = true;
  // Establish the right to write once, up front, from the owner row itself.
  // Everything below then runs without the steady-state lease gate, which is
  // tuned for a healthy server and fails closed on exactly the I/O stall that
  // tends to be the reason a shutdown flush is happening at all.
  shutdownFlushFence = null;
  try {
    for (const table of dirtyTables) {
      let result;
      try {
        ensureShutdownFlushLease();
        result = flushTableSync(table, { log: true });
      } catch (error) {
        dirty.add(table);
        result = {
          success: false,
          errorMsg: error.code || "FLUSH_ERROR",
          flushed: false,
          message: error.message,
          // R17 S1: a busy refusal the owner gate throws is retried like a busy flush.
          busy: isSqliteBusyError(error),
        };
      }
      results.push({ table, ...result });
      if (!result.success) {
        success = false;
        dbErr(
          `shutdown flush FAILED for ${table}: ` +
            `${result.message || result.errorMsg || "FLUSH_ERROR"}`,
        );
        // b23 L6: the caller records the failure at once, before the remaining
        // tables and before any retry. Against a locked database each attempt in
        // this loop blocks about 10 s, so a stop with a few unsaved tables can
        // still be in this first pass when the launcher kills it; the trace for
        // the next boot cannot wait for the pass to end. Only after a failure; a
        // healthy stop never calls it.
        if (typeof options.onFirstPassFailure === "function") {
          options.onFirstPassFailure(results, dirtyTables.slice(results.length));
        }
      }
    }
    // b23 L6: a table whose save failed got exactly one attempt and was then left
    // behind. Only when something failed (a healthy stop never enters here), and
    // only for the caller that asked (shutdown(), not the process "exit" hook, which
    // runs after the worker is closed): retry inside the same relaxed lease gate
    // until it commits or the budget is spent. Only storage failures are retried
    // (shutdownCommit.isRetryableFailure).
    if (!success && options.retryBudgetMs > 0) {
      const retried = shutdownCommit.retryFailedTables({
        results,
        budgetMs: options.retryBudgetMs,
        attempt: (table) => {
          try {
            ensureShutdownFlushLease();
            return flushTableSync(table, { log: true });
          } catch (error) {
            dirty.add(table);
            return { success: false, errorMsg: error.code || "FLUSH_ERROR", flushed: false, message: error.message,
              busy: isSqliteBusyError(error) };
          }
        },
        onProgress: ({ round, tables, reasons, remainingMs, budgetMs }) => dbWarn(
          // B-b (R26): the startup preflight names itself and prints one line per round, so a long first boot never looks frozen.
          options.retryLabel
            ? `${options.retryLabel} retry ${round}: waiting on ${tables.join(", ")}, ` +
              `${Math.round((Date.now() - flushStartedAtMs) / 1000)} s elapsed (${Math.ceil(remainingMs / 1000)} s of ${Math.ceil(budgetMs / 1000)} s budget left)`
            : `shutdown flush retry ${round} — ${reasons.length} table(s) still NOT committed: ` +
              `${reasons.join(", ")}; ${Math.ceil(remainingMs / 1000)}s of ${Math.ceil(budgetMs / 1000)}s left`,
        ),
      });
      success = retried.remaining.length === 0;
      if (retried.rounds > 0) {
        dbLog(`shutdown flush retried ${retried.rounds} time(s) over ${retried.waitedMs} ms`);
      }
    }
  } finally {
    // The relaxed gate covers this loop and nothing else.
    shutdownFlushFence = null;
  }

  // b23 L6: after any failure, say per table what was and was not committed.
  if (results.some((result) => !result.success || result.attempts > 1)) {
    const line = `shutdown flush result — ${shutdownCommit.describeTables(results).text}`;
    if (success) dbLog(line); else dbErr(line);
  }
  if (success) {
    dbLog(pc.green("shutdown flush complete"));
  } else {
    dbErr("shutdown flush incomplete — unresolved durable state remains");
  }
  return { success, results };
}

// ── Graceful shutdown ───────────────────────────────────────────────

let shutdownInProgress = false;
let signalShutdownPromise = null;
let shutdownFlushResult = null;
let gameStoreShutdownPromise = null;
const shutdownHooks = new Map();
const SHUTDOWN_HOOK_TIMEOUT_MS = 10_000;

// True once a shutdown has started. Writes are refused from then on, so
// deferred work that would write can stop instead of throwing.
function isShutdownInProgress() {
  return shutdownInProgress;
}

function registerShutdownHook(name, handler) {
  const normalizedName = String(name || "").trim();
  if (!normalizedName || typeof handler !== "function") {
    throw new TypeError("shutdown hooks require a name and function");
  }
  if (shutdownHooks.has(normalizedName)) {
    throw new Error(`shutdown hook already registered: ${normalizedName}`);
  }
  shutdownHooks.set(normalizedName, handler);
  return () => shutdownHooks.delete(normalizedName);
}

async function runShutdownHooks(signal) {
  const results = [];
  let success = true;
  for (const [name, handler] of shutdownHooks.entries()) {
    let timeoutHandle = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => handler(signal)),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(`timed out after ${SHUTDOWN_HOOK_TIMEOUT_MS}ms`));
          }, SHUTDOWN_HOOK_TIMEOUT_MS);
        }),
      ]);
      results.push({ name, success: true, error: null });
    } catch (error) {
      dbWarn(`shutdown hook ${name} failed: ${error.message}`);
      success = false;
      results.push({ name, success: false, error: error.message });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }
  return { success, results };
}

// A failed pass is still retried (with flush prerequisites in play a flush can be
// rejected rather than failed, and the exit hook deserves one last synchronous
// chance after a signal-path rejection), but the retry must never re-open the
// store: a timer that fires between the passes wrote after the shutdown flush
// (the X-Eve scheduler was the live case) and the exit hook then tried to save
// that row through the closed worker. Once shutdown starts it stays started;
// only a pass that actually committed everything is latched, so later calls
// return its result instead of flushing twice.
let shutdownFlushPassActive = false;
function flushDirtyTablesForShutdown(reason, options = {}) {
  if (shutdownFlushResult && shutdownFlushResult.success === true) {
    return shutdownFlushResult;
  }
  // A pass already running owns the flush; a passive store has none to run.
  if (shutdownFlushPassActive || !OWNS_PERSISTENCE) {
    return shutdownFlushResult || { success: false, results: [] };
  }
  shutdownInProgress = true;
  shutdownFlushPassActive = true;
  try {
    dbLog(`received ${reason}, flushing cache to disk...`);
    shutdownFlushResult = flushAllSync(options);
    // b23 L6: a later pass (the "exit" hook after a failed stop) that does land
    // everything withdraws the marker the failed pass wrote.
    if (uncleanShutdownMarkerWritten && shutdownFlushResult.success &&
      dirty.size === 0 && inFlightFlushes.size === 0) {
      withdrawUncleanShutdownMarker("shutdown flush committed every table in the end; the unclean-stop marker was withdrawn");
    }
    return shutdownFlushResult;
  } finally {
    shutdownFlushPassActive = false;
  }
}

// b23 L6: the stop's final verdict, read from the store's own tracking after the
// worker is closed rather than from the flush result alone: any table still
// dirty or in flight now was not committed, whatever was reported earlier.
let uncleanShutdownMarkerWritten = false;
function finalUncommittedTables(flush) {
  const tables = [];
  const seen = new Set();
  for (const result of flush && Array.isArray(flush.results) ? flush.results : []) {
    if (result.success) continue;
    seen.add(result.table);
    tables.push({ table: result.table, reason: shutdownCommit.failureReason(result) });
  }
  for (const table of new Set([...dirty, ...inFlightFlushes.keys()])) {
    if (seen.has(table)) continue;
    tables.push({
      table,
      reason: inFlightFlushes.has(table) ? "SAVE_NOT_ACKNOWLEDGED" : "DIRTY_AFTER_SHUTDOWN_FLUSH",
    });
  }
  return tables;
}

function writeUncleanShutdownMarker(reason, phase, tables, notAttempted = []) {
  try {
    shutdownCommit.writeMarker(path.dirname(SQLITE_DB_PATH), PROCESS_ROLE, {
      reason, phase, tables, ...(notAttempted.length > 0 ? { notAttempted } : {}),
    });
    uncleanShutdownMarkerWritten = true;
  } catch (error) {
    dbErr(`could not write the unclean-stop marker: ${error.message}`);
  }
}

// b23 L6: written at each failed save of the first shutdown pass, BEFORE the next
// table is attempted and before the retry waits. The launcher kills a stop that
// runs past its grace; without this the kill would land mid-pass or mid-retry and
// the next boot would say nothing. `notAttempted` are the unsaved tables the pass
// had not reached when this was written.
function recordProvisionalUncleanShutdown(reason, results, notAttempted = []) {
  const failed = results
    .filter((result) => !result.success)
    .map((result) => ({ table: result.table, reason: shutdownCommit.failureReason(result) }));
  if (failed.length > 0) writeUncleanShutdownMarker(reason, "retrying", failed, notAttempted);
}

function withdrawUncleanShutdownMarker(message) {
  if (!uncleanShutdownMarkerWritten) return;
  shutdownCommit.clearMarker(path.dirname(SQLITE_DB_PATH), PROCESS_ROLE);
  uncleanShutdownMarkerWritten = false;
  dbLog(message);
}

function recordUncleanShutdown(reason, uncommitted) {
  dbErr(
    `shutdown NOT clean — ${uncommitted.length} table(s) NOT committed: ` +
      `${uncommitted.map((entry) => `${entry.table} (${entry.reason})`).join(", ")}. ` +
      "Their changes since their last successful save are not confirmed committed and may be lost; " +
      "the next boot reports this.",
  );
  writeUncleanShutdownMarker(reason, "final", uncommitted);
}

function persistenceWorkerShutdownSucceeded(result) {
  return Boolean(
    result &&
    !result.error &&
    (!Array.isArray(result.errors) || result.errors.length === 0) &&
    (!Array.isArray(result.writeErrors) || result.writeErrors.length === 0) &&
    (result.active !== true || result.terminated === true),
  );
}

function shutdown(reason = "shutdown") {
  if (gameStoreShutdownPromise) return gameStoreShutdownPromise;
  if (!OWNS_PERSISTENCE) {
    shutdownInProgress = true;
    const flush = { success: true, results: [], passive: true };
    gameStoreShutdownPromise = Promise.resolve({
      success: true,
      code: null,
      errorMsg: null,
      flush,
      results: flush.results,
      worker: null,
      released: false,
      passive: true,
      reason,
    });
    return gameStoreShutdownPromise;
  }
  gameStoreShutdownPromise = (async () => {
    stopPersistenceOwnerRenewal();
    const drainStartedAt = Date.now();
    const ackedBefore = persistenceWorker.getDirectStats().acknowledged;
    const flush = flushDirtyTablesForShutdown(reason, {
      retryBudgetMs: shutdownCommit.retryBudgetFromEnv(),
      onFirstPassFailure: (results, notAttempted) =>
        recordProvisionalUncleanShutdown(reason, results, notAttempted),
    });
    let worker = null;
    let released = false;
    let error = null;

    try {
      // b23 L6: a save that failed and was then retried successfully above was
      // settled by this thread's synchronous wait, so the worker's own failure
      // report for it is still queued as a message. Left there, the worker drain
      // below counts it as an unresolved failed write and fails a stop whose
      // tables all committed. Only after a failed attempt; a healthy stop skips it.
      if (flush.success && flush.results.some((result) => result.attempts > 1)) {
        for (let turn = 0; turn < 100 && persistenceWorker.isActive() &&
          persistenceWorker.drain(0).writeErrorCount > 0; turn += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      worker = await persistenceWorker.shutdown();
      // b22 A2 (spec #388 step 4): the FIFO is drained (20 s deadline inside the
      // worker shutdown) before close. One line the bundle-end check greps for.
      dbLog(`persistence drained ${persistenceWorker.getDirectStats().acknowledged - ackedBefore} ops in ` +
        `${Date.now() - drainStartedAt} ms (backlog ${persistenceWorker.getDirectStats().backlogOps})`);
      if (!persistenceWorkerShutdownSucceeded(worker)) {
        throw persistenceOwnerError(
          worker && worker.error || "persistence worker shutdown failed",
          "PERSISTENCE_WORKER_SHUTDOWN_FAILED",
        );
      }
      if (flush.success && persistenceWorker.getOwnerFence()) {
        released = persistenceWorker.releaseOwner(SQLITE_DB_PATH);
        if (!released) {
          throw persistenceOwnerError(
            "persistence owner release returned false",
            "PERSISTENCE_OWNER_RELEASE_FAILED",
          );
        }
        persistenceOwnerFence = null;
        stopPersistenceOwnerRenewal();
      }
    } catch (shutdownError) {
      error = persistenceOwnerError(
        shutdownError,
        "GAMESTORE_SHUTDOWN_FAILED",
      );
      dbErr(`shutdown finalization failed: ${error.message}`);
    }

    const uncommitted = finalUncommittedTables(flush);
    if (uncommitted.length > 0) {
      recordUncleanShutdown(reason, uncommitted);
    } else {
      // The retry (or the drain) committed what the first pass could not.
      withdrawUncleanShutdownMarker("every table committed after the retry; the unclean-stop marker was withdrawn");
    }
    const success = Boolean(flush.success && !error && uncommitted.length === 0);
    return {
      success,
      code: success ? null : error && error.code || "GAMESTORE_SHUTDOWN_FAILED",
      errorMsg: success ? null : error && error.message ||
        "GameStore shutdown left unresolved durable state",
      flush,
      results: flush.results,
      uncommitted,
      worker,
      released,
    };
  })();
  return gameStoreShutdownPromise;
}

// Runs the registered shutdown hooks, then shuts the store down, for a process
// stopping on a signal or a lost lease. It never touches the process: the
// entry point that owns the process turns the result into an exit code
// (ownerProcessShutdown.js). Repeated calls share the first run.
function shutdownForSignal(signal) {
  if (signalShutdownPromise) {
    return signalShutdownPromise;
  }
  signalShutdownPromise = (async () => {
    dbLog(`received ${signal}, stopping registered runtimes...`);
    const hooks = await runShutdownHooks(signal);
    const store = await shutdown(signal);
    return { success: Boolean(hooks.success && store.success), hooks, store };
  })().catch((error) => {
    dbWarn(`graceful shutdown failed: ${error.message}`);
    flushDirtyTablesForShutdown(`${signal}-fallback`);
    return { success: false, error };
  });
  return signalShutdownPromise;
}

// What an exiting process still owes the store: writes not yet on disk, and
// whether it still holds the persistence owner lease.
function getShutdownNeeds() {
  return {
    unflushedWrites: dirty.size > 0 || inFlightFlushes.size > 0,
    holdsOwnerLease: Boolean(persistenceWorker.getOwnerFence()),
  };
}

// ── Public API (unchanged signature) ────────────────────────────────

function ensureCached(table) {
  if (!(table in cache)) {
    if (isSqliteTable(table)) {
      loadTableForAccess(table);
      return true;
    }
    const tableDir = path.join(DATA_DIR, table);
    if (!fs.existsSync(tableDir)) {
      return false;
    }
    loadTableForAccess(table);
  }
  return true;
}

function tableExists(table) {
  if (table in cache || isSqliteTable(table)) {
    return true;
  }
  return roleMayPublishTable(table)
    ? fs.existsSync(path.join(DATA_DIR, table))
    : fs.existsSync(dataFilePath(table));
}

// Bootstrap a runtime-owned table that may not have been created by the
// database builder yet (e.g. a newly added pending-payout ledger). loadTable
// creates the directory and an empty {} data file on demand, so subsequent
// read/write calls resolve normally instead of failing with TABLE_NOT_FOUND.
function ensureTable(table) {
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "ensure");
  assertPersistenceOwnerHealthy();
  if (shutdownInProgress) {
    throw new Error("gameStore shutdown is in progress");
  }
  if (!(table in cache)) {
    loadTableForAccess(table);
  }
  return true;
}

function getTableMutationRevision(table) {
  const normalizedTable = String(table || "").trim();
  return normalizedTable
    ? Math.max(0, Number(tableMutationRevisions[normalizedTable]) || 0)
    : 0;
}

function bumpTableMutationRevision(table) {
  const normalizedTable = String(table || "").trim();
  if (!normalizedTable) {
    return 0;
  }
  const nextRevision = getTableMutationRevision(normalizedTable) + 1;
  tableMutationRevisions[normalizedTable] = nextRevision;
  totalMutationRevision += 1;
  return nextRevision;
}

// Stock 261115.2 names (incursion stores, crimewatch runtime state).
function getTotalMutationRevision() {
  return totalMutationRevision;
}

function read(table, pth) {
  if (!ensureCached(table)) {
    log.warn(`[DATABASE] database table: '${table}' not found!`);
    return { success: false, errorMsg: "TABLE_NOT_FOUND", data: null };
  }

  try {
    const segments = getSegments(pth);
    const db = cache[table];

    if (segments.length === 0) {
      mutationDetector.observe(table, "/", db, getTableMutationRevision(table));
      return { success: true, errorMsg: null, data: db };
    }

    let current = db;
    for (const segment of segments) {
      if (
        current === null ||
        typeof current !== "object" ||
        !(segment in current)
      ) {
        return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
      }
      current = current[segment];
    }

    mutationDetector.observe(table, pth, current, getTableMutationRevision(table));
    return { success: true, errorMsg: null, data: current };
  } catch (error) {
    // The detector's verdict is not a read failure and must not be turned into
    // one: this catch exists to keep a malformed path from taking the process
    // down, and swallowing a LostWriteError here would make the instrument
    // silent in the one place it fires.
    if (error instanceof mutationDetector.LostWriteError) {
      throw error;
    }
    log.error(`[DATABASE READ ERROR] ${error.message}`);
    return { success: false, errorMsg: "READ_ERROR", data: null };
  }
}

// Read the current durable SQLite value without consulting or populating this
// process's in-memory cache. Cross-process authorities use this only for
// one-time compatibility seeding: a cached read would never observe an entity
// created later by the owning process, while importing that owner's service
// module here would also grant this process accidental write authority.
function readPersisted(table, pth) {
  if (!isSqliteTable(table)) {
    return { success: false, errorMsg: "SQLITE_TABLE_REQUIRED", data: null };
  }
  try {
    ensureSqliteReady();
    const segments = getSegments(pth);
    const selected = segments.length
      ? sqliteStore.loadExistingTablePath(table, segments)
      : { exists: true, value: sqliteStore.loadExistingTableObject(table) };
    if (!selected.exists) return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    return {
      success: true,
      errorMsg: null,
      // Durable selection parses fresh JSON rows on every call, so the
      // selected value is already isolated from the cache and other readers.
      // Serializing it again would impose a per-string limit on whole tables.
      data: selected.value,
    };
  } catch (error) {
    log.error(`[DATABASE DURABLE READ ERROR] ${error.message}`);
    return {
      success: false,
      errorMsg: error && error.code === "SQLITE_TABLE_NOT_FOUND"
        ? error.code
        : "READ_ERROR",
      data: null,
    };
  }
}

// The durable value at a path, read from this process's own memory instead of
// SQLite. The owner of a table is its only writer, and its flush baseline holds
// the exact JSON of every row SQLite has acknowledged. An explicit flush's
// durable journal row can be overlaid; a deferred batch awaiting confirmation
// cannot. Reading the same rows back through a typed table's SQLite view rebuilds
// every row of the table (about 240 ms for the dev store's dungeon instances).
// A process that does not own the table, or has not loaded it, reads SQLite.
const LU_DURABLE_READ_FROM_MEMORY = false;
function durableRowsFromMemory(table) {
  // Port 261126.2 (LU): the memory shortcut is OFF. Stock reads the exact stored JSON out of the flush baseline,
  // but LU keeps a row FINGERPRINT there (rowFingerprint.js), so JSON.parse threw READ_ERROR (seen in the P2a
  // targeted run). readDurable falls back to readPersisted, i.e. SQLite: the acknowledged value, which is also
  // what a direct-lane batch must show before its ack. Costs the ~240 ms typed-view read stock avoided.
  if (!LU_DURABLE_READ_FROM_MEMORY) return null;
  if (!OWNS_PERSISTENCE || !persistenceRoles.roleMayMutateTable(PROCESS_ROLE, table)) return null;
  // Port 261126.2 (LU): a rowSubsplit table stores remainder rows with split markers, so its
  // rows are not the logical rows: read it through SQLite (loadExistingTablePath assembles it).
  if (rowSubsplit.tableHasSplit(table)) return null;
  const baseline = flushBaselines[table];
  if (!baseline || !Object.prototype.hasOwnProperty.call(cache, table)) return null;
  const inFlight = inFlightFlushes.get(table);
  // A direct-lane batch (LU) is durable only once the worker acknowledges it, like a deferred
  // one: the acknowledged baseline alone answers until then. A journaled batch is overlaid.
  if (!inFlight || inFlight.batch || inFlight.direct === true) return baseline;
  const rows = new Map(baseline);
  for (const [rowKey, serialized] of inFlight.upserts || []) rows.set(rowKey, serialized);
  for (const rowKey of inFlight.deletes || []) rows.delete(rowKey);
  return rows;
}

function selectDurableRowsPath(table, rows, segments) {
  const parseRows = (accept) => {
    const parsed = {};
    const keys = [...rows.keys()].filter(accept);
    // SQLite returns typed (view) rows by key and plain table rows by insertion.
    if (sqliteStore.isSharedSchemaTable(table)) keys.sort();
    for (const key of keys) parsed[key] = JSON.parse(rows.get(key));
    return parsed;
  };
  if (segments.length === 0) {
    return { exists: true, value: sqliteStore.assembleFromRows(table, parseRows(() => true)) };
  }
  const [first, second] = segments;
  const groups = sqliteStore.rowGroupsFor(table) || [];
  if (groups.includes(first)) {
    const prefix = `${first}${sqliteStore.ROW_KEY_SEP}`;
    if (segments.length === 1) {
      return sqliteStore.selectPath(
        sqliteStore.assembleFromRows(table, parseRows((key) => key === first || key.startsWith(prefix))),
        segments,
      );
    }
    // An entity row overrides the legacy group blob, as in loadExistingTablePath.
    const entityKey = `${prefix}${second}`;
    if (rows.has(entityKey)) return sqliteStore.selectPath(JSON.parse(rows.get(entityKey)), segments.slice(2));
    const legacy = rows.has(first) ? JSON.parse(rows.get(first)) : null;
    const group = legacy && typeof legacy === "object" && !Array.isArray(legacy) ? legacy : {};
    return sqliteStore.selectPath(group, segments.slice(1));
  }
  return rows.has(first)
    ? sqliteStore.selectPath(JSON.parse(rows.get(first)), segments.slice(1))
    : { exists: false, value: null };
}

// readPersisted's answer, served from memory where this process owns the table.
function readDurable(table, pth) {
  if (!isSqliteTable(table)) {
    return { success: false, errorMsg: "SQLITE_TABLE_REQUIRED", data: null };
  }
  const rows = durableRowsFromMemory(table);
  if (!rows) return readPersisted(table, pth);
  try {
    const selected = selectDurableRowsPath(table, rows, getSegments(pth));
    if (!selected.exists) return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    // Parsed fresh from the stored JSON, so isolated from the cache like readPersisted.
    return { success: true, errorMsg: null, data: selected.value };
  } catch (error) {
    log.error(`[DATABASE DURABLE READ ERROR] ${error.message}`);
    return { success: false, errorMsg: "READ_ERROR", data: null };
  }
}

function readPersistedAbyssalInstances(characterID = 0) {
  try {
    ensureSqliteReady();
    return { success: true, errorMsg: null, data: sqliteStore.loadExistingAbyssalInstances(characterID) };
  } catch (error) {
    log.error(`[DATABASE DURABLE ABYSSAL READ ERROR] ${error.message}`);
    return { success: false, errorMsg: error?.code === "SQLITE_TABLE_NOT_FOUND" ? error.code : "READ_ERROR", data: null };
  }
}

function readPersistedIncursionPending(table, instanceID) {
  try {
    ensureSqliteReady();
    return { success: true, errorMsg: null, data: sqliteStore.loadExistingIncursionPending(table, instanceID) };
  } catch (error) {
    if (error?.code === "SQLITE_TABLE_NOT_FOUND") return { success: true, errorMsg: null, data: [] };
    log.error(`[DATABASE DURABLE INCURSION READ ERROR] ${error.message}`);
    return { success: false, errorMsg: "READ_ERROR", data: null };
  }
}

function readPersistedCareerRows(table, characterID) {
  try {
    ensureSqliteReady();
    return { success: true, errorMsg: null, data: sqliteStore.loadExistingCareerRows(table, characterID) };
  } catch (error) {
    log.error(`[DATABASE DURABLE CAREER READ ERROR] ${error.message}`);
    return { success: false, errorMsg: error?.code === "SQLITE_TABLE_NOT_FOUND" ? error.code : "READ_ERROR", data: null };
  }
}

function write(table, pth, data, options = {}) {
  const passiveTransientWrite =
    PROCESS_ROLE === persistenceRoles.ROLE.READER &&
    options.transient === true &&
    options.force !== true;
  if (!passiveTransientWrite) {
    persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "write");
    assertPersistenceOwnerHealthy();
  }
  if (shutdownInProgress) {
    throw new Error("gameStore shutdown is in progress");
  }
  if (!ensureCached(table)) {
    log.warn(`[DATABASE] database table: '${table}' not found!`);
    return { success: false, errorMsg: "TABLE_NOT_FOUND" };
  }

  try {
    const segments = getSegments(pth);

    if (segments.length === 0) {
      // Full table overwrite
      const sameReference = cache[table] === data;
      const changedSegments = getKnownRootWriteSegments(options.knownChangedPaths);
      const unchanged = !sameReference && !changedSegments && options.force !== true &&
        isSameValue(cache[table], data);
      if (options.transient === true) {
        setTransientPath(table, "/", true);
      }
      if (unchanged) {
        return { success: true, errorMsg: null };
      }
      if (!sameReference) {
        cache[table] = data;
      }
      bumpTableMutationRevision(table);
      if (!(options.transient === true && options.force !== true)) {
        markRootWriteDirty(table, changedSegments);
        scheduleFlush(table);
      }
      return { success: true, errorMsg: null };
    }

    let current = cache[table];
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      if (
        !(segment in current) ||
        current[segment] === null ||
        typeof current[segment] !== "object"
      ) {
        current[segment] = {};
      }
      current = current[segment];
    }

    if (options.transient === true) {
      setTransientPath(table, pth, true);
    }
    const finalKey = segments[segments.length - 1];
    // `read` hands out the live cache object, so a caller that mutated it in
    // place and writes it back arrives here with the very reference already in
    // the cache. isSameValue would call that unchanged and the mutation would
    // never be marked dirty or flushed -- the disk kept the old row while the
    // process kept the new one. The root-path branch above has always treated
    // the same reference as changed; this does the same.
    const sameReference =
      Object.prototype.hasOwnProperty.call(current, finalKey) && current[finalKey] === data;
    if (
      options.force !== true &&
      !sameReference &&
      Object.prototype.hasOwnProperty.call(current, finalKey) &&
      isSameValue(current[finalKey], data)
    ) {
      return { success: true, errorMsg: null };
    }
    current[finalKey] = data;
    // The revision bump stays outside 0.12.6's transient guard: a transient write is still a
    // mutation as far as Living Universe's revision watchers are concerned, it just must not
    // mark the table dirty or schedule a flush.
    bumpTableMutationRevision(table);
    if (!(options.transient === true && options.force !== true)) {
      markRowDirty(table, segments);
      scheduleFlush(table);
    }

    return { success: true, errorMsg: null };
  } catch (error) {
    log.error(`[DATABASE WRITE ERROR] ${error.message}`);
    return { success: false, errorMsg: "WRITE_ERROR" };
  }
}

function remove(table, pth) {
  persistenceRoles.assertRoleMayMutateTable(PROCESS_ROLE, table, "remove from");
  assertPersistenceOwnerHealthy();
  if (shutdownInProgress) {
    throw new Error("gameStore shutdown is in progress");
  }
  if (!ensureCached(table)) {
    log.warn(`[DATABASE] database table: '${table}' not found!`);
    return { success: false, errorMsg: "TABLE_NOT_FOUND" };
  }

  try {
    const segments = getSegments(pth);

    if (segments.length === 0) {
      return { success: false, errorMsg: "INVALID_PATH" };
    }

    let current = cache[table];
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      if (
        current === null ||
        typeof current !== "object" ||
        !(segment in current)
      ) {
        return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      }
      current = current[segment];
    }

    const finalKey = segments[segments.length - 1];
    if (
      current === null ||
      typeof current !== "object" ||
      !(finalKey in current)
    ) {
      return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    }

    delete current[finalKey];
    // 0.12.6 renamed this to the batched clearTransientPathsForPrefixes; Living Universe added
    // the mutation-revision bump. Independent changes to the same two lines.
    bumpTableMutationRevision(table);
    clearTransientPathsForPrefixes(table, [pth]);
    markRowDirty(table, segments);
    scheduleFlush(table);

    return { success: true, errorMsg: null };
  } catch (error) {
    log.error(`[DATABASE DELETE ERROR] ${error.message}`);
    return { success: false, errorMsg: "DELETE_ERROR" };
  }
}

module.exports = {
  read,
  getTableWriteGeneration: getTableMutationRevision,
  getTotalWriteGeneration: getTotalMutationRevision,
  readPersisted,
  readDurable,
  readPersistedAbyssalInstances,
  readPersistedIncursionPending,
  readPersistedKillmailsForCharacter: characterID => readPersistedCareerRows("killmails", characterID),
  readPersistedIndustryJobsForCharacter: characterID => readPersistedCareerRows("industryJobs", characterID),
  readPersistedPendingCareerCombatOutcomes: characterID => readPersistedCareerRows("items", characterID),
  holdTableFlush,
  write,
  remove,
  getTableMutationRevision,
  setMutationDetectorEnabled: mutationDetector.setEnabled,
  isMutationDetectorEnabled: mutationDetector.isEnabled,
  LostWriteError: mutationDetector.LostWriteError,
  tableExists,
  ensureTable,
  mayMutateTable,
  setTransientPath,
  setTransientPaths,
  isTransientPath,
  preloadAll,
  flushTableAsync,
  flushTablesAsync,
  registerTableFlushOrder,
  isTableFlushInFlight,
  waitForTableFlush,
  waitForDirtyTableFlushes,
  getTableJournalEpoch,
  getTableJournalMark,
  getDirtyRowCount,
  beginWriteScope,
  isDurableFenceQueueEnabled: () => DURABLE_FENCE_QUEUE,
  flushTableDurable,
  flushDurable,
  flushTableSync,
  flushTablesSync,
  flushAllSync,
  acquirePersistenceOwnerLease,
  renewPersistenceOwnerLease: renewPersistenceOwnerLeaseNow,
  shutdown,
  flushDirtyTablesForShutdown,
  shutdownForSignal,
  getShutdownNeeds,
  isShutdownInProgress,
  isPersistenceOwnerFailure,
  onPersistenceOwnerLost,
  registerShutdownHook,
  registerTableFlushPrerequisite,
  unregisterTableFlushPrerequisite,
  setTableAutoFlush,
  suspendTableFlush,
  resumeTableFlush,
  // Internal hooks for migration tooling and tests.
  _dataDir: DATA_DIR,
  // Which store this process opened, and whether it is the played world. The
  // answer is what decides the log level of the line announced at open, so a
  // test asserts the answer rather than scraping the line.
  _storeProvenance: describeStoreProvenance,
  _sqliteDbPath: SQLITE_DB_PATH,
  _sqliteTables: SQLITE_TABLES,
  _closeSqliteForTests: sqliteStore.close,
  // Runs the normal debounced (worker-bound) flush immediately. Lets a test put
  // a properly tracked operation in flight without waiting out FLUSH_DELAY_MS or
  // fabricating a raw persistenceWorker.submitWrite the store never registered.
  _flushTableAsyncForTests: flushTable,
  _shutdownPersistenceWorkerForTests: persistenceWorker.shutdown,
  _runShutdownHooksForTests: runShutdownHooks,
  _flushStatsForTests: flushStats,
  _runFlushTimerForTests: table => runFlushTimer(table),
  _diffCursorStateForTests: table => diffCursorStateForTests(table),
  // F3 W2 (go1q 77b): the exact main-thread 'jumpable' decision, so its allowlist/size/scope/pending rules are unit-testable.
  _smallJumpableForTests: smallJumpable,
  // Port 261115.2: the flush retry's state, and a way to put a table behind a retry.
  _flushRetryStateForTests: table => ({
    delayMs: flushRetryDelays[table] || 0,
    armed: flushRetryTimers.has(table) && flushTimers[table] === flushRetryTimers.get(table),
    timer: Boolean(flushTimers[table]),
  }),
  _armFlushRetryForTests: table => {
    if (flushTimers[table]) {
      clearTimeout(flushTimers[table]);
      delete flushTimers[table];
    }
    scheduleFlushRetry(table);
  },
  // b22 A2: since-boot persistence counters for the boot/stop summary line.
  getPersistenceCounters: () => {
    const now = Date.now(), dirtyKeys = {}, oldestDirtyAgeMs = {};
    for (const [table, set] of Object.entries(dirtyRowKeys)) if (set.size > 0) dirtyKeys[table] = set.size;
    for (const table of fullDirty) dirtyKeys[table] = Math.max(dirtyKeys[table] || 0, 1);
    for (const table of Object.keys(dirtyKeys)) if (dirtySince.has(table)) oldestDirtyAgeMs[table] = Math.max(0, now - dirtySince.get(table));
    return {
      dirtyKeys, oldestDirtyAgeMs,
      fullDiffs: { ...flushStats.fullByTable },
    partialDiffs: flushStats.partial,
    backpressureSkips: directBackpressureSkips,
    direct: persistenceWorker.getDirectStats(),
    // LU 102: how long the oldest batch has been waiting for the save worker (0 = queue empty).
    oldestBatchAgeMs: persistenceWorker.saveQueueNow().oldestAgeMs,
    };
  },
  _dirtyRowTrackingEnabled: DIRTY_ROWS_TRACKING,
  _isTableDirtyForTests: (table) => dirty.has(table),
  // Tables whose direct batch was refused and is held (R23): the LU NOT SAVING surfaces list them.
  getBlockedTables: () => [...directFailureLogged.keys()].sort(),
  _handleDirectLaneFailureForTests: handleDirectLaneFailure,
  _handleAcknowledgedForTests: handlePersistenceWorkerAcknowledged,
  _isTableCachedForTests: (table) => table in cache,
  // What the flush baseline holds for one stored row (a fingerprint, not the row text), and the two
  // ways it is rebuilt from the saved rows, so a test can prove each stays exact.
  _flushBaselineEntryForTests: (table, rowKey) => flushBaselines[table]?.get(rowKey),
  _rockRowEntriesForTests: () => rockRows.sizeForTests(),
  _rebuildFlushBaselineFromDiskForTests: rebuildFlushBaselineFromDisk,
  // LU T3a: the saved-chunk index equals a scan of the table's baseline.
  _savedChunkIndexMatchesForTests: table => rowSubsplit.savedChunkIndexMatches(table, flushBaselines[table] || new Map()),
  _loadSqliteTableForTests: loadSqliteTable,
  _processRole: PROCESS_ROLE,
  _persistenceOwnerInstance: PERSISTENCE_OWNER_INSTANCE,
  _persistenceOwnerAcquireWaitMs: PERSISTENCE_OWNER_ACQUIRE_WAIT_MS,
  _persistenceOwnerFenceForTests: () => (
    persistenceWorker.getOwnerFence()
  ),
  _renewPersistenceOwnerForTests: renewPersistenceOwnerLeaseNow,
  _persistenceOwnerRenewTimerActiveForTests: () => Boolean(persistenceOwnerRenewTimer),
};
