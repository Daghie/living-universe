/**
 * PERSISTENCE WORKER (main-thread handle):
 *
 * Routes SQLite flush writes to an off-loop worker_thread so the synchronous
 * better-sqlite3 transaction does not stall the simulation loop. The game, wallet
 * and scheduler processes always use it; elsewhere (tests, tools)
 * EVEJS_PERSISTENCE_WORKER=0 keeps the inline diagnostic path.
 *
 * Shutdown is deliberately lossless. A worker write has an operation ID, its
 * original upserts/deletes remain recoverable until success is acknowledged,
 * and close waits for the specific "closed" message rather than whichever
 * worker message happens to be dispatched first.
 */

"use strict";

const path = require("path");
const crypto = require("crypto");
const { Worker, MessageChannel, receiveMessageOnPort } = require("worker_threads");
const sqliteStore = require("./sqliteStore");
const busyRetryLog = require("./busyRetryLog");
const { foldGateFor } = require("./foldGate");
const DIRECT_BUSY_RETRY_BUDGET_MS = busyRetryLog.getDirectBusyRetryBudgetMs();   // THU#1: a setting, fixed per worker for its life
const persistenceLeasePolicy = require("./persistenceLeasePolicy");
const workerMemoryProbe = require("../utils/workerMemoryProbe");
const mainThreadBlockLedger = require("../utils/mainThreadBlockLedger");
const persistenceRoles = require("./persistenceRoles");
// Database writes never run on a production owner's game thread, so the opt-out does not apply.
const PRODUCTION_OWNER = new Set([
  persistenceRoles.ROLE.WORLD,
  persistenceRoles.ROLE.WALLET,
  persistenceRoles.ROLE.SCHEDULER,
]).has(persistenceRoles.configuredRole());

const ownerAcquireWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

const WORKER_PATH = path.join(__dirname, "persistenceWorker.worker.js");
// 20 s: the shutdown drain deadline of the A2 spec (a sync fence also waits at most this long).
const DRAIN_TIMEOUT_MS = 20000;
// SQLite permits five seconds of lock contention. Closing its connection under
// I/O pressure must have room to finish before we force-terminate the worker.
const CLOSE_TIMEOUT_MS = 10000;
const PENDING_WRITE_INDEX = 0;
const FAILED_WRITE_INDEX = 1;
const OWNER_LEASE_FAILED_INDEX = 2;
const STARTED_INDEX = 3;
const SHARED_COUNTER_SLOTS = 4;
// b22 A2 step 3 (direct lane): journal + apply in one worker transaction. Ids live
// above any outbox row id so the two id spaces can never be confused.
const DIRECT_SEQ_BASE = 2 ** 40;
const DIRECT_COMPLETED_SLOT = 0; // highest committed seq (BigInt64)
const DIRECT_FAILED_SLOT = 1;    // first failed seq while the lane is blocked, else 0
const DIRECT_EVENT_SLOT = 2;     // bumped on every completion/failure: the sync waiters' futex
// b23 L6: 1 when the batch that blocked the lane failed because the database was
// busy/locked. The sync waiter cannot read the worker's error message (it is a
// queued postMessage), and the shutdown retry must tell a lock from a bad row.
const DIRECT_FAILED_BUSY_SLOT = 3;
// LU stock seam (port 261126.2, FIX-2 writer gap): how many synchronous waiters (waitDirect, drain) are blocked on this worker right now.
// The worker never gaps a batch while it is above 0 (R32 C-F2a: a batch a game-thread fence waits on is never delayed).
const DIRECT_WAITERS_SLOT = 4;
function envNonNegative(name, fallback) {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}
// X2 (R33 21:30): 5 = the seq a game-thread waitDirect is blocked on (the worker may run it at a chunk boundary of a chunked mining /
// dungeon batch); 6 = the seq of the last batch that jumped and committed (its waiter's answer; slot 0 never moves for a jumped batch).
const DIRECT_WAITED_SLOT = 5;
const DIRECT_JUMPED_SLOT = 6;
const DIRECT_SLOTS = 7;
// X2: the world worker applies batches of these tables as short chunk transactions (EVEJS_DIRECT_CHUNK_TABLES, comma list; '' = off =
// the old single transaction). Only these two tables may be waited-for out of order, and only past chunkable batches (worker file).
const DEFAULT_CHUNK_TABLES = ["miningRuntimeState", "dungeonRuntimeState"];
const DIRECT_JUMP_TABLES = ["livingCorporationStock", "incursionLifecycle"];
// F3 (go1q 77b, 7 Dec; design F3-FENCE-JUMP-DESIGN + Opus review C1-C4): W2 small-fence jump. The MAIN thread marks a batch
// 'jumpable' at submit (submitDirect options.jumpable): a caller-allowlisted player-mining fence, <= 2 rows / <= 64 KB, with no
// batch of a player-cycle table still pending. gameStore/index.js computes that (caller map + size + hasPendingDirectOn); this
// file only transports the flag and the worker only honours it. EVEJS_DIRECT_JUMP_SMALL = '' or '0' -> off (today's behaviour).
// EVEJS_DIRECT_JUMP_NPC = the W2 npc-boundary switch ('' or '0' -> off); its default is decided by row R4 (report).
function jumpSwitchOn(name) {
  return process.env[name] !== "0" && process.env[name] !== "";
}
function chunkTablesFromEnv() {
  if (process.env.EVEJS_GAMESTORE_OWNER_ROLE !== "world") return [];
  const raw = process.env.EVEJS_DIRECT_CHUNK_TABLES;
  if (raw === undefined) return DEFAULT_CHUNK_TABLES.slice();
  return raw.split(",").map(name => name.trim()).filter(Boolean);
}
// R1 n1 (design sec 7 D6 / sec 13 / R37 02:20-02:31; W17b brief: the 4-candidate default): npcRuntimeState is chunked by the
// worker's PER-ROW classifier (worker file) for the DEFAULT allowlist only - the row-per-id economy classes the R37 X3 diag boot
// named: jobs, replacementDemands, miningDemands, deposits. Every add, delete, cold/mirror half, meta/manifest row and every other
// class stays in the final transaction. The wider sec 7 D6 set (the 18 code-derived livingEconomy classes + ambientTrafficRoutesV2)
// is the ENUMERATION PIN's universe (portN1NpcChunkedApply R1-pin), not the default: a class joins the default only with a fresh
// R37 ruling. A class whose rows have no row separator (e.g. livingEconomyStationTradesV2) never chunks anyway: the worker only
// chunks keys carrying the separator. EVEJS_DIRECT_CHUNK_NPC_CLASSES='' = no npc chunking (single transaction, byte-identical);
// a comma list replaces the default (diag / narrower / wider runs).
const NPC_TABLE_NAME = "npcRuntimeState";
const DEFAULT_NPC_CHUNK_CLASSES = [
  "livingEconomyJobsV2", "livingEconomyReplacementDemandsV2", "livingEconomyMiningDemandsV2", "livingEconomyDepositsV2",
];
function npcChunkClassesFromEnv() {
  if (process.env.EVEJS_GAMESTORE_OWNER_ROLE !== "world") return [];
  const raw = process.env.EVEJS_DIRECT_CHUNK_NPC_CLASSES;
  if (raw === undefined) return DEFAULT_NPC_CHUNK_CLASSES.slice();
  return String(raw).split(",").map(name => name.trim()).filter(Boolean);
}
function npcChunkingEnabled() {
  return npcChunkClassesFromEnv().length > 0;
}
// P2 (D7 mirror closure): flight/actor/cold and naming encounter/retirement/roaming rows chunk as atomic closures. Default ON
// (world role); EVEJS_DIRECT_CHUNK_NPC_CLOSURES='' keeps them whole in the FINAL txn (rollback inside the npc path). A closure
// reuses the existing chunk caps (CHUNK_MAX_BYTES / CHUNK_MAX_ROWS only classify a "big" closure, they never split one).
function npcClosuresFromEnv() {
  if (process.env.EVEJS_GAMESTORE_OWNER_ROLE !== "world") return false;
  return process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES !== "";
}
// Perf C2 (b22 A2): the queue behind the worker is capped at 8 ops / 16 MB, so a sync fence
// that lands behind a full lane waits for a bounded amount of work.
const DIRECT_BACKLOG_MAX_OPS = 8;
const DIRECT_BACKLOG_MAX_BYTES = 16 * 1024 * 1024;
// Perf C1: a SYNCHRONOUS fence gives up after 5 s (the batch stays in the FIFO and commits
// later; the caller treats it like a busy flush). Only the shutdown drain waits 20 s.
const SYNC_WAIT_DEADLINE_MS = 5000;
const SLOW_WAIT_WARN_MS = 500;
const SLOW_WAIT_WARN_EVERY_MS = 60000;
const slowWaitWarnedAt = new Map();
// LU #430a: retain the number of slow waits suppressed by the per-table throttle.
const slowWaitCounts = new Map();
const OWNER_LEASE_EXPIRY_INDEX = 0;
const OWNER_LEASE_EXPIRY_SLOTS = 1;
const { OWNER_RENEWAL_ACTIVE, OWNER_RENEWAL_STOP } = require("./persistenceOwnerRenewal");

function errorMessage(error, fallback) {
  if (error && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  if (error !== undefined && error !== null) {
    const rendered = String(error);
    if (rendered.length > 0) {
      return rendered;
    }
  }
  return fallback;
}

function timeoutValue(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function copyUpserts(upserts) {
  if (!Array.isArray(upserts)) {
    return [];
  }
  return upserts.map((entry) => {
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new TypeError("persistence upserts must be [key, json] pairs");
    }
    return [String(entry[0]), String(entry[1])];
  });
}

function copyDeletes(deletes) {
  return Array.isArray(deletes) ? deletes.map((key) => String(key)) : [];
}

function normalizeOperationId(operationId) {
  if (!Number.isSafeInteger(operationId) || operationId <= 0) {
    const error = new TypeError(
      "persistence operationId must be a positive safe integer",
    );
    error.code = "PERSISTENCE_OPERATION_ID_INVALID";
    throw error;
  }
  return operationId;
}

function copyOperation(operation) {
  if (!operation) {
    return null;
  }
  const copied = {
    operationId: normalizeOperationId(operation.operationId),
    table: String(operation.table),
    upserts: copyUpserts(operation.upserts),
    deletes: copyDeletes(operation.deletes),
    state: operation.state || "pending",
    createdAt:
      operation.createdAt === undefined ? null : operation.createdAt,
    appliedAt:
      operation.appliedAt === undefined ? null : operation.appliedAt,
  };
  if (operation.ownerRole !== undefined) {
    copied.ownerRole = String(operation.ownerRole);
  }
  if (operation.ownerEpoch !== undefined) {
    copied.ownerEpoch = Number(operation.ownerEpoch);
  }
  if (operation.ownerInstanceId !== undefined) {
    copied.ownerInstanceId = String(operation.ownerInstanceId);
  }
  return copied;
}

function normalizeOwnerConfiguration(value = {}) {
  const ownerRole = String(
    value.ownerRole || value.role || process.env.EVEJS_GAMESTORE_OWNER_ROLE ||
      "standalone",
  ).trim();
  if (!ownerRole) {
    const error = new Error("persistence owner role must be non-empty");
    error.code = "PERSISTENCE_OWNER_ROLE_INVALID";
    throw error;
  }
  const instanceId = String(
    value.instanceId || process.env.EVEJS_GAMESTORE_OWNER_INSTANCE ||
      `${ownerRole}:${process.pid}:${crypto.randomUUID()}`,
  ).trim();
  if (!instanceId) {
    const error = new Error("persistence owner instanceId must be non-empty");
    error.code = "PERSISTENCE_OWNER_INSTANCE_INVALID";
    throw error;
  }
  return { ownerRole, instanceId };
}

function copyOwnerFence(value) {
  if (!value) {
    return null;
  }
  const copied = {
      ownerRole: String(value.ownerRole || value.role),
      epoch: Number(value.epoch === undefined ? value.ownerEpoch : value.epoch),
      instanceId: String(value.instanceId || value.ownerInstanceId),
  };
  if (Number.isSafeInteger(Number(value.leaseExpiresAt))) {
    copied.leaseExpiresAt = Number(value.leaseExpiresAt);
  }
  return copied;
}

function normalizeOwnerAcquireWaitMs(value) {
  if (value === undefined || value === null) return 0;
  const waitMs = Number(value);
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) {
    const error = new TypeError(
      "persistence owner waitForAvailableMs must be a non-negative safe integer",
    );
    error.code = "PERSISTENCE_OWNER_WAIT_INVALID";
    throw error;
  }
  return waitMs;
}

function ownerAcquisitionMayBecomeAvailable(error) {
  return Boolean(
    error &&
    (
      error.code === "PERSISTENCE_OWNER_ACTIVE" ||
      error.code === "PERSISTENCE_OWNER_CONFLICT"
    )
  );
}

// BOOTBUSY (LU, port 261130.2, 5 Dec): the owner acquire is one BEGIN IMMEDIATE with the 5 s
// busy_timeout. At owner-size boot the world worker applies the boot mining backlog (61 MB) as
// back-to-back transactions with ms gaps; SQLite's busy handler sleeps up to 100 ms per step and
// misses them, so the scheduler child's FIRST acquire threw SQLITE_BUSY after 5 s and the server
// exited ('Failed while starting production owners: database is locked'). The write lock being held
// by another process is as temporary as a held lease: retry it inside the SAME bounded wait
// (waitForAvailableMs; 0 for non-production roles = no retry). Nothing was written by the failed try.
function ownerAcquisitionLockBusy(error) {
  return Boolean(
    error &&
    typeof error.code === "string" &&
    error.code.startsWith("SQLITE_BUSY")
  );
}

function ownerLockBusyNote(configuration, waitedMs, deadline, nowMs) {
  const left = Math.max(0, Math.ceil((deadline - nowMs) / 1000));
  return `[DATABASE] ${configuration.ownerRole} persistence owner: the database write lock is held by another ` +
    `server process (busy ${Math.round(waitedMs / 1000)} s); retrying for up to ${left} s more`;
}

function annotateOwnerWaitError(
  error,
  configuration,
  startedAt,
  deadline,
) {
  error.waitedMs = Math.max(0, Date.now() - startedAt);
  error.waitDeadline = deadline;
  error.requestedOwnerRole = configuration.ownerRole;
  if (!Number.isFinite(Number(error.leaseExpiresAt))) {
    const conflictingOwners = Array.isArray(error.conflictingOwners)
      ? error.conflictingOwners
      : [];
    const expiries = conflictingOwners
      .map((owner) => Number(owner.lease_expires_at))
      .filter(Number.isFinite);
    if (expiries.length > 0) {
      error.leaseExpiresAt = Math.max(...expiries);
    }
  }
  return error;
}

// #503 (LU): a hard-killed server's lease is waited out (80-120 s) in silence, which looks like a
// hang. The acquire loop says so in one plain line, at most every OWNER_WAIT_NOTE_EVERY_MS.
const OWNER_WAIT_NOTE_EVERY_MS = 10_000;
function ownerWaitNote(error, nowMs) {
  let expiresAt = Number(error && error.leaseExpiresAt);
  if (!Number.isFinite(expiresAt)) {
    const expiries = (Array.isArray(error && error.conflictingOwners) ? error.conflictingOwners : [])
      .map((owner) => Number(owner.lease_expires_at)).filter(Number.isFinite);
    expiresAt = expiries.length ? Math.max(...expiries) : NaN;
  }
  const pid = /^[^:]+:(\d+):/.exec(String((error && error.ownerInstanceId) || ""));
  const who = error && error.ownerRole && pid ? ` (${error.ownerRole}, pid ${pid[1]})` : "";
  const left = Number.isFinite(expiresAt) ? ` up to ${Math.max(0, Math.ceil((expiresAt - nowMs) / 1000))} s` : "";
  return `[DATABASE] waiting${left} for the previous persistence lease${who} to expire; normal after a crash`;
}

function batchesEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const leftEntry = left[index];
    const rightEntry = right[index];
    if (Array.isArray(leftEntry) || Array.isArray(rightEntry)) {
      if (
        !Array.isArray(leftEntry) ||
        !Array.isArray(rightEntry) ||
        leftEntry.length !== rightEntry.length
      ) {
        return false;
      }
      for (let part = 0; part < leftEntry.length; part += 1) {
        if (leftEntry[part] !== rightEntry[part]) {
          return false;
        }
      }
    } else if (leftEntry !== rightEntry) {
      return false;
    }
  }
  return true;
}

function operationMatchesBatch(operation, table, upserts, deletes) {
  return (
    operation.table === table &&
    batchesEqual(operation.upserts, upserts) &&
    batchesEqual(operation.deletes, deletes)
  );
}

function createController(options = {}) {
  const createWorker =
    typeof options.createWorker === "function"
      ? options.createWorker
      : (workerPath, workerOptions) => new Worker(workerPath, workerOptions);
  const workerPath = options.workerPath || WORKER_PATH;
  const defaultDrainTimeoutMs = timeoutValue(
    options.drainTimeoutMs,
    DRAIN_TIMEOUT_MS,
  );
  const defaultCloseTimeoutMs = timeoutValue(
    options.closeTimeoutMs,
    CLOSE_TIMEOUT_MS,
  );
  const defaultExitTimeoutMs = timeoutValue(
    options.exitTimeoutMs,
    defaultCloseTimeoutMs,
  );

  /**
   * Test controllers may inject a journal with the same synchronous surface as
   * sqliteStore: optional init(dbPath), enqueue/get/list/apply/acknowledge/
   * reconcile/recoverPersistenceOperation(s). Production always uses the
   * durable SQLite implementation.
   */
  const journal = options.journal || sqliteStore;
  const journalSupportsOwnership = Boolean(
    journal &&
    typeof journal.acquirePersistenceOwner === "function" &&
    typeof journal.releasePersistenceOwner === "function",
  );
  const journalRetainsRecoveredOperations =
    journal && journal.recoveryRetainsPersistenceOperations === true;

  let state = null;
  let onErrorCallback = null;
  let onOwnerErrorCallback = null;
  let onOwnerRecoveredCallback = null;
  let onAcknowledgedCallback = null;
  let onRecoveredCallback = null;
  let controllerCallbackError = null;
  let onDirectAckCallback = null;
  let onDirectFailCallback = null;
  let closedByShutdown = false;
  let nextDirectSeq = DIRECT_SEQ_BASE;
  const directPending = new Map();
  // Stuck-save watchdog (save-timeout fix): a sync fence that gave up (5 s) leaves its batch queued; if that batch is still not durable
  // after fenceStuckMs the save is stuck and says so with an ERR. A commit before that logs one LOG line. A failed batch logs its own ERR.
  const fenceStuckMs = Number.isFinite(options.fenceStuckMs) && options.fenceStuckMs > 0 ? options.fenceStuckMs
    : Math.max(10000, envNonNegative("EVEJS_SYNC_FENCE_STUCK_MS", 60000));
  const fenceGaveUp = new Map();
  const fenceCommittedLogAt = new Map();
  let directBytes = 0;
  let directPostedBytes = 0;
  // busyRetries / busyRetryBatches: SQLITE_BUSY retries the worker needed before a batch landed (B8). A rising count is a
  // long write transaction elsewhere on the gamestore: the retry hides nothing, it is counted (persistence summary).
  const directStats = { submitted: 0, acknowledged: 0, failed: 0, drainedAtShutdown: 0, busyRetries: 0, busyRetryBatches: 0, busyWaitMs: 0,
    gapBatches: 0, gapWaitMs: 0, gapCutBatches: 0,
    chunkedBatches: 0, chunks: 0, maxChunkMs: 0, jumpedBatches: 0,
    // F3 W2: player-mining fences that committed at a chunk boundary ahead of a big batch (the gain counter).
    smallJumps: 0,
    // R1 n1 (T2): the npc trains' own counters - chunk txns, final-txn rows/bytes/ms, the added-id scan and the rows F-C moved.
    npcBatches: 0, npcChunkTxns: 0, npcFinalRows: 0, npcFinalBytes: 0, npcFinalMsMax: 0, npcScanMsMax: 0, npcFCmoved: 0, npcAdds: 0,
    npcTrainMsMax: 0, npcGapMs: 0, npcLookupMsMax: 0, npcPlanFallbacks: 0, npcSmallJumps: 0,
    // R0b: the class of the largest row in the last npc FINAL txn (the telemetry singleton shows up here).
    npcFinalTopClass: null,
    npcClosures: 0, npcBigClosures: 0, npcLooseClosureRows: 0, npcScanIds: 0, npcMemberReads: 0,
    // R38 R-P2-3: the member-read share of a batch's plan phase (the stored-flight reads + parses; part of npcLookupMsMax).
    npcMemberReadMsMax: 0,
    // R38 06:07 C-1: the worker's warm flight -> actorIDs map (boot cost, its size, and the plan's stored-read misses).
    npcFlightMapWarmMs: 0, npcFlightMapFlights: 0, npcFlightMapMisses: 0,
    // 93 F3: every npc batch that took a PLAIN path (no chunk train), by route, with the rows/bytes of the one txn.
    // Nothing-chunkable and one-chunk were silent before; the worker now reports all four routes (overCap/fallback
    // already warn). npcPlainOverCapBatches counts the plain txns over the chunk caps (the F3 bound).
    npcPlainBatches: 0, npcPlainRows: 0, npcPlainBytes: 0, npcPlainOverCapBatches: 0,
    npcPlainNothingChunkable: 0, npcPlainOneChunk: 0, npcPlainOverCap: 0, npcPlainFallback: 0,
    // 93 V3: npc txns over the 1 s always-on WARN line, with the last one's path and duration.
    npcSlowTxns: 0, npcSlowLastPath: null, npcSlowLastMs: 0 };
  // b24: save-queue readout per telemetry window (see takeSaveQueueWindow). Per batch, never per row.
  let saveQueueWindow = newSaveQueueWindow();
  const directOpsByTable = {};
  let ownerConfiguration = null;
  let ownerFence = null;
  let ownerDbPath = null;
  let ownerLeaseConfiguration = null;
  let ownerLeaseFailure = null;
  const pendingWrites = new Map();
  const pendingByTable = new Map();
  const recoveredDbPaths = new Set();
  // Recovery may commit before a baseline callback can finish. Retain the exact
  // completed operations in memory so that callback can be retried; submissions
  // remain blocked from crossing that unresolved baseline boundary.
  const pendingRecoveryCallbacks = new Map();
  // Shutdown never clears unresolved failures. A failure is removed only after
  // that exact durable operation is acknowledged/reconciled, or when a caller
  // explicitly acknowledges the diagnostic without touching the journal row.
  const failedWrites = new Map();

  function requireJournalMethod(name) {
    const method = journal && journal[name];
    if (typeof method !== "function") {
      const error = new Error(
        `persistence journal does not implement ${name}()`,
      );
      error.code = "PERSISTENCE_JOURNAL_INTERFACE_INVALID";
      throw error;
    }
    return method.bind(journal);
  }

  function initializeJournal(dbPath) {
    if (journal && typeof journal.init === "function") {
      journal.init(dbPath);
    }
  }

  function normalizeOwnerLeaseConfiguration(value = {}) {
    const leaseMs = persistenceLeasePolicy.normalizeLeaseMs(value.leaseMs);
    const renewMs = Number(value.renewMs);
    if (
      !Number.isSafeInteger(renewMs) ||
      renewMs <= 0 ||
      renewMs >= leaseMs
    ) {
      const error = new TypeError(
        "persistence owner renewMs must be a positive integer below leaseMs",
      );
      error.code = "PERSISTENCE_OWNER_RENEW_INTERVAL_INVALID";
      throw error;
    }
    return { leaseMs, renewMs };
  }

  function publishSharedOwnerLease(targetState, leaseExpiresAt) {
    if (!targetState || !targetState.ownerLeaseExpiresAt) return;
    const numeric = Number(leaseExpiresAt);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return;
    const next = BigInt(numeric);
    while (true) {
      const current = Atomics.load(
        targetState.ownerLeaseExpiresAt,
        OWNER_LEASE_EXPIRY_INDEX,
      );
      if (current >= next) return;
      if (
        Atomics.compareExchange(
          targetState.ownerLeaseExpiresAt,
          OWNER_LEASE_EXPIRY_INDEX,
          current,
          next,
        ) === current
      ) {
        return;
      }
    }
  }

  function refreshOwnerFenceFromWorker() {
    if (!ownerFence || !state || !state.ownerLeaseExpiresAt) {
      return ownerFence;
    }
    const shared = Number(Atomics.load(
      state.ownerLeaseExpiresAt,
      OWNER_LEASE_EXPIRY_INDEX,
    ));
    if (
      Number.isSafeInteger(shared) &&
      shared > Number(ownerFence.leaseExpiresAt || 0)
    ) {
      ownerFence = { ...ownerFence, leaseExpiresAt: shared };
    }
    return ownerFence;
  }

  function ownerLeaseError(rawError, fallbackCode = "PERSISTENCE_OWNER_LEASE_LOST") {
    const error = rawError instanceof Error
      ? rawError
      : new Error(errorMessage(rawError, "persistence owner lease keeper failed"));
    if (!error.code) error.code = fallbackCode;
    const fence = refreshOwnerFenceFromWorker();
    if (fence) {
      error.ownerRole = error.ownerRole || fence.ownerRole;
      error.ownerEpoch = error.ownerEpoch || fence.epoch;
      error.leaseExpiresAt = error.leaseExpiresAt || fence.leaseExpiresAt;
    }
    return error;
  }

  function recordOwnerLeaseFailure(targetState, rawError, fallbackCode) {
    if (ownerLeaseFailure) return ownerLeaseFailure;
    ownerLeaseFailure = ownerLeaseError(rawError, fallbackCode);
    if (targetState && targetState.counters) {
      Atomics.store(targetState.counters, OWNER_LEASE_FAILED_INDEX, 1);
      Atomics.notify(targetState.counters, OWNER_LEASE_FAILED_INDEX);
    }
    if (onOwnerErrorCallback) {
      try {
        onOwnerErrorCallback(ownerLeaseFailure);
      } catch (error) {
        rememberCallbackError(
          targetState,
          error,
          "persistence owner error callback failed",
        );
      }
    }
    return ownerLeaseFailure;
  }

  function configureOwner(configuration = {}) {
    if (
      ownerFence ||
      state ||
      pendingWrites.size > 0 ||
      pendingRecoveryCallbacks.size > 0
    ) {
      const error = new Error(
        "persistence owner cannot be reconfigured after controller use",
      );
      error.code = "PERSISTENCE_OWNER_ALREADY_CONFIGURED";
      throw error;
    }
    ownerConfiguration = normalizeOwnerConfiguration(configuration);
    return { ...ownerConfiguration };
  }

  function requireOwnerConfiguration() {
    if (!ownerConfiguration) {
      ownerConfiguration = normalizeOwnerConfiguration();
    }
    return ownerConfiguration;
  }

  function acquireJournalOwner(configuration, acquireOptions) {
    // Polls with Atomics.wait until the lease frees up or the deadline passes:
    // another main-thread stop, and one that can outlast a drain by far.
    return mainThreadBlockLedger.measure("persistence.acquireOwner", null, () =>
      acquireJournalOwnerBlocking(configuration, acquireOptions),
    );
  }

  function acquireJournalOwnerBlocking(configuration, acquireOptions) {
    const requestedWaitMs = normalizeOwnerAcquireWaitMs(
      acquireOptions.waitForAvailableMs,
    );
    const waitForAvailableMs =
      acquireOptions.forceTakeover === true ||
      acquireOptions.forceExclusive === true
        ? 0
        : requestedWaitMs;
    const startedAt = Date.now();
    const deadline = startedAt + waitForAvailableMs;
    let waitNotedAt = -Infinity;
    while (true) {
      try {
        return journal.acquirePersistenceOwner(
          configuration.ownerRole,
          configuration.instanceId,
          {
            forceTakeover: acquireOptions.forceTakeover === true,
            exclusive: acquireOptions.exclusive === true,
            forceExclusive: acquireOptions.forceExclusive === true,
            leaseMs: acquireOptions.leaseMs,
          },
        );
      } catch (error) {
        const lockBusy = ownerAcquisitionLockBusy(error);
        const retryable = lockBusy || ownerAcquisitionMayBecomeAvailable(error);
        if (
          !retryable ||
          waitForAvailableMs === 0 ||
          Date.now() >= deadline
        ) {
          if (retryable) {
            annotateOwnerWaitError(
              error,
              configuration,
              startedAt,
              deadline,
            );
          }
          throw error;
        }
        if (Date.now() - waitNotedAt >= OWNER_WAIT_NOTE_EVERY_MS) {
          waitNotedAt = Date.now();
          const note = lockBusy
            ? ownerLockBusyNote(configuration, waitNotedAt - startedAt, deadline, waitNotedAt)
            : ownerWaitNote(error, waitNotedAt);
          try { require("../utils/logger").warn(note); } catch (_logError) { /* diagnostics only */ }
        }
        const remainingMs = deadline - Date.now();
        Atomics.wait(
          ownerAcquireWaitBuffer,
          0,
          0,
          Math.min(persistenceLeasePolicy.ACQUISITION_POLL_MS, remainingMs),
        );
      }
    }
  }

  function acquireOwner(dbPath, acquireOptions = {}) {
    assertControllerDatabase(dbPath);
    initializeJournal(dbPath);
    const configuration = requireOwnerConfiguration();
    if (!journalSupportsOwnership) {
      return null;
    }
    const adoptsLegacy = acquireOptions.adoptLegacyTables !== undefined;
    if (adoptsLegacy && !Array.isArray(acquireOptions.adoptLegacyTables)) {
      const error = new TypeError(
        "adoptLegacyTables must be an explicit table-name array",
      );
      error.code = "PERSISTENCE_LEGACY_TABLES_INVALID";
      throw error;
    }
    if (
      adoptsLegacy &&
      typeof journal.adoptLegacyPersistenceOperations !== "function"
    ) {
      const error = new Error(
        "persistence journal cannot adopt legacy ownerless operations",
      );
      error.code = "PERSISTENCE_JOURNAL_INTERFACE_INVALID";
      throw error;
    }
    const assertMaintenanceQuiescent = () => {
      if (configuration.ownerRole !== "maintenance") return;
      if (typeof journal.assertNoForeignPersistenceOperations !== "function") {
        const error = new Error(
          "persistence journal cannot prove exclusive maintenance has no foreign operations",
        );
        error.code = "PERSISTENCE_JOURNAL_INTERFACE_INVALID";
        throw error;
      }
      journal.assertNoForeignPersistenceOperations(ownerFence);
    };
    if (ownerFence) {
      refreshOwnerFenceFromWorker();
      if (ownerDbPath !== dbPath) {
        const error = new Error(
          "persistence owner cannot switch databases while acquired",
        );
        error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
        throw error;
      }
      const leaseExpiresAt = Number(ownerFence.leaseExpiresAt);
      if (
        Number.isFinite(leaseExpiresAt) &&
        Date.now() >= leaseExpiresAt
      ) {
        const error = new Error(
          `persistence owner ${ownerFence.ownerRole} epoch ${ownerFence.epoch} is stale or inactive`,
        );
        error.code = "PERSISTENCE_OWNER_STALE";
        error.ownerRole = ownerFence.ownerRole;
        error.ownerEpoch = ownerFence.epoch;
        error.leaseExpiresAt = leaseExpiresAt;
        throw error;
      }
      // Production SQLite exposes an assertion-only hook so an idempotent
      // acquisition cannot return a locally live fence that was durably
      // revoked by an offline force takeover. Optional injected test journals
      // retain their prior compatibility when they do not model ownership.
      if (typeof journal.assertPersistenceOwner === "function") {
        ownerFence = copyOwnerFence(
          journal.assertPersistenceOwner(ownerFence),
        );
      }
      if (adoptsLegacy) {
        journal.adoptLegacyPersistenceOperations(
          ownerFence,
          acquireOptions.adoptLegacyTables,
        );
      }
      assertMaintenanceQuiescent();
      return copyOwnerFence(ownerFence);
    }
    try {
      ownerFence = copyOwnerFence(
        acquireJournalOwner(configuration, acquireOptions),
      );
      ownerDbPath = dbPath;
      if (adoptsLegacy) {
        journal.adoptLegacyPersistenceOperations(
          ownerFence,
          acquireOptions.adoptLegacyTables,
        );
      }
      // Explicit legacy adoption runs first. Any remaining non-maintenance row
      // belongs to a fenced production owner and must be recovered there; fail
      // before maintenance recovery, backup, or application-row mutation.
      assertMaintenanceQuiescent();
      return copyOwnerFence(ownerFence);
    } catch (error) {
      if (ownerFence) {
        try {
          journal.releasePersistenceOwner(ownerFence);
        } catch (cleanupError) {
          error.persistenceOwnerCleanupError = cleanupError;
        }
      }
      ownerFence = null;
      ownerDbPath = null;
      throw error;
    }
  }

  function ensureOwner(dbPath) {
    if (!journalSupportsOwnership) {
      requireOwnerConfiguration();
      return null;
    }
    if (ownerFence) {
      if (ownerDbPath !== dbPath) {
        const error = new Error(
          "persistence owner belongs to a different database",
        );
        error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
        throw error;
      }
      return ownerFence;
    }
    const configuration = requireOwnerConfiguration();
    return acquireOwner(dbPath, {
      // Standalone exists only for isolated/direct compatibility; a previous
      // crashed standalone process must not strand its disposable journal.
      forceTakeover: configuration.ownerRole === "standalone",
    });
  }

  function getOwnerFence() {
    return copyOwnerFence(refreshOwnerFenceFromWorker());
  }

  function getOwnerError() {
    if (
      !ownerLeaseFailure &&
      state &&
      Atomics.load(state.counters, OWNER_LEASE_FAILED_INDEX) > 0
    ) {
      ownerLeaseFailure = ownerLeaseError(
        "persistence owner lease keeper reported a renewal failure",
      );
    }
    return ownerLeaseFailure;
  }

  function renewOwner(dbPath = ownerDbPath, renewOptions = {}) {
    const leaseFailure = getOwnerError();
    if (leaseFailure) throw leaseFailure;
    if (!journalSupportsOwnership || !ownerFence) {
      return null;
    }
    if (dbPath !== ownerDbPath) {
      const error = new Error(
        "persistence owner renewal targets a different database",
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    if (typeof journal.renewPersistenceOwner !== "function") {
      const error = new Error(
        "persistence journal cannot renew owner leases",
      );
      error.code = "PERSISTENCE_JOURNAL_INTERFACE_INVALID";
      throw error;
    }
    ownerFence = copyOwnerFence(
      mainThreadBlockLedger.measure("persistence.leaseRenew", null, () =>
        journal.renewPersistenceOwner(ownerFence, {
          leaseMs: renewOptions.leaseMs,
        })),
    );
    publishSharedOwnerLease(state, ownerFence.leaseExpiresAt);
    return copyOwnerFence(ownerFence);
  }

  // The shutdown counterpart to renewOwner, and the one caller that must look
  // past getOwnerError(). By the time the shutdown flush runs, the lease keeper
  // has usually already reported a failure -- that report is why we are shutting
  // down -- and renewOwner rethrows it before touching the database. Honouring
  // it here would abandon every dirty table, so this asks the row itself whether
  // the role was genuinely taken over and lets sqliteStore fail closed if it was.
  function reclaimOwnerIfUnclaimed(dbPath = ownerDbPath, reclaimOptions = {}) {
    if (!journalSupportsOwnership || !ownerFence) {
      return null;
    }
    if (dbPath !== ownerDbPath) {
      const error = new Error(
        "persistence owner reclaim targets a different database",
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    if (typeof journal.reclaimPersistenceOwnerIfUnclaimed !== "function") {
      return null;
    }
    ownerFence = copyOwnerFence(
      journal.reclaimPersistenceOwnerIfUnclaimed(ownerFence, {
        leaseMs: reclaimOptions.leaseMs,
        // #628: the rate-limited write-path reclaim waits 250 ms, not 5 s.
        ...(reclaimOptions.busyTimeoutMs ? { busyTimeoutMs: reclaimOptions.busyTimeoutMs } : {}),
      }),
    );
    publishSharedOwnerLease(state, ownerFence.leaseExpiresAt);
    return copyOwnerFence(ownerFence);
  }

  function startOwnerLease(dbPath = ownerDbPath, leaseOptions = {}) {
    if (!journalSupportsOwnership || !ownerFence) {
      const error = new Error(
        "persistence owner lease keeper requires an acquired owner fence",
      );
      error.code = "PERSISTENCE_OWNER_FENCE_REQUIRED";
      throw error;
    }
    if (dbPath !== ownerDbPath) {
      const error = new Error(
        "persistence owner lease keeper targets a different database",
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    if (ownerLeaseFailure) throw ownerLeaseFailure;
    const configuration = normalizeOwnerLeaseConfiguration(leaseOptions);
    if (
      ownerLeaseConfiguration &&
      (
        ownerLeaseConfiguration.leaseMs !== configuration.leaseMs ||
        ownerLeaseConfiguration.renewMs !== configuration.renewMs
      )
    ) {
      const error = new Error(
        "persistence owner lease keeper cannot change timing while active",
      );
      error.code = "PERSISTENCE_OWNER_RENEW_INTERVAL_MISMATCH";
      throw error;
    }
    ownerLeaseConfiguration = configuration;
    const targetState = ensureWorker(dbPath);
    publishSharedOwnerLease(targetState, ownerFence.leaseExpiresAt);
    return getOwnerFence();
  }

  function stopOwnerLease() {
    if (!state || state.exited) return;
    Atomics.or(state.ownerRenewalControl, 0, OWNER_RENEWAL_STOP);
    try {
      state.worker.postMessage({ type: "stop-owner-renewal" });
    } catch (_error) {
      // The shared flag also stops a keeper whose message port is closing.
    }
  }

  function releaseOwner(dbPath = ownerDbPath) {
    if (!journalSupportsOwnership || !ownerFence) {
      return false;
    }
    if (dbPath !== ownerDbPath) {
      const error = new Error(
        "persistence owner release targets a different database",
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    if (
      pendingWrites.size > 0 ||
      pendingRecoveryCallbacks.size > 0 ||
      (state && !state.exited)
    ) {
      const error = new Error(
        "persistence owner cannot be released with active or unresolved work",
      );
      error.code = "PERSISTENCE_OWNER_RELEASE_BLOCKED";
      throw error;
    }
    journal.releasePersistenceOwner(ownerFence);
    ownerFence = null;
    ownerDbPath = null;
    ownerLeaseConfiguration = null;
    ownerLeaseFailure = null;
    recoveredDbPaths.delete(dbPath);
    return true;
  }

  function callJournalMethod(name, args, dbPath) {
    const method = requireJournalMethod(name);
    if (!journalSupportsOwnership) {
      return method(...args);
    }
    const fence = ensureOwner(dbPath);
    return method(...args, fence);
  }

  function getJournalOperation(dbPath, operationId) {
    initializeJournal(dbPath);
    const operation = callJournalMethod(
      "getPersistenceOperation",
      [normalizeOperationId(operationId)],
      dbPath,
    );
    return operation ? copyOperation(operation) : null;
  }

  // Existence, table and state checks need no batch. A journal without the
  // status reader (an injected test journal) answers with the full operation.
  function getJournalOperationStatus(dbPath, operationId) {
    if (!journal || typeof journal.getPersistenceOperationStatus !== "function") {
      return getJournalOperation(dbPath, operationId);
    }
    initializeJournal(dbPath);
    const status = callJournalMethod(
      "getPersistenceOperationStatus",
      [normalizeOperationId(operationId)],
      dbPath,
    );
    return status ? { ...status } : null;
  }

  // A pre-journaled identity must name a durable row holding exactly this
  // batch. The store compares the stored text, so the batch is not parsed back;
  // a mismatch is marked for submitWrite to refuse.
  function getJournalOperationForBatch(dbPath, operationId, upserts, deletes, receipt) {
    if (!journal || typeof journal.matchPersistenceOperationBatch !== "function") {
      return getJournalOperation(dbPath, operationId);
    }
    initializeJournal(dbPath);
    const matched = callJournalMethod(
      "matchPersistenceOperationBatch",
      [normalizeOperationId(operationId), upserts, deletes, receipt || null],
      dbPath,
    );
    if (!matched) {
      return null;
    }
    const operation = copyOperation({ ...matched, upserts, deletes });
    if (matched.batchMatches !== true) {
      operation.batchMismatch = true;
    }
    return operation;
  }

  // A status-only acknowledgment carries no batch; the pending operation holds
  // the exact batch that was matched against the journal when submitted.
  function withSubmittedBatch(acknowledged, operation) {
    if (!acknowledged || acknowledged.upserts !== undefined) {
      return acknowledged;
    }
    return { ...acknowledged, upserts: operation.upserts, deletes: operation.deletes };
  }

  function copyFailure(failure) {
    return {
      operationId: failure.operationId,
      table: failure.table,
      upserts: copyUpserts(failure.upserts),
      deletes: copyDeletes(failure.deletes),
      error: failure.error,
      source: failure.source,
    };
  }

  function getPendingFailures() {
    return [...failedWrites.values()].map(copyFailure);
  }

  function acknowledgeFailures(operationIds) {
    if (operationIds === undefined || operationIds === null) {
      return 0;
    }
    const ids = Array.isArray(operationIds) ? operationIds : [operationIds];
    let removed = 0;
    for (const operationId of ids) {
      if (failedWrites.delete(operationId)) {
        removed += 1;
      }
    }
    return removed;
  }

  function rememberCallbackError(targetState, error, fallback) {
    const message = errorMessage(error, fallback);
    if (targetState) {
      targetState.callbackError = targetState.callbackError || message;
    } else {
      controllerCallbackError = controllerCallbackError || message;
    }
    return message;
  }

  function invokeErrorCallback(targetState, table, message, failure) {
    if (!onErrorCallback) {
      return;
    }
    try {
      onErrorCallback(table, message, failure ? copyFailure(failure) : null);
    } catch (error) {
      rememberCallbackError(
        targetState,
        error,
        "persistence worker error callback failed",
      );
    }
  }

  function invokeAcknowledgedCallback(targetState, operation) {
    if (!onAcknowledgedCallback) {
      return;
    }
    try {
      onAcknowledgedCallback(copyOperation(operation));
    } catch (error) {
      const message = rememberCallbackError(
        targetState,
        error,
        "persistence acknowledgment callback failed",
      );
      invokeErrorCallback(targetState, operation.table, message, null);
      const callbackError = new Error(message);
      callbackError.code = "PERSISTENCE_ACKNOWLEDGMENT_CALLBACK_FAILED";
      callbackError.cause = error;
      callbackError.acknowledgedOperation = copyOperation(operation);
      throw callbackError;
    }
  }

  function invokeRecoveredCallback(targetState, operations) {
    if (!onRecoveredCallback || operations.length === 0) {
      return;
    }
    try {
      onRecoveredCallback(operations.map(copyOperation));
    } catch (error) {
      const message = rememberCallbackError(
        targetState,
        error,
        "persistence recovery callback failed",
      );
      invokeErrorCallback(targetState, null, message, null);
      const callbackError = new Error(message);
      callbackError.code = "PERSISTENCE_RECOVERY_CALLBACK_FAILED";
      callbackError.cause = error;
      callbackError.recoveredOperations = operations.map(copyOperation);
      throw callbackError;
    }
  }

  function removePendingOperation(operation) {
    pendingWrites.delete(operation.operationId);
    if (operation.workerState) {
      operation.workerState.pendingOperationIds.delete(operation.operationId);
    }
    if (pendingByTable.get(operation.table) === operation.operationId) {
      pendingByTable.delete(operation.table);
    }
  }

  function findPendingOperation(targetState, message) {
    if (
      !message ||
      !Number.isSafeInteger(message.operationId) ||
      typeof message.table !== "string"
    ) {
      return null;
    }
    const operation = pendingWrites.get(message.operationId);
    return operation &&
      operation.workerState === targetState &&
      operation.table === message.table
      ? operation
      : null;
  }

  function recordFailure(
    targetState,
    operation,
    rawError,
    source,
    notify = true,
  ) {
    const message = errorMessage(
      rawError,
      "persistence worker write failed without an error message",
    );
    let failure = failedWrites.get(operation.operationId);
    if (!failure) {
      failure = {
        operationId: operation.operationId,
        table: operation.table,
        upserts: copyUpserts(operation.upserts),
        deletes: copyDeletes(operation.deletes),
        error: message,
        source,
        notified: false,
      };
      failedWrites.set(operation.operationId, failure);
    } else if (source === "write-error" && failure.source !== "write-error") {
      // Prefer the worker's detailed write error over a generic crash/exit
      // fallback if both are observed for the same operation.
      failure.error = message;
      failure.source = source;
      failure.notified = false;
    }

    if (notify && !failure.notified) {
      failure.notified = true;
      invokeErrorCallback(targetState, failure.table, failure.error, failure);
    }
    return failure;
  }

  function failPendingWrites(targetState, rawError, source, notify = true) {
    const failures = [];
    for (const operationId of [...targetState.pendingOperationIds]) {
      const operation = pendingWrites.get(operationId);
      if (operation) {
        failures.push(
          recordFailure(targetState, operation, rawError, source, notify),
        );
      }
    }
    return failures;
  }

  function notifyWorkerReconciled(targetState, operation) {
    if (!targetState || targetState.exited) {
      return;
    }
    try {
      targetState.worker.postMessage({
        type: "reconciled",
        operationId: operation.operationId,
        table: operation.table,
      });
    } catch (error) {
      const message =
        "persistence worker reconciliation notice could not be posted: " +
        errorMessage(error, "unknown postMessage error");
      targetState.messageError = targetState.messageError || message;
      invokeErrorCallback(targetState, operation.table, message, null);
      const noticeError = new Error(message);
      noticeError.code = "PERSISTENCE_WORKER_RECONCILE_NOTICE_FAILED";
      noticeError.cause = error;
      noticeError.operationId = operation.operationId;
      noticeError.table = operation.table;
      throw noticeError;
    }
  }

  function finishAcknowledgedOperation(operation, acknowledgedOperation) {
    const completed = copyOperation(
      acknowledgedOperation || operation.acknowledgedOperation || operation,
    );
    const targetState = operation.workerState;
    // This metadata survives a callback exception after the durable journal row
    // is gone, allowing reconcileWrite() to retry the exact baseline callback.
    operation.acknowledgedOperation = completed;
    invokeAcknowledgedCallback(targetState, completed);
    failedWrites.delete(operation.operationId);
    removePendingOperation(operation);
    return copyOperation(completed);
  }

  function acknowledgeAppliedOperation(targetState, operation) {
    const stored = getJournalOperationStatus(
      targetState.dbPath,
      operation.operationId,
    );
    if (!stored) {
      if (operation.acknowledgedOperation) {
        return finishAcknowledgedOperation(
          operation,
          operation.acknowledgedOperation,
        );
      }
      const error = new Error(
        `persistence operation ${operation.operationId} disappeared before acknowledgment`,
      );
      error.code = "PERSISTENCE_OPERATION_NOT_FOUND";
      throw error;
    }
    if (stored.table !== operation.table) {
      const error = new Error(
        `persistence operation ${operation.operationId} table mismatch`,
      );
      error.code = "PERSISTENCE_OPERATION_MISMATCH";
      throw error;
    }
    if (stored.state !== "applied") {
      const error = new Error(
        `persistence operation ${operation.operationId} was acknowledged before durable apply`,
      );
      error.code = "PERSISTENCE_OPERATION_NOT_APPLIED";
      throw error;
    }
    initializeJournal(targetState.dbPath);
    const acknowledged = copyOperation(withSubmittedBatch(
      callJournalMethod(
        "acknowledgePersistenceOperation",
        [operation.operationId, operation.table],
        targetState.dbPath,
      ),
      operation,
    ));
    return finishAcknowledgedOperation(operation, acknowledged);
  }

  function consumeQueuedFailureSignal(targetState) {
    while (true) {
      const count = Atomics.load(
        targetState.counters,
        FAILED_WRITE_INDEX,
      );
      if (count <= 0) {
        return;
      }
      if (
        Atomics.compareExchange(
          targetState.counters,
          FAILED_WRITE_INDEX,
          count,
          count - 1,
        ) === count
      ) {
        return;
      }
    }
  }

  function handleWorkerMessage(targetState, message) {
    if (!message || typeof message !== "object") {
      return;
    }
    if (message.type === "direct-complete") {
      // Counted here, not in finishDirect: a synchronous waiter may already have settled the seq.
      noteDirectCommit(message.applyMs, message.table);
      // FIX-2 counters (R32 F2-3): batches that waited out the writer gap, the ms waited, and gaps a synchronous waiter cut short.
      if (Number(message.gapWaitedMs) > 0) { directStats.gapBatches += 1; directStats.gapWaitMs += Number(message.gapWaitedMs); }
      if (message.gapCut === true) directStats.gapCutBatches += 1;
      // F3 W2: a player-mining fence that committed at an earlier chunk batch's boundary (its own completion, before the train's).
      if (message.smallJump === true) directStats.smallJumps += 1;
      // X2 counters: a chunked batch reports its chunk count, its slowest chunk and the waited batches it let through
      if (Number(message.chunks) > 1) {
        directStats.chunkedBatches += 1;
        directStats.chunks += Number(message.chunks);
        directStats.maxChunkMs = Math.max(directStats.maxChunkMs, Number(message.maxChunkMs) || 0);
        directStats.jumpedBatches += Number(message.jumpedBatches) || 0;
      }
      // R1 n1 (T2): an npc train reports its chunk txns, final txn and add-id scan separately from the X2 counters above.
      if (message.table === NPC_TABLE_NAME && Number.isFinite(message.npcChunks)) {
        directStats.npcBatches += 1;
        directStats.npcChunkTxns += Number(message.npcChunks) || 0;
        directStats.npcFinalRows += Number(message.npcFinalRows) || 0;
        directStats.npcFinalBytes += Number(message.npcFinalBytes) || 0;
        directStats.npcFinalMsMax = Math.max(directStats.npcFinalMsMax, Number(message.npcFinalMs) || 0);
        directStats.npcScanMsMax = Math.max(directStats.npcScanMsMax, Number(message.npcScanMs) || 0);
        directStats.npcFCmoved += Number(message.rowsMovedByFC) || 0;
        directStats.npcAdds += Number(message.npcAdds) || 0;
        directStats.npcTrainMsMax = Math.max(directStats.npcTrainMsMax, Number(message.npcTrainMs) || 0);
        directStats.npcGapMs += Number(message.npcGapMs) || 0;
        directStats.npcLookupMsMax = Math.max(directStats.npcLookupMsMax, Number(message.npcLookupMs) || 0);
        // R0b: the FINAL txn's largest class, from the worker's plan (string; the last batch wins).
        if (typeof message.npcFinalTopClass === "string") directStats.npcFinalTopClass = message.npcFinalTopClass;
        directStats.npcClosures += Number(message.npcClosures) || 0;
        directStats.npcBigClosures += Number(message.npcBigClosures) || 0;
        directStats.npcLooseClosureRows += Number(message.npcLooseClosureRows) || 0;
        directStats.npcScanIds = Math.max(directStats.npcScanIds, Number(message.npcScanIds) || 0);
        directStats.npcMemberReads += Number(message.npcMemberReads) || 0;
        directStats.npcMemberReadMsMax = Math.max(directStats.npcMemberReadMsMax, Number(message.npcMemberReadMs) || 0);
        directStats.npcFlightMapWarmMs = Math.max(directStats.npcFlightMapWarmMs, Number(message.npcFlightMapWarmMs) || 0);
        directStats.npcFlightMapFlights = Math.max(directStats.npcFlightMapFlights, Number(message.npcFlightMapFlights) || 0);
        directStats.npcFlightMapMisses += Number(message.npcFlightMapMisses) || 0;
        // F3 W2: the small fences this npc train let through at its own chunk boundaries.
        directStats.npcSmallJumps += Number(message.npcSmallJumps) || 0;
      }
      if (Number(message.busyRetries) > 0) {
        directStats.busyRetries += Number(message.busyRetries);
        directStats.busyRetryBatches += 1;
        directStats.busyWaitMs += Number(message.busyWaitMs) || 0;
        noteBusyLine("retry", message.table, busyRetryLog.describeBusyRetry({ table: message.table, seq: message.seq, retries: message.busyRetries,
          waitedMs: message.busyWaitMs || 0, budgetMs: DIRECT_BUSY_RETRY_BUDGET_MS, applyMs: message.applyMs || 0 }));
      }
      const stall = busyRetryLog.describeCommitStall({ table: message.table, seq: message.seq, applyMs: message.applyMs });
      if (stall) noteBusyLine("stall", message.table, stall);
      finishDirect(message.seq);
      return;
    }
    if (message.type === "npc-plan-fallback") {
      // R37 R-1(b): countable evidence that the npc planner could not classify (the worker already WARNed). The boot must
      // show npcPlanFallbacks 0; a non-zero count means the chunking silently did not happen for that batch.
      directStats.npcPlanFallbacks += 1;
      return;
    }
    if (message.type === "npc-plain") {
      // 93 F3: every npc batch that took a plain path is counted by route (nothing-chunkable / one-chunk / overCap), so
      // the two routes that used to be silent are observable in getDirectStats() even when the batch is under the caps.
      directStats.npcPlainBatches += 1;
      directStats.npcPlainRows += Number(message.rows) || 0;
      directStats.npcPlainBytes += Number(message.bytes) || 0;
      if (message.overCaps === true) directStats.npcPlainOverCapBatches += 1;
      if (message.route === "nothing-chunkable") directStats.npcPlainNothingChunkable += 1;
      else if (message.route === "one-chunk") directStats.npcPlainOneChunk += 1;
      else if (message.route === "overCap") directStats.npcPlainOverCap += 1;
      else if (message.route === "fallback") directStats.npcPlainFallback += 1;
      return;
    }
    if (message.type === "npc-slow-txn") {
      // 93 V3: every npc txn over 1 s (the worker also WARNs once, always on), with its path, so a slow save is
      // attributable in getDirectStats() even when the disk diagnostics are off.
      directStats.npcSlowTxns += 1;
      directStats.npcSlowLastPath = typeof message.path === "string" ? message.path : null;
      directStats.npcSlowLastMs = Number(message.ms) || 0;
      return;
    }
    if (message.type === "direct-error") {
      consumeQueuedFailureSignal(targetState);
      failDirect(targetState, message.seq, message.error);
      return;
    }
    if (message.type === "write-complete") {
      const operation = findPendingOperation(targetState, message);
      if (operation) {
        try {
          acknowledgeAppliedOperation(targetState, operation);
        } catch (error) {
          recordFailure(
            targetState,
            operation,
            "persistence worker acknowledgment failed: " +
              errorMessage(error, "unknown journal acknowledgment error"),
            "acknowledgment-error",
            true,
          );
        }
      }
      return;
    }
    if (message.type === "rejected-rows") {
      sqliteStore.reportRejectedRows(message.rows);
      return;
    }
    if (message.type === "deferred-ack-error") {
      invokeErrorCallback(targetState, message.table, message.error, null);
      return;
    }
    if (message.type === "deferred-ack-complete") {
      onDeferredCleanup?.(message.table, message.operationId);
      return;
    }
    if (message.type === "error") {
      // The production worker increments this shared diagnostic exactly once
      // before every error message. Consume it even when the ID is stale; exact
      // pending-state mutation remains gated by findPendingOperation below.
      consumeQueuedFailureSignal(targetState);
      const operation = findPendingOperation(targetState, message);
      const messageText = errorMessage(
        message.error,
        "persistence worker write failed without an error message",
      );
      if (operation) {
        recordFailure(
          targetState,
          operation,
          messageText,
          "write-error",
          true,
        );
      } else {
        // Even a malformed/unmatched write error remains observable.
        invokeErrorCallback(targetState, message.table || null, messageText, null);
      }
      return;
    }
    if (message.type === "lease-stats") {
      // L3 (W15 sec 19): the worker's lease counters (renewOk, renewBusySkipped, inTxnRefreshes, retries, lastRenewOkAtMs, maxRenewGapMs), by role, in getDirectStats().lease.
      if (message.stats && typeof message.stats === "object") leaseStatsByRole[String(message.ownerRole || "unknown")] = { ...message.stats };
      return;
    }
    if (message.type === "owner-error") {
      const error = new Error(errorMessage(
        message.error,
        "persistence owner lease keeper failed",
      ));
      error.code = message.code || "PERSISTENCE_OWNER_LEASE_LOST";
      if (message.ownerRole) error.ownerRole = message.ownerRole;
      if (Number.isSafeInteger(message.ownerEpoch)) {
        error.ownerEpoch = message.ownerEpoch;
      }
      if (Number.isSafeInteger(message.leaseExpiresAt)) {
        error.leaseExpiresAt = message.leaseExpiresAt;
      }
      recordOwnerLeaseFailure(targetState, error, error.code);
      return;
    }
    if (message.type === "owner-recovered") {
      // The keeper missed a renewal window but the owner row still names us, so
      // the role was never in doubt -- only the write lock was. Worth a warning
      // because it means storage is slow enough to threaten the lease, and worth
      // not being an error because nothing was lost.
      if (Number.isSafeInteger(message.leaseExpiresAt) && ownerFence) {
        ownerFence = copyOwnerFence({
          ...ownerFence,
          leaseExpiresAt: message.leaseExpiresAt,
        });
      }
      invokeOwnerRecoveredCallback(targetState, message);
      return;
    }
    if (message.type === "closed") {
      targetState.closeAcknowledged = true;
      if (message.error !== undefined && message.error !== null) {
        targetState.closeError = errorMessage(
          message.error,
          "persistence worker close failed without an error message",
        );
      }
    }
  }

  function attachWorkerListeners(targetState) {
    const current = targetState.worker;
    current.on("message", (message) => {
      handleWorkerMessage(targetState, message);
    });
    current.on("messageerror", (error) => {
      const message = errorMessage(
        error,
        "persistence worker message could not be deserialized",
      );
      targetState.messageError = targetState.messageError || message;
      failPendingWrites(targetState, message, "message-error", false);
      invokeErrorCallback(targetState, null, message, null);
      if (ownerLeaseConfiguration && !targetState.shuttingDown) {
        recordOwnerLeaseFailure(
          targetState,
          message,
          "PERSISTENCE_OWNER_KEEPER_MESSAGE_FAILED",
        );
      }
    });
    current.on("error", (error) => {
      const message =
        "persistence worker crashed: " +
        errorMessage(error, "unknown worker error");
      targetState.workerError = targetState.workerError || message;
      failPendingWrites(targetState, message, "worker-error", false);
      // Preserve the existing null-table signal: the caller must conservatively
      // recover every loaded SQLite table after a worker-level crash.
      invokeErrorCallback(targetState, null, message, null);
      if (ownerLeaseConfiguration && !targetState.shuttingDown) {
        recordOwnerLeaseFailure(
          targetState,
          message,
          "PERSISTENCE_OWNER_KEEPER_CRASHED",
        );
      }
    });
    current.on("exit", (code) => {
      targetState.exited = true;
      targetState.exitCode = code;
      recoveredDbPaths.delete(targetState.dbPath);
      settleDirect(targetState);
      for (const seq of [...directPending.keys()]) {
        failDirect(targetState, seq, "persistence worker exited before reporting direct write completion");
      }
      if (targetState.pendingOperationIds.size > 0) {
        failPendingWrites(
          targetState,
          "persistence worker exited before reporting write completion",
          "worker-exit",
          true,
        );
      }
      if (
        code !== 0 &&
        !targetState.workerError &&
        !targetState.terminationRequested
      ) {
        invokeErrorCallback(
          targetState,
          null,
          "persistence worker exited with code " + code,
          null,
        );
      }
      if (ownerLeaseConfiguration && !targetState.shuttingDown) {
        recordOwnerLeaseFailure(
          targetState,
          `persistence owner lease keeper exited with code ${code}`,
          "PERSISTENCE_OWNER_KEEPER_EXITED",
        );
      }
    });
  }

  function ensureWorker(dbPath) {
    if (state && !state.exited) {
      if (state.shuttingDown) {
        const error = new Error("persistence worker shutdown is in progress");
        error.code = "PERSISTENCE_WORKER_SHUTTING_DOWN";
        throw error;
      }
      if (state.dbPath !== dbPath) {
        const error = new Error(
          "persistence worker cannot switch databases while active",
        );
        error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
        throw error;
      }
      return state;
    }

    const acquiredOwnerFence = ensureOwner(dbPath);
    const sharedBuffer = new SharedArrayBuffer(
      Int32Array.BYTES_PER_ELEMENT * SHARED_COUNTER_SLOTS,
    );
    const counters = new Int32Array(sharedBuffer);
    const ownerLeaseBuffer = new SharedArrayBuffer(
      BigInt64Array.BYTES_PER_ELEMENT * OWNER_LEASE_EXPIRY_SLOTS,
    );
    const ownerLeaseExpiresAt = new BigInt64Array(ownerLeaseBuffer);
    const ownerRenewalBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const directBuffer = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * DIRECT_SLOTS);
    const nextState = {
      worker: null,
      counters,
      ownerLeaseExpiresAt,
      ownerRenewalControl: new Int32Array(ownerRenewalBuffer),
      directState: new BigInt64Array(directBuffer),
      dbPath,
      pendingOperationIds: new Set(),
      closeRequested: false,
      closeAcknowledged: false,
      closeError: null,
      workerError: null,
      messageError: null,
      callbackError: null,
      exited: false,
      exitCode: null,
      exitTimedOut: false,
      terminationRequested: false,
      shuttingDown: false,
      shutdownPromise: null,
    };
    nextState.callbackError = controllerCallbackError;
    nextState.memorySlab = workerMemoryProbe.createSlab();
    nextState.worker = createWorker(workerPath, {
      workerData: {
        dbPath,
        sharedBuffer,
        ownerLeaseBuffer,
        ownerRenewalBuffer,
        directBusyRetryBudgetMs: DIRECT_BUSY_RETRY_BUDGET_MS,
        // FIX-2 (R32 F2-1/F2-3): the writer gap is the WORLD worker's; EVEJS_DIRECT_WRITER_GAP_MS (default 120, 0 = off), ..._GAP_AFTER_MS (default 500).
        directWriterGapMs: process.env.EVEJS_GAMESTORE_OWNER_ROLE === "world" ? envNonNegative("EVEJS_DIRECT_WRITER_GAP_MS", 120) : 0,
        directWriterGapAfterMs: envNonNegative("EVEJS_DIRECT_WRITER_GAP_AFTER_MS", 500),
        directChunkTables: chunkTablesFromEnv(),
        directChunkNpcClasses: npcChunkClassesFromEnv(),
        directChunkNpcClosures: npcClosuresFromEnv(),
        directDiagKeyClasses: process.env.EVEJS_DELETE_KEY_CLASSES === "1",
        directJumpTables: DIRECT_JUMP_TABLES.slice(),
        // F3 W2 (go1q 77b): the small-fence flag path and the npc-boundary jump have their own switches (see SMALL_JUMP_TABLES).
        directJumpSmall: jumpSwitchOn("EVEJS_DIRECT_JUMP_SMALL"),
        directJumpNpc: jumpSwitchOn("EVEJS_DIRECT_JUMP_NPC"),
        // 93 P2: the shared fold gate this worker raises while its direct lane has work (foldGate.js; the WAL
        // checkpointer of the same dbPath reads it).
        foldGateBuffer: foldGateFor(dbPath).buffer,
        // 93 P2 (BIGSAVE-DESIGN B + review F8, owner order F3+P2): 256 KB / 8 rows per chunk txn, down from 1 MB / 32.
        // Every chunk touches existing keys only (adds/deletes/manifests stay in the FINAL txn), so the caps bound a
        // chunk's node churn without touching the durability contract; the FINAL is bounded at the source (P1', later).
        directChunkMaxBytes: envNonNegative("EVEJS_DIRECT_CHUNK_MAX_BYTES", 262144),
        directChunkMaxRows: envNonNegative("EVEJS_DIRECT_CHUNK_MAX_ROWS", 8),
        // R38 06:03 B-1: the byte budget of a chunk that carries whole closures (a closure bigger goes alone, counted).
        directChunkNpcClosureBytes: envNonNegative("EVEJS_DIRECT_CHUNK_NPC_CLOSURE_BYTES", 262144),
        // W15 sec 19 L1b: the retry delay after a busy lease renewal (0 = off) and its short busy wait.
        testLeaseBusyMs: process.env.EVEJS_TEST_STORE_ISOLATED === "1" ? envNonNegative("EVEJS_TEST_LEASE_BUSY_MS", 0) : 0, // attested isolated store only (R35 C4)
        ownerRenewRetryMs: envNonNegative("EVEJS_OWNER_RENEW_RETRY_MS", 2000),
        ownerRenewRetryBusyMs: envNonNegative("EVEJS_OWNER_RENEW_RETRY_BUSY_MS", 1000),
        directBuffer,
        memoryProbeSlab: nextState.memorySlab,
        ownerFence: copyOwnerFence(acquiredOwnerFence),
        ownerLease: ownerLeaseConfiguration
          ? { ...ownerLeaseConfiguration }
          : null,
      },
    });
    state = nextState;
    publishSharedOwnerLease(
      nextState,
      acquiredOwnerFence && acquiredOwnerFence.leaseExpiresAt,
    );
    attachWorkerListeners(nextState);
    if (typeof nextState.worker.unref === "function") {
      nextState.worker.unref();
    }
    return nextState;
  }

  // ── Direct lane (b22 A2 step 3) ─────────────────────────────────────
  // The main thread diffs and posts; the worker commits journal + apply in one
  // transaction, in submission order, for every table (one FIFO). Callers learn
  // durability from the acknowledgment callback, or by waiting on their own seq.
  function onDirectAcknowledged(callback) { onDirectAckCallback = callback; }
  function onDirectFailed(callback) { onDirectFailCallback = callback; }

  function writeAfterClose(what) {
    const error = new Error(`persistence ${what} after close: the store has been shut down`);
    error.code = "PERSISTENCE_WRITE_AFTER_CLOSE";
    try {
      require("../utils/logger").error(`[DATABASE] ${error.message}\n${error.stack}`);
    } catch (logError) { /* the throw below is the contract */ }
    return error;
  }

  function directBacklog() {
    return { ops: directPending.size, bytes: directBytes };
  }

  // F3 C2 (go1q 77b): the main-thread jumpable gate reads this at post: if ANY batch of a player-cycle table still waits for its
  // ack/failure, a new fence must not jump past it (the completed write must never outrun its own depletion/grant/intent).
  function hasPendingDirectOn(tables) {
    const wanted = tables instanceof Set ? tables : new Set(tables || []);
    for (const op of directPending.values()) {
      if (wanted.has(op.table)) return true;
    }
    return false;
  }

  // Backpressure: the caller keeps the rows dirty instead of queueing more.
  function directSaturated() {
    return directPending.size >= DIRECT_BACKLOG_MAX_OPS || directBytes >= DIRECT_BACKLOG_MAX_BYTES;
  }

  function submitDirect(dbPath, table, upserts, deletes, options = {}) {
    assertControllerDatabase(dbPath);
    if (closedByShutdown) throw writeAfterClose("write");
    if (state && state.shuttingDown) {
      const error = new Error("persistence worker shutdown is in progress");
      error.code = "PERSISTENCE_WORKER_SHUTTING_DOWN";
      throw error;
    }
    const normalizedTable = String(table);
    const rows = copyUpserts(upserts);
    const gone = copyDeletes(deletes);
    const targetState = ensureWorker(dbPath);
    const seq = ++nextDirectSeq;
    let bytes = 0;
    for (const [key, json] of rows) bytes += key.length + json.length;
    const op = { seq, table: normalizedTable, upserts: rows, deletes: gone, bytes, workerState: targetState,
      submittedAtMs: performance.now() };
    directPending.set(seq, op);
    directBytes += bytes;
    if (directPending.size > saveQueueWindow.peakOps) saveQueueWindow.peakOps = directPending.size;
    if (directBytes > saveQueueWindow.peakBytes) saveQueueWindow.peakBytes = directBytes;
    directStats.submitted += 1;
    directOpsByTable[normalizedTable] = (directOpsByTable[normalizedTable] || 0) + 1;
    targetState.pendingOperationIds.add(`d${seq}`);
    Atomics.add(targetState.counters, PENDING_WRITE_INDEX, 1);
    try {
      // F3 C2: the flag rides in its own message field; the worker honours it only as the plain task (see the worker's jumpWaitedBatch).
      targetState.worker.postMessage({ type: "write-direct", seq, table: normalizedTable, upserts: rows, deletes: gone,
        ...(options.jumpable === true && jumpSwitchOn("EVEJS_DIRECT_JUMP_SMALL") ? { jumpable: true } : {}) });
    } catch (error) {
      Atomics.sub(targetState.counters, PENDING_WRITE_INDEX, 1);
      Atomics.notify(targetState.counters, PENDING_WRITE_INDEX);
      directPending.delete(seq);
      directBytes -= bytes;
      targetState.pendingOperationIds.delete(`d${seq}`);
      const postError = new Error("persistence worker direct write could not be posted: " +
        errorMessage(error, "unknown postMessage error"));
      postError.code = "PERSISTENCE_WORKER_POST_FAILED";
      throw postError;
    }
    return { seq, operationId: seq, table: normalizedTable, bytes };
  }

  function noteFenceGaveUp(seq, caller = "untagged") {
    const op = directPending.get(seq);
    if (!op || fenceGaveUp.has(seq)) return false;
    const rec = { table: op.table, atMs: performance.now(), caller, timer: null };
    rec.timer = setTimeout(() => {
      rec.timer = null;
      if (!directPending.has(seq)) return;
      try {
        const role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "world";
        require("../utils/logger").error(`[GameStore] role=${role} pid=${process.pid} save for ${op.table} still not durable ` +
          `${Math.round((performance.now() - rec.atMs) / 1000)} s after its fence gave up (operation ${seq}` +
          `${caller === "untagged" ? "" : `, caller=${caller}`}; ${describeSaveQueue(saveQueueNow())})`);
      } catch (logError) { /* diagnostics only */ }
    }, fenceStuckMs);
    if (rec.timer && typeof rec.timer.unref === "function") rec.timer.unref();
    fenceGaveUp.set(seq, rec);
    return true;
  }

  function releaseDirect(seq) {
    const op = directPending.get(seq);
    if (!op) return null;
    directPending.delete(seq);
    directBytes -= op.bytes;
    if (op.workerState) op.workerState.pendingOperationIds.delete(`d${seq}`);
    const gaveUp = fenceGaveUp.get(seq);
    if (gaveUp) { fenceGaveUp.delete(seq); if (gaveUp.timer) clearTimeout(gaveUp.timer); op.fenceGaveUp = gaveUp; }
    return op;
  }

  function finishDirect(seq) {
    const op = releaseDirect(seq);
    if (!op) return false;
    directStats.acknowledged += 1;
    if (op.fenceGaveUp) {
      // The batch whose fence gave up has committed: the slow save was healthy. One LOG line a minute per table.
      const nowMs = Date.now();
      if (nowMs - (fenceCommittedLogAt.get(op.table) || 0) >= 60000) {
        fenceCommittedLogAt.set(op.table, nowMs);
        try {
          const role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "world";
          require("../utils/logger").writeServerLog("LOG", `[GameStore] role=${role} pid=${process.pid} pending save for ${op.table} ` +
            `committed ${Math.round(performance.now() - op.fenceGaveUp.atMs)} ms after its fence gave up (operation ${seq})`);
        } catch (logError) { /* diagnostics only */ }
      }
    }
    const ackMs = performance.now() - op.submittedAtMs;
    saveQueueWindow.acks += 1;
    saveQueueWindow.ackMsTotal += ackMs;
    if (ackMs > saveQueueWindow.ackMsMax) saveQueueWindow.ackMsMax = ackMs;
    windowTable(op.table).bytes += Number(op.bytes) || 0;
    if (onDirectAckCallback) {
      onDirectAckCallback({ operationId: op.seq, table: op.table, upserts: op.upserts, deletes: op.deletes });
    }
    return true;
  }

  function failDirect(targetState, seq, rawError) {
    const op = releaseDirect(seq);
    if (!op) return false;
    directStats.failed += 1;
    const message = errorMessage(rawError, "persistence worker direct write failed");
    if (onDirectFailCallback) {
      // X2 (R34 21:58 B1): a chunked batch that failed at chunk k > 1 HAS committed chunks 1..k-1. The batch may be partly on disk: a table
      // the world worker chunks is reported as mayBePartial so the main thread re-sends every key of it, whatever its baseline says.
      // R1 n1: an npc batch is chunked by its own classifier when the allowlist is on, so a failure at chunk k > 1 can leave
      // committed chunks too (same B1 form: report mayBePartial so the main thread re-sends every key of the batch).
      onDirectFailCallback({ operationId: op.seq, table: op.table, upserts: op.upserts, deletes: op.deletes, error: message,
        mayBePartial: chunkTablesFromEnv().includes(op.table) || (op.table === NPC_TABLE_NAME && npcChunkingEnabled()) });
    } else {
      invokeErrorCallback(targetState, op.table, message, null);
    }
    // Once nothing from before the failure is left to answer, let the worker accept
    // new batches again. Later batches already posted fail fast behind the block.
    if (directPending.size === 0 && targetState && !targetState.exited) {
      // b24: the failed seq this reset clears. The worker clears the shared slot only when it
      // processes the reset, so until then a waiter would read this stale value; waitDirect
      // ignores it (a new failure after the reset always has a higher seq). Recorded only once
      // the reset was actually posted: a lost reset leaves the old failure in force.
      const clears = targetState.directState ? Number(Atomics.load(targetState.directState, DIRECT_FAILED_SLOT)) : 0;
      try {
        targetState.worker.postMessage({ type: "direct-reset" });
        if (clears > (targetState.directResetFailedSeq || 0)) targetState.directResetFailedSeq = clears;
      } catch (error) { /* exited */ }
    }
    return true;
  }

  // Resolve everything the worker has already committed, without the event loop:
  // used by synchronous waiters, which cannot receive messages while blocked.
  function settleDirect(targetState) {
    if (!targetState || !targetState.directState) return;
    const completed = Number(Atomics.load(targetState.directState, DIRECT_COMPLETED_SLOT));
    for (const seq of [...directPending.keys()]) {
      if (seq <= completed) finishDirect(seq);
    }
  }

  // Block (the caller is a synchronous durability fence) until this seq is
  // committed, or fail every pending batch from the first failure on.
  function waitDirect(seq, timeoutMs = SYNC_WAIT_DEADLINE_MS, caller = "untagged") {
    const pendingOp = directPending.get(seq);
    if (!pendingOp) return { durable: true };
    const targetState = state;
    if (!targetState) return { durable: false, error: "persistence worker is not running" };
    const waitTable = pendingOp.table;
    const waitedFor = waitedBatchAtStart(pendingOp);
    const startedAt = performance.now();
    const result = mainThreadBlockLedger.measure("persistence.waitDirect", waitTable, () => {
      const deadline = Date.now() + timeoutValue(timeoutMs, SYNC_WAIT_DEADLINE_MS);
      const ds = targetState.directState;
      // FIX-2: raise the shared waiter flag (DIRECT_WAITERS_SLOT = 4; written inline: tests extract this function alone, so it names no other helper)
      const flagged = ds.length > 4;
      if (flagged) Atomics.add(ds, 4, 1n);
      // X2: name the seq waited on (slot 5) so the worker can run it at a chunk boundary; cleared in the finally. One game thread = one waiter.
      const named = ds.length > 6;
      if (named) Atomics.store(ds, 5, BigInt(seq));
      try {
      while (true) {
        // #430: read the event counter BEFORE the slots. A commit that lands between the slot
        // reads and the wait then changes the counter, so Atomics.wait returns at once; read
        // after, the waiter slept on the new value until the next batch or the deadline.
        const event = Atomics.load(ds, DIRECT_EVENT_SLOT);
        const completed = Number(Atomics.load(ds, DIRECT_COMPLETED_SLOT));
        const failed = Number(Atomics.load(ds, DIRECT_FAILED_SLOT));
        if (completed >= seq) { settleDirect(targetState); return { durable: true }; }
        // X2: this batch jumped a chunked batch and committed; slot 0 stayed behind the batches ahead of it
        if (named && Number(Atomics.load(ds, 6)) === seq) { finishDirect(seq); return { durable: true }; }
        // b24: a failure a posted reset already cleared is stale, even if the worker has not
        // processed the reset yet; keep waiting for this seq's own completion or a new failure.
        if (failed !== 0 && failed <= seq && failed > (targetState.directResetFailedSeq || 0)) {
          settleDirect(targetState);
          const busy = Atomics.load(ds, DIRECT_FAILED_BUSY_SLOT) !== 0n;
          const error = "persistence worker direct write failed or was blocked behind failed batch " + failed;
          for (const pendingSeq of [...directPending.keys()]) {
            if (pendingSeq >= failed) failDirect(targetState, pendingSeq, error);
          }
          return { durable: false, error, busy };
        }
        // F3 C4/R6b (go1q 77b): this batch is queued BEFORE the failed one, so the worker's strict order will never run it
        // (every apply behind the failure is blocked and a reset needs this batch released). Answer now instead of sleeping
        // to the 5 s deadline - the pre-existing W1 lag, made reachable by a jumped failure. Idempotent rows: a false release
        // only re-dirties rows the next flush sends again.
        if (failed !== 0 && failed > seq && failed > (targetState.directResetFailedSeq || 0)) {
          const busy = Atomics.load(ds, DIRECT_FAILED_BUSY_SLOT) !== 0n;
          const error = "persistence worker direct write " + seq + " is blocked behind failed batch " + failed;
          settleDirect(targetState);
          for (const pendingSeq of [...directPending.keys()]) {
            failDirect(targetState, pendingSeq, error);
          }
          return { durable: false, error, busy };
        }
        if (targetState.exited) return { durable: false, error: "persistence worker exited" };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { durable: false, timedOut: true, error: "persistence worker direct wait timed out" };
        Atomics.wait(ds, DIRECT_EVENT_SLOT, event, remaining);
      }
      } finally { if (named) Atomics.store(ds, 5, 0n); if (flagged) Atomics.sub(ds, 4, 1n); }
    });
    const waitedMs = performance.now() - startedAt;
    // Context phase "waitDirect:<table>" (the ledger's outer entry only names the fence that
    // contains this wait, e.g. gameStore.flushTableSync:<table>).
    mainThreadBlockLedger.recordPhase("waitDirect", caller === "untagged" ? waitTable : `${waitTable}:${caller}`, startedAt, waitedMs);
    warnSlowWait(waitTable, waitedMs, result, caller, waitedFor);
    return result;
  }

  // b24: the scheduler and wallet helper processes run their own store; their
  // fences never hold the game thread, so the warning must not say they do.
  function blockedThreadName() {
    const role = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
    return role === "scheduler" || role === "wallet"
      ? `the ${role} helper process (not the game thread)` : "the game thread";
  }

  // #430: what a sync fence waits behind, read when the wait STARTS. The queue readout below is read
  // when it ends, after the batches it waited for have left (owner b29: 'queue 0 batches' on 5 s waits).
  // The FIFO ahead is capped (8 ops), so this walk is short.
  function waitedBatchAtStart(op) {
    // Numbers only: the text is built in warnSlowWait, for the rare wait that warns (R14).
    let ahead = 0, aheadBytes = 0, oldestMs = 0;
    const now = performance.now();
    for (const other of directPending.values()) {
      if (other.seq >= op.seq) break;
      if (ahead === 0) oldestMs = now - other.submittedAtMs;
      ahead++; aheadBytes += other.bytes;
    }
    return { table: op.table, rows: op.upserts.length + op.deletes.length, bytes: op.bytes, ahead, aheadBytes, oldestMs };
  }

  function describeWaitedBatch(at) {
    return `waited for ${at.table} ${at.rows} rows/${(at.bytes / 1048576).toFixed(1)} MB, ` +
      `${at.ahead} batch(es) ahead${at.ahead ? ` (${(at.aheadBytes / 1048576).toFixed(1)} MB, oldest ${Math.round(at.oldestMs)} ms)` : ""}`;
  }

  function describeSaveQueue(queue) {
    return `queue ${queue.depth} batches/${(queue.bytes / 1048576).toFixed(1)} MB, oldest ${Math.round(queue.oldestAgeMs)} ms`;
  }

  // Perf C3: a sync fence that kept the game thread waiting > 500 ms says so, naming the table,
  // at most once a minute per table.
  function warnSlowWait(table, elapsedMs, result, caller = "untagged", waitedFor = null) {
    if (elapsedMs <= SLOW_WAIT_WARN_MS) return;
    const count = (slowWaitCounts.get(table) || 0) + 1;
    slowWaitCounts.set(table, count);
    const now = Date.now();
    // R32 (strict-bar blind spot): a wait of >= 1,000 ms is a game-thread fence of the strict bar and is ALWAYS logged (the 60 s throttle applies only below
    // it: it hid a 1,438 ms fence). The 1000 is inline: tests extract this function alone.
    if (elapsedMs < 1000 && now - (slowWaitWarnedAt.get(table) || 0) < SLOW_WAIT_WARN_EVERY_MS) return;
    slowWaitWarnedAt.set(table, now);
    try {
      require("../utils/logger").warn(
        `[DATABASE] sync fence on ${table} blocked ${blockedThreadName()} ${Math.round(elapsedMs)} ms waiting for the persistence worker` +
        `${result && result.timedOut ? " (gave up: the batch stays queued and commits later)" : ""}${caller === "untagged" ? "" : `; caller=${caller}`}; count=${count}` +
        `${waitedFor ? `; ${describeWaitedBatch(waitedFor)}` : ""}; ${describeSaveQueue(saveQueueNow())}`);
      slowWaitCounts.set(table, 0);
    } catch (logError) { /* diagnostics only */ }
  }

  // A same-process restart (tests, tools) reopens the lane explicitly. A store whose
  // shutdown has begun never does: that is the late write #388 is about.
  function reopenWrites() { closedByShutdown = false; }

  function newSaveQueueWindow() {
    return { acks: 0, ackMsTotal: 0, ackMsMax: 0, commits: 0, commitMsTotal: 0, commitMsMax: 0, peakOps: 0, peakBytes: 0,
      byTable: new Map() };
  }

  // b31 save-fence P5: the same window split per table, so a 10k readout says whose
  // batches are big (MB at ack) and slow (the worker's commit ms per batch).
  function windowTable(table) {
    const name = String(table || "unknown");
    let row = saveQueueWindow.byTable.get(name);
    if (!row) saveQueueWindow.byTable.set(name, row = { batches: 0, bytes: 0, commitMsTotal: 0, commitMsMax: 0 });
    return row;
  }

  // Loud, but never a flood: one line per (kind, table) per second; lines dropped in between are COUNTED and the next line says how many
  // (the counters keep the totals; G3b reads slow saves per table from the save-queue window, not from line counts).
  const busyThrottle = busyRetryLog.createLineThrottle();
  function noteBusyLine(kind, table, text) {
    const line = busyThrottle(kind, table, text);
    if (line === null) return;
    try { require("../utils/logger").warn(line); } catch { /* logging must never fail a commit ack */ }
  }

  function noteDirectCommit(applyMs, table) {
    const ms = Number(applyMs);
    if (!Number.isFinite(ms) || ms < 0) return;
    saveQueueWindow.commits += 1;
    saveQueueWindow.commitMsTotal += ms;
    if (ms > saveQueueWindow.commitMsMax) saveQueueWindow.commitMsMax = ms;
    const row = windowTable(table);
    row.batches += 1;
    row.commitMsTotal += ms;
    if (ms > row.commitMsMax) row.commitMsMax = ms;
  }

  const roundMs = value => Math.round(value * 10) / 10;

  // What is waiting for the persistence worker right now: batches, bytes, and
  // the age of the oldest (Map order is submission order, so that is one read).
  function saveQueueNow() {
    let oldestAgeMs = 0;
    for (const op of directPending.values()) {
      oldestAgeMs = roundMs(Math.max(0, performance.now() - op.submittedAtMs));
      break;
    }
    return { depth: directPending.size + pendingWrites.size, bytes: directBytes, oldestAgeMs };
  }

  // b24: one readout per runtime-performance window, then reset. depth/bytes/
  // oldestAgeMs are the queue at capture; peak* the most it held in the window;
  // ackMs is submit-to-acknowledgement (queue wait + commit), commitMs the
  // worker's own transaction time per batch.
  function takeSaveQueueWindow() {
    const window = saveQueueWindow;
    saveQueueWindow = newSaveQueueWindow();
    const now = saveQueueNow();
    return {
      ...now,
      peakDepth: Math.max(window.peakOps, now.depth),
      peakBytes: Math.max(window.peakBytes, now.bytes),
      acks: window.acks,
      ackMsAvg: window.acks ? roundMs(window.ackMsTotal / window.acks) : 0,
      ackMsMax: roundMs(window.ackMsMax),
      commits: window.commits,
      commitMsAvg: window.commits ? roundMs(window.commitMsTotal / window.commits) : 0,
      commitMsMax: roundMs(window.commitMsMax),
      byTable: Object.fromEntries([...window.byTable].filter(([, row]) => row.batches > 0).map(([name, row]) => [name, {
        batches: row.batches,
        mb: Math.round(row.bytes / 1048576 * 1000) / 1000,
        commitMsAvg: roundMs(row.commitMsTotal / row.batches),
        commitMsMax: roundMs(row.commitMsMax),
      }])),
    };
  }

  const leaseStatsByRole = {};
  function getDirectStats() {
    return { ...directStats, lease: Object.fromEntries(Object.entries(leaseStatsByRole).map(([role, stats]) => [role, { ...stats }])), opsByTable: { ...directOpsByTable }, backlogOps: directPending.size, backlogBytes: directBytes, closed: closedByShutdown };
  }

  function isEnabled() {
    return PRODUCTION_OWNER || process.env.EVEJS_PERSISTENCE_WORKER !== "0";
  }

  function isActive() {
    return Boolean(state && !state.exited);
  }

  // This worker owns a second better-sqlite3 connection and runs for the whole
  // process lifetime, so its isolate is the largest slice of RSS that the
  // main-thread memoryUsage() cannot see.
  function readWorkerMemory(nowMs) {
    if (!isActive()) {
      return { workerCount: 0, readings: [] };
    }
    const reading = workerMemoryProbe.readSlab(state.memorySlab, nowMs);
    return { workerCount: 1, readings: reading ? [reading] : [] };
  }

  // Register a callback invoked when a worker write fails. The callback remains
  // registered across shutdown/respawn; only an explicit onError(null) clears it.
  function onError(callback) {
    onErrorCallback = typeof callback === "function" ? callback : null;
  }

  // Lease-loss signals are separate from table-write errors because callers
  // must fence the entire authority, not just retry one durable operation.
  function onOwnerError(callback) {
    onOwnerErrorCallback = typeof callback === "function" ? callback : null;
  }

  // The counterpart to onOwnerError: the keeper missed a renewal but the owner
  // row still names us, so there is nothing to fence -- only slow storage to
  // report.
  function onOwnerRecovered(callback) {
    onOwnerRecoveredCallback = typeof callback === "function" ? callback : null;
  }

  function invokeOwnerRecoveredCallback(targetState, message) {
    if (!onOwnerRecoveredCallback) return;
    try {
      onOwnerRecoveredCallback({
        recovered: message.recovered === true,
        ownerRole: message.ownerRole || null,
        ownerEpoch: Number.isSafeInteger(message.ownerEpoch)
          ? message.ownerEpoch
          : null,
        leaseExpiresAt: Number.isSafeInteger(message.leaseExpiresAt)
          ? message.leaseExpiresAt
          : null,
        reason: message.error || null,
      });
    } catch (_) {
      // Reporting a recovery must never turn into a failure of its own.
    }
  }

  // Called only after the exact applied journal row has been durably deleted.
  function onAcknowledged(callback) {
    onAcknowledgedCallback =
      typeof callback === "function" ? callback : null;
  }

  // Recovery is delivered as one ordered array so a caller can rebuild or
  // reconcile all affected baselines as a single startup step.
  function onRecovered(callback) {
    onRecoveredCallback = typeof callback === "function" ? callback : null;
  }

  function registerPendingOperation(operation, dbPath) {
    const durable = copyOperation(operation);
    const existingById = pendingWrites.get(durable.operationId);
    if (existingById) {
      const error = new Error(
        `persistence operation ${durable.operationId} is already unresolved`,
      );
      error.code = "PERSISTENCE_OPERATION_PENDING";
      throw error;
    }
    const existingOperationId = pendingByTable.get(durable.table);
    if (existingOperationId !== undefined) {
      const error = new Error(
        `persistence table ${durable.table} already has unresolved operation ${existingOperationId}`,
      );
      error.code = "PERSISTENCE_TABLE_WRITE_PENDING";
      error.operationId = existingOperationId;
      error.table = durable.table;
      throw error;
    }
    const local = { ...durable, dbPath, workerState: null };
    pendingWrites.set(local.operationId, local);
    pendingByTable.set(local.table, local.operationId);
    return local;
  }

  function bindOperationToWorker(operation, targetState) {
    operation.workerState = targetState;
    targetState.pendingOperationIds.add(operation.operationId);
  }

  function assertControllerDatabase(dbPath) {
    if (state && !state.exited && state.dbPath !== dbPath) {
      const error = new Error(
        "persistence controller cannot switch databases while active",
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    for (const operation of pendingWrites.values()) {
      if (operation.dbPath !== dbPath) {
        const error = new Error(
          `unresolved persistence operation ${operation.operationId} belongs to a different database`,
        );
        error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
        throw error;
      }
    }
    for (const recoveryPath of pendingRecoveryCallbacks.keys()) {
      if (recoveryPath !== dbPath) {
        const error = new Error(
          "unreported persistence recovery belongs to a different database",
        );
        error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
        throw error;
      }
    }
  }

  function recover(dbPath) {
    assertControllerDatabase(dbPath);
    initializeJournal(dbPath);
    const newlyRecovered = callJournalMethod(
      "recoverPersistenceOperations",
      [],
      dbPath,
    )
      .map(copyOperation);
    recoveredDbPaths.add(dbPath);
    const recoveredById = new Map();
    for (const operation of [
      ...(pendingRecoveryCallbacks.get(dbPath) || []),
      ...newlyRecovered,
    ]) {
      const existing = recoveredById.get(operation.operationId);
      if (
        existing &&
        !operationMatchesBatch(
          existing,
          operation.table,
          operation.upserts,
          operation.deletes,
        )
      ) {
        const error = new Error(
          `conflicting recovered persistence operation ${operation.operationId}`,
        );
        error.code = "PERSISTENCE_OPERATION_MISMATCH";
        throw error;
      }
      recoveredById.set(operation.operationId, operation);
    }
    const recovered = [...recoveredById.values()].sort(
      (left, right) => left.operationId - right.operationId,
    );
    if (recovered.length > 0) {
      pendingRecoveryCallbacks.set(dbPath, recovered.map(copyOperation));
    }

    // Journal replay has committed, but the recovery boundary is not complete
    // until every required live-worker reconciliation notice has been posted
    // successfully and the consumer accepts this exact ordered recovery. Keep
    // the in-memory queue and table leases through both fallible phases so a
    // later recover() can retry notices idempotently and the callback without
    // an approximate diff.
    for (const operation of recovered) {
      const local = pendingWrites.get(operation.operationId);
      if (local) {
        notifyWorkerReconciled(local.workerState, operation);
      }
    }
    invokeRecoveredCallback(state, recovered);
    if (journalRetainsRecoveredOperations && recovered.length > 0) {
      callJournalMethod(
        "acknowledgeRecoveredPersistenceOperations",
        [recovered.map((operation) => operation.operationId)],
        dbPath,
      );
    }
    for (const operation of recovered) {
      const local = pendingWrites.get(operation.operationId);
      if (local && local.table === operation.table) {
        removePendingOperation(local);
      }
      failedWrites.delete(operation.operationId);
    }
    pendingRecoveryCallbacks.delete(dbPath);
    return recovered.map(copyOperation);
  }

  function ensureRecovered(dbPath) {
    if (
      recoveredDbPaths.has(dbPath) &&
      !pendingRecoveryCallbacks.has(dbPath)
    ) {
      return [];
    }
    return recover(dbPath);
  }

  function reconcileWrite(dbPath, operationId) {
    assertControllerDatabase(dbPath);
    const id = normalizeOperationId(operationId);
    const local = pendingWrites.get(id) || null;
    if (local && local.dbPath !== dbPath) {
      const error = new Error(
        `persistence operation ${id} belongs to a different database`,
      );
      error.code = "PERSISTENCE_WORKER_DATABASE_MISMATCH";
      throw error;
    }
    const stored = getJournalOperationStatus(dbPath, id);
    if (!stored) {
      if (!local) {
        return null;
      }
      if (local.acknowledgedOperation) {
        notifyWorkerReconciled(
          local.workerState,
          local.acknowledgedOperation,
        );
        return finishAcknowledgedOperation(
          local,
          local.acknowledgedOperation,
        );
      }
      const error = new Error(
        `persistence operation ${id} disappeared before reconciliation`,
      );
      error.code = "PERSISTENCE_OPERATION_NOT_FOUND";
      throw error;
    }
    const expectedTable = local ? local.table : stored.table;
    const reconciledValue = callJournalMethod(
      "reconcilePersistenceOperation",
      [id, expectedTable],
      dbPath,
    );
    if (!reconciledValue) {
      const error = new Error(
        `persistence operation ${id} disappeared during reconciliation`,
      );
      error.code = "PERSISTENCE_OPERATION_NOT_FOUND";
      throw error;
    }
    const reconciled = copyOperation(reconciledValue);

    const completed = reconciled;
    const targetState = local ? local.workerState : state;
    if (local) {
      // Save the exact completion before a fallible worker notice or consumer
      // callback. Either failure leaves the lease in place for an exact retry.
      local.acknowledgedOperation = copyOperation(completed);
      // Clear a live worker's failed-table barrier before invoking a consumer
      // callback that may throw. The controller lease remains held until that
      // callback succeeds, so no newer same-table write can cross the boundary.
      notifyWorkerReconciled(targetState, completed);
      finishAcknowledgedOperation(local, completed);
    } else {
      failedWrites.delete(id);
    }
    return copyOperation(completed);
  }

  function makeDrainResult(targetState, values = {}) {
    const attempted = Boolean(targetState);
    const pending = attempted
      ? Atomics.load(targetState.counters, PENDING_WRITE_INDEX)
      : 0;
    const writeErrorCount = attempted
      ? Atomics.load(targetState.counters, FAILED_WRITE_INDEX)
      : 0;
    const timedOut = values.timedOut === true;
    const workerExited = Boolean(targetState && targetState.exited);
    let error = values.error || null;
    if (!error && writeErrorCount > 0) {
      error =
        "persistence worker reported " +
        writeErrorCount +
        " failed write" +
        (writeErrorCount === 1 ? "" : "s");
    }
    return {
      attempted,
      drained: pending <= 0,
      pending: Math.max(0, pending),
      timedOut,
      writeErrorCount,
      workerExited,
      workerError: targetState ? targetState.workerError : null,
      error,
    };
  }

  /**
   * Block until the shared in-flight count reaches zero. A zero count means all
   * writes completed, not necessarily that they succeeded; writeErrorCount and
   * error make that distinction explicit.
   */
  function drain(timeoutMs = defaultDrainTimeoutMs, targetState = state) {
    // Reported to the block ledger because this is a literal stop of the main
    // thread, for up to DRAIN_TIMEOUT_MS. When it is nested inside a
    // flushTableSync the ledger keeps only the outer entry, so the two
    // instrumentation points cannot double-count each other.
    return mainThreadBlockLedger.measure("persistence.drain", null, () => {
      markSyncWaiter(targetState, 1);
      try { return drainBlocking(timeoutMs, targetState); } finally { markSyncWaiter(targetState, -1); }
    });
  }

  // FIX-2: tell the worker a synchronous fence is blocked on it (DIRECT_WAITERS_SLOT); numbers only, never throws.
  function markSyncWaiter(targetState, delta) {
    const ds = targetState && targetState.directState;
    if (ds && ds.length > DIRECT_WAITERS_SLOT) Atomics.add(ds, DIRECT_WAITERS_SLOT, BigInt(delta));
  }

  function drainBlocking(timeoutMs, targetState) {
    if (!targetState) {
      return makeDrainResult(null);
    }
    const waitTimeoutMs = timeoutValue(timeoutMs, defaultDrainTimeoutMs);
    const deadline = Date.now() + waitTimeoutMs;
    while (true) {
      const pending = Atomics.load(
        targetState.counters,
        PENDING_WRITE_INDEX,
      );
      if (pending <= 0) {
        return makeDrainResult(targetState);
      }
      if (targetState.exited) {
        return makeDrainResult(targetState, {
          error:
            "persistence worker exited with " +
            pending +
            " write" +
            (pending === 1 ? "" : "s") +
            " still pending",
        });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return makeDrainResult(targetState, {
          timedOut: true,
          error:
            "persistence worker drain timed out with " +
            pending +
            " write" +
            (pending === 1 ? "" : "s") +
            " still pending",
        });
      }
      Atomics.wait(
        targetState.counters,
        PENDING_WRITE_INDEX,
        pending,
        remaining,
      );
    }
  }

  // The worker opens its own connection as it starts. Anything that deletes the
  // database directory at process exit must wait for that open first: if it
  // fails while Node is tearing the worker down, better-sqlite3 aborts the
  // whole process instead of throwing.
  function waitForStartup(timeoutMs = defaultDrainTimeoutMs) {
    if (!state || state.exited) {
      return true;
    }
    const deadline = Date.now() + timeoutValue(timeoutMs, defaultDrainTimeoutMs);
    while (Atomics.load(state.counters, STARTED_INDEX) === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      Atomics.wait(state.counters, STARTED_INDEX, 0, remaining);
    }
    return true;
  }

  /**
   * Submit a durable write. The exact batch is journaled before postMessage.
   * A caller-supplied operationId must already identify that exact durable row.
   */
  function submitWrite(dbPath, table, upserts, deletes, submitOptions = {}) {
    assertControllerDatabase(dbPath);
    if (state && state.shuttingDown) {
      const error = new Error("persistence worker shutdown is in progress");
      error.code = "PERSISTENCE_WORKER_SHUTTING_DOWN";
      throw error;
    }
    if (pendingRecoveryCallbacks.has(dbPath)) {
      recover(dbPath);
    }
    const normalizedTable = String(table);
    const normalizedUpserts = copyUpserts(upserts);
    const normalizedDeletes = copyDeletes(deletes);
    const suppliedOperationId = submitOptions.operationId;

    if (suppliedOperationId === undefined || suppliedOperationId === null) {
      ensureRecovered(dbPath);
    }
    if (pendingByTable.has(normalizedTable)) {
      const existingOperationId = pendingByTable.get(normalizedTable);
      const error = new Error(
        `persistence table ${normalizedTable} already has unresolved operation ${existingOperationId}`,
      );
      error.code = "PERSISTENCE_TABLE_WRITE_PENDING";
      error.operationId = existingOperationId;
      error.table = normalizedTable;
      throw error;
    }

    initializeJournal(dbPath);
    let durableOperation;
    if (suppliedOperationId === undefined || suppliedOperationId === null) {
      durableOperation = copyOperation(
        callJournalMethod(
          "enqueuePersistenceOperation",
          [normalizedTable, normalizedUpserts, normalizedDeletes],
          dbPath,
        ),
      );
    } else {
      const operationId = normalizeOperationId(suppliedOperationId);
      durableOperation = getJournalOperationForBatch(
        dbPath,
        operationId,
        normalizedUpserts,
        normalizedDeletes,
        submitOptions.receipt,
      );
      if (!durableOperation) {
        const error = new Error(
          `pre-journaled persistence operation ${operationId} does not exist`,
        );
        error.code = "PERSISTENCE_OPERATION_NOT_FOUND";
        throw error;
      }
      recoveredDbPaths.add(dbPath);
    }

    if (
      durableOperation.batchMismatch === true ||
      !operationMatchesBatch(
        durableOperation,
        normalizedTable,
        normalizedUpserts,
        normalizedDeletes,
      )
    ) {
      const error = new Error(
        `persistence operation ${durableOperation.operationId} does not match the submitted batch`,
      );
      error.code = "PERSISTENCE_OPERATION_MISMATCH";
      throw error;
    }

    const operation = registerPendingOperation(durableOperation, dbPath);
    let targetState;
    try {
      targetState = ensureWorker(dbPath);
      bindOperationToWorker(operation, targetState);
    } catch (error) {
      const message =
        "persistence worker could not be started: " +
        errorMessage(error, "unknown worker creation error");
      recordFailure(null, operation, message, "worker-create-error", true);
      throw error;
    }

    Atomics.add(targetState.counters, PENDING_WRITE_INDEX, 1);
    try {
      targetState.worker.postMessage({
        type: "write",
        operationId: operation.operationId,
        table: operation.table,
        upserts: operation.upserts,
        deletes: operation.deletes,
      });
    } catch (error) {
      Atomics.sub(targetState.counters, PENDING_WRITE_INDEX, 1);
      Atomics.notify(targetState.counters, PENDING_WRITE_INDEX);
      const message =
        "persistence worker write could not be posted: " +
        errorMessage(error, "unknown postMessage error");
      recordFailure(targetState, operation, message, "post-message-error", true);
      const postError = new Error(message);
      postError.code = "PERSISTENCE_WORKER_POST_FAILED";
      throw postError;
    }

    let drainResult = null;
    if (submitOptions.sync === true) {
      drainResult = drain(defaultDrainTimeoutMs, targetState);
      if (!drainResult.drained || drainResult.timedOut) {
        const drainError = new Error(
          drainResult.error || "persistence worker drain failed",
        );
        drainError.code = drainResult.timedOut
          ? "PERSISTENCE_WORKER_DRAIN_TIMEOUT"
          : "PERSISTENCE_WORKER_DRAIN_FAILED";
        throw drainError;
      }

      // A synchronous drain only says that workers finished dequeuing. Query
      // this exact durable identity; a global failure counter must never decide
      // the outcome of another operation.
      if (pendingWrites.has(operation.operationId)) {
        let exactState;
        try {
          exactState = getJournalOperationStatus(dbPath, operation.operationId);
          if (!exactState) {
            if (!operation.acknowledgedOperation) {
              const missingError = new Error(
                `persistence operation ${operation.operationId} disappeared before synchronous acknowledgment`,
              );
              missingError.code = "PERSISTENCE_OPERATION_NOT_FOUND";
              throw missingError;
            }
            finishAcknowledgedOperation(
              operation,
              operation.acknowledgedOperation,
            );
          } else if (exactState.state === "applied") {
            acknowledgeAppliedOperation(targetState, operation);
          } else {
            consumeQueuedFailureSignal(targetState);
            const failure = recordFailure(
              targetState,
              operation,
              "persistence worker drained but the exact journal operation remains pending",
              "sync-write-not-applied",
              true,
            );
            const writeError = new Error(failure.error);
            writeError.code = "PERSISTENCE_WORKER_WRITE_FAILED";
            throw writeError;
          }
        } catch (error) {
          if (error.code === "PERSISTENCE_WORKER_WRITE_FAILED") {
            throw error;
          }
          const message =
            "persistence worker synchronous finalization failed: " +
            errorMessage(error, "unknown journal finalization error");
          recordFailure(
            targetState,
            operation,
            message,
            "sync-finalization-error",
            true,
          );
          const finalizationError = new Error(message);
          finalizationError.code = "PERSISTENCE_WORKER_FINALIZATION_FAILED";
          finalizationError.cause = error;
          throw finalizationError;
        }
      }
    }

    return {
      operationId: operation.operationId,
      drain: drainResult,
    };
  }

  function postDeferredMessage(target, message, transferList) {
    Atomics.add(target.counters, PENDING_WRITE_INDEX, 1);
    try {
      target.worker.postMessage(message, transferList);
    } catch (error) {
      Atomics.sub(target.counters, PENDING_WRITE_INDEX, 1);
      throw error;
    }
  }

  function submitDeferred(dbPath, batches, onResult) {
    const target = ensureWorker(dbPath);
    const { port1, port2 } = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(4));
    let result;
    let resolveCompletion;
    const completion = new Promise((resolve) => { resolveCompletion = resolve; });
    function finish(message) {
      if (result) return;
      result = message;
      port1.close();
      try {
        onResult(message);
      } finally {
        resolveCompletion(message);
      }
    }
    port1.on("message", finish);
    port1.on("close", () => finish({ error: "persistence worker closed before confirming the deferred write" }));
    port1.unref();
    try {
      postDeferredMessage(target, { type: "deferred-write", batches, port: port2, signal: signal.buffer }, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    return {
      waitAsync() {
        if (!result) port1.ref();
        return completion;
      },
      wait() {
        if (!result) {
          Atomics.wait(signal, 0, 0, defaultDrainTimeoutMs);
          const reply = receiveMessageOnPort(port1);
          if (reply) finish(reply.message);
        }
        return result;
      },
    };
  }

  let onDeferredCleanup;

  function acknowledgeDeferred(table, operationId) {
    if (!state || state.exited || state.shuttingDown) return;
    postDeferredMessage(state, { type: "deferred-ack", table, operationId });
  }

  function requestClose(targetState, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timeout = null;
      let timeoutCheck = null;
      const current = targetState.worker;

      const finish = (kind, postError = null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeout) {
          clearTimeout(timeout);
        }
        if (timeoutCheck) {
          clearImmediate(timeoutCheck);
        }
        current.removeListener("message", onMessage);
        current.removeListener("exit", onExit);
        resolve({ kind, postError });
      };
      const onMessage = (message) => {
        if (message && message.type === "closed") {
          finish("acknowledged");
        }
      };
      const onExit = () => {
        finish("exit");
      };

      if (targetState.closeAcknowledged) {
        finish("acknowledged");
        return;
      }
      if (targetState.exited) {
        finish("exit");
        return;
      }

      current.on("message", onMessage);
      current.once("exit", onExit);
      timeout = setTimeout(() => {
        // Synchronous owner flushes can stall this event loop past the timer
        // while the worker's closed acknowledgment is already queued. Give
        // pending port events a turn before declaring that response missing.
        timeoutCheck = setImmediate(() => finish("timeout"));
      }, timeoutMs);

      try {
        current.postMessage({ type: "close" });
        targetState.closeRequested = true;
      } catch (error) {
        const message =
          "persistence worker close could not be posted: " +
          errorMessage(error, "unknown postMessage error");
        finish("post-error", message);
      }
    });
  }

  function waitForExit(targetState, timeoutMs) {
    if (targetState.exited) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const current = targetState.worker;
      const finish = (exited) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        current.removeListener("exit", onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      current.once("exit", onExit);
      const timeout = setTimeout(() => finish(false), timeoutMs);
    });
  }

  function inactiveShutdownResult() {
    const writeErrors = getPendingFailures();
    const errors = writeErrors.map((failure) => ({
      type: "write-error",
      error: failure.error,
      operationId: failure.operationId,
      table: failure.table,
    }));
    return {
      active: false,
      drain: makeDrainResult(null),
      acknowledged: false,
      timedOut: false,
      terminated: false,
      error: errors.length > 0 ? errors[0].error : null,
      errors,
      close: {
        requested: false,
        acknowledged: false,
        timedOut: false,
        lostAcknowledgment: false,
        error: null,
      },
      worker: {
        error: null,
        messageError: null,
        callbackError: null,
        exited: false,
        exitCode: null,
        exitTimedOut: false,
      },
      termination: {
        attempted: false,
        forced: false,
        completed: false,
        error: null,
      },
      forcedTermination: false,
      writeErrors,
    };
  }

  function buildShutdownResult(
    targetState,
    drainResult,
    close,
    termination,
  ) {
    const writeErrors = getPendingFailures();
    const errors = [];
    for (const failure of writeErrors) {
      errors.push({
        type: "write-error",
        error: failure.error,
        operationId: failure.operationId,
        table: failure.table,
      });
    }
    if (writeErrors.length === 0 && drainResult.writeErrorCount > 0) {
      errors.push({
        type: "write-error",
        error:
          drainResult.error ||
          "persistence worker reported a failed write without details",
      });
    }
    if (drainResult.timedOut) {
      errors.push({ type: "drain-timeout", error: drainResult.error });
    } else if (!drainResult.drained && drainResult.error) {
      errors.push({ type: "drain-error", error: drainResult.error });
    }
    if (close.timedOut) {
      errors.push({ type: "close-timeout", error: close.error });
    } else if (close.lostAcknowledgment) {
      errors.push({ type: "lost-close-acknowledgment", error: close.error });
    } else if (close.error) {
      errors.push({ type: "close-error", error: close.error });
    }
    if (targetState.workerError) {
      errors.push({ type: "worker-error", error: targetState.workerError });
    }
    if (targetState.messageError) {
      errors.push({ type: "worker-message-error", error: targetState.messageError });
    }
    if (
      targetState.exitCode !== null &&
      targetState.exitCode !== 0 &&
      !termination.forced
    ) {
      errors.push({
        type: "worker-exit",
        error: "persistence worker exited with code " + targetState.exitCode,
      });
    }
    // A worker that drained, acknowledged close, and only then overstayed its
    // exit window has already told us every write reached the journal; the
    // lingering thread is a cleanup detail, and terminate() reaped it. Reporting
    // that as a shutdown error made the whole GameStore finalization fail and
    // every role exit non-zero on SIGINT, with no durable state at stake. Keep
    // the error only when the forced termination did not complete either --
    // then the thread really is still alive. `worker.exitTimedOut` below stays
    // set regardless, so the diagnostic never disappears.
    if (
      targetState.exitTimedOut &&
      !targetState.exited &&
      !termination.completed
    ) {
      errors.push({
        type: "worker-exit-timeout",
        error: "persistence worker did not exit after close acknowledgment",
      });
    }
    if (targetState.callbackError) {
      errors.push({
        type: "recovery-callback-error",
        error: targetState.callbackError,
      });
    }
    if (termination.error) {
      errors.push({ type: "termination-error", error: termination.error });
    }

    return {
      active: true,
      drain: drainResult,
      // Compatibility fields retained for cleanup-marker integration.
      acknowledged: close.acknowledged,
      timedOut: close.timedOut,
      terminated: Boolean(targetState.exited || termination.completed),
      error: errors.length > 0 ? errors[0].error : null,
      errors,
      close,
      worker: {
        error: targetState.workerError,
        messageError: targetState.messageError,
        callbackError: targetState.callbackError,
        exited: targetState.exited,
        exitCode: targetState.exitCode,
        exitTimedOut: targetState.exitTimedOut,
      },
      termination,
      forcedTermination: termination.forced,
      writeErrors,
    };
  }

  async function performShutdown(targetState) {
    // Never terminate a thread inside a native lease call. Cancellation is
    // shared (not queued behind that call); the keeper clears ACTIVE in its
    // finally block and must observe STOP before attempting any reclaim.
    while (!targetState.exited &&
      (Atomics.load(targetState.ownerRenewalControl, 0) & OWNER_RENEWAL_ACTIVE)) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    let drainResult;
    try {
      drainResult = drain(defaultDrainTimeoutMs, targetState);
    } catch (error) {
      drainResult = makeDrainResult(targetState, {
        error:
          "persistence worker drain failed: " +
          errorMessage(error, "unknown drain error"),
      });
    }

    const drainedAt = Date.now();
    settleDirect(targetState);
    directStats.drainedAtShutdown = directStats.acknowledged;
    let refError = null;
    try {
      if (typeof targetState.worker.ref === "function") {
        targetState.worker.ref();
      }
    } catch (error) {
      refError =
        "persistence worker could not be referenced for close: " +
        errorMessage(error, "unknown ref error");
    }

    let closeWait = { kind: "exit", postError: null };
    if (!targetState.exited) {
      try {
        closeWait = await requestClose(
          targetState,
          defaultCloseTimeoutMs,
        );
      } catch (error) {
        closeWait = {
          kind: "post-error",
          postError:
            "persistence worker close wait failed: " +
            errorMessage(error, "unknown close error"),
        };
      }
    }

    const close = {
      requested: targetState.closeRequested,
      acknowledged: targetState.closeAcknowledged,
      timedOut: closeWait.kind === "timeout",
      lostAcknowledgment:
        closeWait.kind === "exit" && !targetState.closeAcknowledged,
      error: null,
    };
    if (targetState.closeError) {
      close.error = targetState.closeError;
    } else if (closeWait.postError) {
      close.error = closeWait.postError;
    } else if (refError) {
      close.error = refError;
    } else if (close.timedOut) {
      close.error = "persistence worker close acknowledgment timed out";
    } else if (close.lostAcknowledgment) {
      close.error =
        "persistence worker exited before the closed acknowledgment";
    }

    if (close.acknowledged && !targetState.exited) {
      const exited = await waitForExit(targetState, defaultExitTimeoutMs);
      if (!exited) {
        targetState.exitTimedOut = true;
      }
    }

    const termination = {
      attempted: false,
      forced: false,
      completed: false,
      error: null,
    };
    if (!targetState.exited) {
      termination.attempted = true;
      termination.forced = true;
      targetState.terminationRequested = true;
      try {
        const exitCode = await targetState.worker.terminate();
        termination.completed = true;
        if (!targetState.exited) {
          targetState.exited = true;
          targetState.exitCode = exitCode;
        }
      } catch (error) {
        termination.error =
          "persistence worker forced termination failed: " +
          errorMessage(error, "unknown termination error");
      }
    }

    // Any write still lacking a success/error acknowledgment now has an
    // uncertain durable outcome. Preserve its full operation for conservative
    // replay rather than silently discarding it.
    if (targetState.pendingOperationIds.size > 0) {
      let pendingError =
        "persistence worker stopped before reporting write completion";
      let source = "lost-write-acknowledgment";
      if (drainResult.timedOut) {
        pendingError = drainResult.error;
        source = "drain-timeout";
      } else if (termination.error) {
        pendingError = termination.error;
        source = "termination-error";
      }
      failPendingWrites(targetState, pendingError, source, true);
    }

    if (!targetState.exited && typeof targetState.worker.unref === "function") {
      // A failed terminate() must not turn the previously unref'd worker into a
      // new process-liveness leak merely because shutdown temporarily ref'd it.
      try {
        targetState.worker.unref();
      } catch (_error) {
        // ignored: the termination error already captures the actionable failure.
      }
    }

    // Port events delivered while closing consume the shared "unreported
    // error" counter. Real unresolved failures remain in failedWrites; do not
    // turn an already reconciled operation's consumed notification into a new
    // synthetic failure by reusing the earlier drain snapshot.
    const finalDrain = makeDrainResult(targetState);
    const previousSignal = "persistence worker reported " + drainResult.writeErrorCount +
      " failed write" + (drainResult.writeErrorCount === 1 ? "" : "s");
    const signalError = drainResult.writeErrorCount > 0 && drainResult.error === previousSignal;
    drainResult = { ...drainResult, writeErrorCount: finalDrain.writeErrorCount,
      error: signalError ? finalDrain.error : drainResult.error };
    return buildShutdownResult(
      targetState,
      drainResult,
      close,
      termination,
    );
  }

  function shutdown() {
    if (!state) {
      return Promise.resolve(inactiveShutdownResult());
    }
    const targetState = state;
    if (targetState.shutdownPromise) {
      return targetState.shutdownPromise;
    }
    targetState.shuttingDown = true;
    stopOwnerLease();
    targetState.shutdownPromise = performShutdown(targetState).finally(() => {
      if (state === targetState && targetState.exited) {
        recoveredDbPaths.delete(targetState.dbPath);
        state = null;
        closedByShutdown = true;
      } else if (!targetState.exited) {
        // Keep a failed-termination worker visible as active so cleanup cannot
        // delete its root. Clearing the settled promise permits an explicit
        // shutdown retry while submitWrite remains blocked by shuttingDown.
        targetState.shutdownPromise = null;
      }
    });
    return targetState.shutdownPromise;
  }

  return {
    configureOwner,
    acquireOwner,
    getOwnerFence,
    getOwnerError,
    renewOwner,
    reclaimOwnerIfUnclaimed,
    startOwnerLease,
    stopOwnerLease,
    releaseOwner,
    isEnabled,
    isActive,
    onError,
    onOwnerError,
    onOwnerRecovered,
    onAcknowledged,
    onRecovered,
    submitWrite,
    submitDirect,
    waitDirect,
    noteFenceGaveUp,
    settleDirect: () => settleDirect(state),
    directBacklog,
    hasPendingDirectOn,
    directSaturated,
    getDirectStats,
    saveQueueNow,
    takeSaveQueueWindow,
    reopenWrites,
    onDirectAcknowledged,
    onDirectFailed,
    submitDeferred,
    acknowledgeDeferred,
    onDeferredCleanup: (callback) => { onDeferredCleanup = callback; },
    recover,
    reconcileWrite,
    drain,
    waitForStartup,
    shutdown,
    getPendingFailures,
    acknowledgeFailures,
    readWorkerMemory,
  };
}

const controller = createController();
workerMemoryProbe.registerSource("persistence", controller.readWorkerMemory);

module.exports = {
  DEFAULT_OWNER_LEASE_MS: sqliteStore.DEFAULT_PERSISTENCE_OWNER_LEASE_MS,
  configureOwner: controller.configureOwner,
  acquireOwner: controller.acquireOwner,
  getOwnerFence: controller.getOwnerFence,
  getOwnerError: controller.getOwnerError,
  renewOwner: controller.renewOwner,
  reclaimOwnerIfUnclaimed: controller.reclaimOwnerIfUnclaimed,
  startOwnerLease: controller.startOwnerLease,
  stopOwnerLease: controller.stopOwnerLease,
  releaseOwner: controller.releaseOwner,
  isEnabled: controller.isEnabled,
  isActive: controller.isActive,
  onError: controller.onError,
  onOwnerError: controller.onOwnerError,
  onOwnerRecovered: controller.onOwnerRecovered,
  onAcknowledged: controller.onAcknowledged,
  onRecovered: controller.onRecovered,
  submitWrite: controller.submitWrite,
  submitDirect: controller.submitDirect,
  waitDirect: controller.waitDirect,
  noteFenceGaveUp: controller.noteFenceGaveUp,
  settleDirect: controller.settleDirect,
  directBacklog: controller.directBacklog,
  hasPendingDirectOn: controller.hasPendingDirectOn,
  directSaturated: controller.directSaturated,
  getDirectStats: controller.getDirectStats,
  saveQueueNow: controller.saveQueueNow,
  takeSaveQueueWindow: controller.takeSaveQueueWindow,
  reopenWrites: controller.reopenWrites,
  onDirectAcknowledged: controller.onDirectAcknowledged,
  onDirectFailed: controller.onDirectFailed,
  submitDeferred: controller.submitDeferred,
  acknowledgeDeferred: controller.acknowledgeDeferred,
  onDeferredCleanup: controller.onDeferredCleanup,
  recover: controller.recover,
  reconcileWrite: controller.reconcileWrite,
  drain: controller.drain,
  waitForStartup: controller.waitForStartup,
  shutdown: controller.shutdown,
  getPendingFailures: controller.getPendingFailures,
  acknowledgeFailures: controller.acknowledgeFailures,
  // Deterministic worker/event injection for focused protocol tests.
  _createControllerForTests: createController,
  _testing: { ownerWaitNote, DIRECT_JUMP_TABLES, DEFAULT_CHUNK_TABLES, DEFAULT_NPC_CHUNK_CLASSES, NPC_TABLE_NAME, npcChunkClassesFromEnv, npcClosuresFromEnv },
};
