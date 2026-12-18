/**
 * PERSISTENCE WORKER (worker_threads entry):
 *
 * The off-loop SQLite writer. The main thread computes each flush diff
 * (upserts/deletes) exactly as before, then hands the already-serialized rows
 * to this worker so the synchronous better-sqlite3 transaction no longer stalls
 * the 10 Hz simulation loop. This worker owns its OWN better-sqlite3 connection
 * to the same WAL database (the main thread keeps a separate connection for
 * reads/preload); WAL + busy_timeout lets the two connections coexist.
 *
 * Coordination with the main thread uses a shared Int32 counter:
 *   - main  Atomics.add(counter, 0, +1)  before posting a write
 *   - here  Atomics.sub(counter, 0, -1)  after the write completes (success OR
 *           failure) + Atomics.notify, so the main thread can drain
 *           synchronously (Atomics.wait until 0) on flushTableSync / shutdown.
 *
 * The journaled operation is the worker's source of truth. The message carries
 * a second exact copy only so identity/table/payload mismatches fail closed
 * before the transaction runs.
 */

"use strict";

const { parentPort, workerData } = require("worker_threads");
const sqliteStore = require("./sqliteStore");
const workerMemoryProbe = require("../utils/workerMemoryProbe");

workerMemoryProbe.attachReporter(workerData && workerData.memoryProbeSlab);

const counters = new Int32Array(workerData.sharedBuffer);
const PENDING_WRITE_INDEX = 0;
const FAILED_WRITE_INDEX = 1;
const OWNER_LEASE_FAILED_INDEX = 2;
const OWNER_LEASE_EXPIRY_INDEX = 0;
const blockedByTable = new Map();
// b22 A2 step 3: the direct lane. [0] highest committed seq, [1] first failed seq
// while the lane is blocked, [2] event counter the synchronous waiters sleep on,
// [3] 1 when that first failure was the database being busy/locked (b23 L6).
const directState = workerData.directBuffer ? new BigInt64Array(workerData.directBuffer) : null;
let directFailedSeq = 0;
// LU stock seam (port 261126.2, FIX-2 writer gap; rollback EVEJS_DIRECT_WRITER_GAP_MS=0). Several processes write ONE gamestore file; SQLite's busy
// handler polls every ~100 ms once it has backed off, and this worker starts its next batch within ~50-100 ms of a commit, so a helper
// (scheduler / wallet) can starve behind back-to-back long world batches even though each batch is short. After a batch of >= GAP_AFTER_MS
// the NEXT direct batch waits GAP_MS (> one busy poll). R32 C-F2a: never while a synchronous waiter (waitDirect / drain, shared slot 4) is
// blocked on this worker - that batch is never gapped, and a gap in progress ends the moment one appears. Order of direct batches is kept.
// F2-1 (R32): the WORLD worker only; the scheduler / wallet helpers' own batches are never gapped (they are the ones starving). The controller
// decides from its role + env at spawn and passes the numbers in workerData (this file touches no `process`: tests load it in a bare sandbox);
// no value (a sandbox, an old controller) = no gap.
const WRITER_GAP_MS = Number.isFinite(workerData.directWriterGapMs) && workerData.directWriterGapMs > 0 ? workerData.directWriterGapMs : 0;
const WRITER_GAP_AFTER_MS = Number.isFinite(workerData.directWriterGapAfterMs) && workerData.directWriterGapAfterMs >= 0 ? workerData.directWriterGapAfterMs : 500;
const DIRECT_WAITERS_INDEX = 4;
let gapUntil = 0;
let gapArmedAt = 0;
const directBacklog = [];
let backlogTimer = null;
const syncWaiters = () => (directState && directState.length > DIRECT_WAITERS_INDEX ? Number(Atomics.load(directState, DIRECT_WAITERS_INDEX)) : 0);
const gapOpen = () => WRITER_GAP_MS > 0 && performance.now() < gapUntil && syncWaiters() === 0;
// X2 (port 261126.2, R33 21:19/21:30): chunked apply of the world's big mining / dungeon batches. See runChunkedDirect below.
let activeChunk = null;
// 93 P2 (DESIGN F / review F7): raise the shared fold gate while the direct lane has work, so the WAL checkpointer does
// not start a PASSIVE fold under a commit (7 Dec: 1.3-6.5 s folds overlapped every slow 32-row chunk; a 0.3 s chunk
// became 5.5 s). F-A (Opus FINAL 7 Dec, RVF-2): a sync waiter is deliberately NOT part of "busy" - it lowers its slot
// only after it wakes (persistenceWorker.js waitDirect's finally), so counting it left the gate raised on an IDLE lane
// (idle folds deferred then forced). A waiter only ever blocks on a batch that applyingDirect / activeChunk /
// directBacklog already count. The checkpointer has its own starvation bound, so a continuously busy lane still folds.
const foldGate = workerData.foldGateBuffer ? new Int32Array(workerData.foldGateBuffer) : null;
let applyingDirect = false;
function publishFoldGate() {
  if (foldGate === null) return;
  const busy = applyingDirect || activeChunk !== null || directBacklog.length > 0;
  Atomics.store(foldGate, 0, busy ? 1 : 0);
}
function pumpBacklog() {
  backlogTimer = null;
  while (directBacklog.length > 0 && !activeChunk && !gapOpen()) {
    // F2-3 counters: how long this batch waited out the gap, and whether a synchronous waiter cut it short
    const cut = performance.now() < gapUntil;
    const task = directBacklog.shift();
    // 93 P2: the gate is raised for the WHOLE task, including an npc plan phase (the key lookups) and a plain commit.
    applyingDirect = true;
    publishFoldGate();
    try { task(Math.max(0, performance.now() - gapArmedAt), cut); } finally { applyingDirect = false; publishFoldGate(); }
  }
  armBacklog();
}
function armBacklog() {
  if (backlogTimer || directBacklog.length === 0 || activeChunk) return;
  // a short poll: a synchronous waiter that appears mid-gap is noticed within ~5 ms
  backlogTimer = setTimeout(pumpBacklog, Math.max(1, Math.min(5, gapUntil - performance.now())));
}
function directTask(task) {
  applyingDirect = true;
  publishFoldGate();
  try {
    if (!activeChunk && directBacklog.length === 0 && !gapOpen()) task(0, false);
    else { directBacklog.push(task); armBacklog(); }
  } finally {
    applyingDirect = false;
    publishFoldGate();
  }
}
function directEvent() {
  if (!directState) return;
  Atomics.add(directState, 2, 1n);
  Atomics.notify(directState, 2);
}
// Journal + apply in ONE transaction (sqliteStore.applyDirectBatch). The lane is
// strictly ordered: once a batch fails, no later batch may commit until the main
// thread has re-dirtied the failed ones ("direct-reset"), so a crash or an error
// never leaves a later batch applied without an earlier one.
function applyDirect(message) {
  if (!Number.isSafeInteger(message.seq) || typeof message.table !== "string") {
    throw new Error("direct write requires an exact seq and table");
  }
  if (directFailedSeq !== 0) {
    throw new Error(`direct write ${message.seq} blocked behind failed batch ${directFailedSeq}`);
  }
  // Port 261126.2 (R26, market ON): the world, wallet and scheduler roles all write ONE gamestore file, and a long
  // transaction anywhere makes the others' COMMIT/BEGIN fail with SQLITE_BUSY after busy_timeout (5 s). That can be
  // transient: retry THIS batch (same seq, same order, the lane stays blocked behind it) under ONE total budget
  // (DIRECT_BUSY_RETRY_BUDGET_MS = 2 x busy_timeout, counted from the batch start, including the first attempt's own
  // lock wait). Each attempt's busy_timeout is capped at what is left, so the worst case is the budget, not budget + 5 s.
  // After it the error takes today's loud path (direct-error, lane held, NOT SAVING). Never retried: any non-busy error.
  // Every retry is counted and reported (busyRetries/busyWaitMs on the completion message; the main thread logs it).
  const rows = copyUpserts(message.upserts), deletes = copyDeletes(message.deletes);
  // R38 lease pins R-L1g/R-L1h (R35 23:19) match the applyDirectBatch call and the publish on the
  // NEXT line VERBATIM, so the R0b options object (P1 d0365af8a) is built here, off the call line,
  // and the call stays one line. Behaviour is unchanged: same object, same order after the commit.
  const directOptions = message.deletesFirst === true || message.finalTxn === true
    ? { deletesFirst: message.deletesFirst === true, finalTxn: message.finalTxn === true }
    : null;
  const startedAt = Date.now();
  const left = () => DIRECT_BUSY_RETRY_BUDGET_MS - (Date.now() - startedAt);
  let retries = 0;
  let waitedMs = 0;
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        sqliteStore.setBusyTimeoutMs(left());
        sqliteStore.applyDirectBatch(message.table, rows, deletes, ownerFence, message.diag || null, directOptions);
        publishCommittedLeaseRefresh();   // L1: after EVERY committed direct txn - a plain batch, a jumped batch and each X2 chunk (R35 23:19)
        retries = attempt;
        waitedMs = attempt > 0 ? Date.now() - startedAt : 0;
        break;                            // committed; the flight map follows AFTER the retry try (R38 06:49 F1)
      } catch (error) {
        if (!isBusyError(error) || left() <= 0 || renewalStopping()) throw error;
        const delay = DIRECT_BUSY_RETRY_DELAYS_MS[Math.min(attempt, DIRECT_BUSY_RETRY_DELAYS_MS.length - 1)];
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.min(delay, left())));
      }
    }
  } finally {
    sqliteStore.setBusyTimeoutMs(5000);
  }
  // R38 06:49 F1: the flight map follows this worker's own COMMITTED flights, OUTSIDE the busy-retry try — a map error can
  // never turn a committed batch into a failed one (it invalidates the map instead, and the next plan re-warms it lazily).
  refreshFlightMapAfterCommit(message.table, rows, deletes);
  return { retries, waitedMs };
}
const DIRECT_BUSY_RETRY_BUDGET_MS = Number.isFinite(workerData.directBusyRetryBudgetMs) ? workerData.directBusyRetryBudgetMs : 60000;   // THU#1: was 10000; the parent always passes the setting, this is the same default
const DIRECT_BUSY_RETRY_DELAYS_MS = Array.isArray(workerData.directBusyRetryDelaysMs) && workerData.directBusyRetryDelaysMs.length
  ? workerData.directBusyRetryDelaysMs
  : [50, 250, 1000, 2000];
// b23 L6: "database is locked" (SQLITE_BUSY*) may clear; anything else will not.
function isBusyError(error) {
  return Boolean(error) && (String(error.code || "").startsWith("SQLITE_BUSY") ||
    /database is locked/i.test(String(error.message || "")));
}
let ownerFence = workerData.ownerFence || null;
const ownerLeaseExpiresAt = workerData.ownerLeaseBuffer
  ? new BigInt64Array(workerData.ownerLeaseBuffer)
  : null;
let ownerRenewTimer = null;
// LU lease safety (port 261126.2, W15 sec 19: L3 counters + L1b busy retry; R35 C1 / C3 / C5). The lease keeper only samples the writer lock every renewMs, each try waiting the
// 5 s busy timeout, and a busy try inside the lease was dropped silently: three unlucky samples = a lapse although the lock was free most of the time. A BUSY renewal now arms ONE
// one-shot retry (OWNER_RENEW_RETRY_MS, a short busy wait) until a lease write succeeds - whoever writes it (keeper, retry, or the in-txn refresh of sqliteStore) cancels it; none is
// armed while the keeper is stopping. Counters ride the existing persistence telemetry (message 'lease-stats').
// OWNER_RENEW_RETRY_MS 0 = L1b off (the pre-sec-19 keeper: rollback + the bite of the lease rows).
const OWNER_RENEW_RETRY_MS = Number.isFinite(workerData.ownerRenewRetryMs) && workerData.ownerRenewRetryMs >= 0 ? workerData.ownerRenewRetryMs : 2000;
const OWNER_RENEW_RETRY_BUSY_MS = Number.isFinite(workerData.ownerRenewRetryBusyMs) && workerData.ownerRenewRetryBusyMs > 0 ? workerData.ownerRenewRetryBusyMs : 1000;
const leaseStats = { renewOk: 0, renewBusySkipped: 0, inTxnRefreshes: 0, retries: 0, lastRenewOkAtMs: 0, maxRenewGapMs: 0 };
let lastLeaseWriteAtMs = 0;
let lastLeaseStatsPostAtMs = 0;
let lastLeaseWarnAtMs = -Infinity;
let ownerRetryTimer = null;
let ownerRenewMs = 0;
// Test-only (attested isolated store, R35 C4): EVEJS_TEST_LEASE_BUSY_MS shortens this worker connection's lock wait so a lock held for a second or two is a BUSY lease renewal
// (production: the 5 s default, where only a hold of 5 s or more is). Inert everywhere else.
const TEST_LEASE_BUSY_MS = Number.isFinite(workerData.testLeaseBusyMs) && workerData.testLeaseBusyMs > 0 ? workerData.testLeaseBusyMs : 0;
function postLeaseStats(force = false) {
  if (!ownerFence || (!force && Date.now() - lastLeaseStatsPostAtMs < 5000)) return;
  lastLeaseStatsPostAtMs = Date.now();
  try { parentPort.postMessage({ type: "lease-stats", ownerRole: ownerFence.ownerRole, stats: { ...leaseStats } }); } catch (_error) { /* telemetry only */ }
}
function cancelOwnerRetry() {
  if (!ownerRetryTimer) return;
  clearTimeout(ownerRetryTimer);
  ownerRetryTimer = null;
}
// A successful lease write by the keeper or the in-txn refresh: the gap since the previous one is the starvation measure (maxRenewGapMs).
function noteLeaseWrite(kind) {
  const nowMs = Date.now();
  if (lastLeaseWriteAtMs) leaseStats.maxRenewGapMs = Math.max(leaseStats.maxRenewGapMs, nowMs - lastLeaseWriteAtMs);
  lastLeaseWriteAtMs = nowMs;
  leaseStats.lastRenewOkAtMs = nowMs;
  if (kind === "txn") leaseStats.inTxnRefreshes += 1; else leaseStats.renewOk += 1;
  cancelOwnerRetry();
  postLeaseStats(false);
}
// After a COMMIT: the expiry the txn wrote (sqliteStore.takeInTxnLeaseRefresh) is published; never before the commit (a rollback must not advance it).
function publishCommittedLeaseRefresh() {
  if (typeof sqliteStore.takeInTxnLeaseRefresh !== "function") return;
  const refreshed = sqliteStore.takeInTxnLeaseRefresh();
  if (!refreshed || !ownerFence) return;
  ownerFence = { ...ownerFence, leaseExpiresAt: refreshed };
  publishOwnerLease(refreshed);
  noteLeaseWrite("txn");
}
const ownerRenewalControl = new Int32Array(workerData.ownerRenewalBuffer);
const { OWNER_RENEWAL_ACTIVE, OWNER_RENEWAL_STOP } = require("./persistenceOwnerRenewal");
const renewalStopping = () => Boolean(Atomics.load(ownerRenewalControl, 0) & OWNER_RENEWAL_STOP);

// Port 261126.2: stock checkpoints the World WAL from this lease keeper
// (checkpointOnCommit). LU keeps its own process-wide checkpointer (walCheckpoint.js,
// see the init comment below), so the stock lease-renewal checkpoint is NOT wired.
// This worker's private connection to the shared WAL database.
//
// WAL maintenance belongs to the process, not to each connection within it.
// createWalCheckpointer defaults to on for every runtime role, so leaving this
// unset started a second checkpointer here alongside the main thread's --
// three roles x two connections put six pollers on one file, each waking every
// second to probe a 250 MB database. They cannot help one another: a PASSIVE
// checkpoint already holds the checkpointer lock, so the extra pollers only
// add contention and I/O behind the writers that need that lock.
// Signalled whether or not the open succeeds, so waitForStartup never waits on
// a worker that is already exiting.
const STARTED_INDEX = 3;
try {
  sqliteStore.init(workerData.dbPath, { backgroundCheckpoint: false, cacheSize: sqliteStore.WORKER_CACHE_SIZE_PRAGMA });
} finally {
  Atomics.store(counters, STARTED_INDEX, 1);
  Atomics.notify(counters, STARTED_INDEX);
}

function publishOwnerLease(leaseExpiresAt) {
  if (!ownerLeaseExpiresAt) return;
  const numeric = Number(leaseExpiresAt);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return;
  const next = BigInt(numeric);
  while (true) {
    const current = Atomics.load(ownerLeaseExpiresAt, OWNER_LEASE_EXPIRY_INDEX);
    if (current >= next) return;
    if (
      Atomics.compareExchange(
        ownerLeaseExpiresAt,
        OWNER_LEASE_EXPIRY_INDEX,
        current,
        next,
      ) === current
    ) {
      return;
    }
  }
}

function currentOwnerLeaseExpiresAt() {
  const local = Number(ownerFence && ownerFence.leaseExpiresAt);
  const shared = ownerLeaseExpiresAt
    ? Number(Atomics.load(ownerLeaseExpiresAt, OWNER_LEASE_EXPIRY_INDEX))
    : 0;
  return Math.max(
    Number.isSafeInteger(local) ? local : 0,
    Number.isSafeInteger(shared) ? shared : 0,
  );
}

function stopOwnerRenewal() {
  cancelOwnerRetry();                                     // C5: no retry timer while the keeper is stopping
  if (!ownerRenewTimer) return;
  clearInterval(ownerRenewTimer);
  ownerRenewTimer = null;
}

function reportOwnerError(error) {
  stopOwnerRenewal();
  Atomics.store(counters, OWNER_LEASE_FAILED_INDEX, 1);
  Atomics.notify(counters, OWNER_LEASE_FAILED_INDEX);
  parentPort.postMessage({
    type: "owner-error",
    code: error && error.code ? error.code : "PERSISTENCE_OWNER_LEASE_LOST",
    error: error && error.message ? error.message : String(error),
    ownerRole: ownerFence && ownerFence.ownerRole,
    ownerEpoch: ownerFence && ownerFence.epoch,
    leaseExpiresAt: currentOwnerLeaseExpiresAt(),
  });
}

// A lapsed lease means "nobody renewed in time", which is not the same as
// "somebody else owns this now". Under a long WAL checkpoint the renewal simply
// cannot get the write lock inside busy_timeout, and treating that as lost
// ownership shuts down a server whose role no other process ever wanted.
//
// Three outcomes, and the difference between them is the whole point:
//   "recovered"   the row still names us, lease extended, carry on
//   "superseded"  the row names somebody else, so we really are fenced
//   "unreachable" the database did not answer, so we learned nothing
//
// "unreachable" must not fence. It is the expected answer during exactly the
// stall this exists to survive -- the reclaim is a write too, and it waits on
// the same lock the renewal just failed to get. Treating silence as a takeover
// is what turned a slow checkpoint into a lost server.
function reclaimOwnerLease(leaseMs) {
  if (renewalStopping()) return "unreachable";
  if (typeof sqliteStore.reclaimPersistenceOwnerIfUnclaimed !== "function") {
    return "unreachable";
  }
  try {
    ownerFence = sqliteStore.reclaimPersistenceOwnerIfUnclaimed(ownerFence, { leaseMs });
    publishOwnerLease(ownerFence.leaseExpiresAt);
    return "recovered";
  } catch (error) {
    return error && error.code === "PERSISTENCE_OWNER_SUPERSEDED"
      ? "superseded"
      : "unreachable";
  }
}

function armOwnerRetry(leaseMs) {
  if (OWNER_RENEW_RETRY_MS <= 0 || ownerRetryTimer || renewalStopping()) return;
  ownerRetryTimer = setTimeout(() => {
    ownerRetryTimer = null;
    if (renewalStopping()) return;
    leaseStats.retries += 1;
    const short = typeof sqliteStore.setBusyTimeoutMs === "function";
    try {
      if (short) sqliteStore.setBusyTimeoutMs(TEST_LEASE_BUSY_MS > 0 ? Math.min(TEST_LEASE_BUSY_MS, OWNER_RENEW_RETRY_BUSY_MS) : OWNER_RENEW_RETRY_BUSY_MS);     // each try holds this worker <= OWNER_RENEW_RETRY_BUSY_MS
      renewOwnerLease(leaseMs);
    } finally {
      if (short) sqliteStore.setBusyTimeoutMs(undefined);   // back to the connection's wait
    }
  }, OWNER_RENEW_RETRY_MS);
  if (typeof ownerRetryTimer.unref === "function") ownerRetryTimer.unref();
}

function renewOwnerLeaseNow(leaseMs) {
  try {
    if (TEST_LEASE_BUSY_MS > 0 && typeof sqliteStore.setBusyTimeoutMs === "function") sqliteStore.setBusyTimeoutMs(TEST_LEASE_BUSY_MS);   // test only: a short lock wait for the keeper's own try
    try { ownerFence = sqliteStore.renewPersistenceOwner(ownerFence, { leaseMs }); } finally { if (TEST_LEASE_BUSY_MS > 0 && typeof sqliteStore.setBusyTimeoutMs === "function") sqliteStore.setBusyTimeoutMs(5000); }
    publishOwnerLease(ownerFence.leaseExpiresAt);
    noteLeaseWrite("keeper");
    return;
  } catch (error) {
    const leaseExpiresAt = currentOwnerLeaseExpiresAt();
    const lapsed =
      (error && error.code === "PERSISTENCE_OWNER_STALE") ||
      !Number.isFinite(leaseExpiresAt) ||
      Date.now() >= leaseExpiresAt;
    if (isBusyError(error)) {
      // L3 + L1b: a busy renewal is counted, short of lease it is said once a minute, and it is retried soon instead of a full interval later.
      leaseStats.renewBusySkipped += 1;
      const left = leaseExpiresAt - Date.now();
      if (ownerRenewMs > 0 && left < ownerRenewMs && Date.now() - lastLeaseWarnAtMs >= 60000) {
        lastLeaseWarnAtMs = Date.now();
        try { console.warn(`[PersistenceLease] ${ownerFence && ownerFence.ownerRole}: a lease renewal was busy (another writer holds the lock) and only ${Math.max(0, Math.round(left))} ms of lease are left; retrying in ${OWNER_RENEW_RETRY_MS} ms`); } catch (_error) { /* diagnostics only */ }
      }
      armOwnerRetry(leaseMs);
      postLeaseStats(true);
    }
    // Still inside the lease: the next tick retries and nobody needs telling.
    if (!lapsed) return;

    const outcome = reclaimOwnerLease(leaseMs);
    if (outcome === "superseded") {
      reportOwnerError(error);
      return;
    }
    if (outcome === "unreachable") armOwnerRetry(leaseMs);
    parentPort.postMessage({
      type: "owner-recovered",
      recovered: outcome === "recovered",
      ownerRole: ownerFence && ownerFence.ownerRole,
      ownerEpoch: ownerFence && ownerFence.epoch,
      leaseExpiresAt: currentOwnerLeaseExpiresAt(),
      error: error && error.message ? error.message : String(error),
    });
  }
}

function renewOwnerLease(leaseMs) {
  if (Atomics.compareExchange(ownerRenewalControl, 0, 0, OWNER_RENEWAL_ACTIVE) !== 0) {
    if (renewalStopping()) stopOwnerRenewal();
    return;
  }
  try {
    renewOwnerLeaseNow(leaseMs);
  } finally {
    Atomics.and(ownerRenewalControl, 0, ~OWNER_RENEWAL_ACTIVE);
    Atomics.notify(ownerRenewalControl, 0);
    if (renewalStopping()) stopOwnerRenewal();
  }
}

function startOwnerRenewal(configuration) {
  if (!configuration || !ownerFence) return;
  const leaseMs = Number(configuration.leaseMs);
  const renewMs = Number(configuration.renewMs);
  if (
    !Number.isSafeInteger(leaseMs) ||
    !Number.isSafeInteger(renewMs) ||
    renewMs <= 0 ||
    renewMs >= leaseMs
  ) {
    const error = new TypeError("invalid persistence owner lease keeper timing");
    error.code = "PERSISTENCE_OWNER_RENEW_INTERVAL_INVALID";
    reportOwnerError(error);
    return;
  }
  publishOwnerLease(ownerFence.leaseExpiresAt);
  ownerRenewMs = renewMs;
  // L1: production roles refresh the lease inside the write txns they already hold (sqliteStore.refreshOwnerLeaseInTxn); a keeper that is stopping refreshes nothing (R35 C1).
  if (typeof sqliteStore.setInTxnLeaseRefresh === "function") sqliteStore.setInTxnLeaseRefresh({ leaseMs, renewMs, isStopped: renewalStopping });
  if (ownerRenewTimer) return;
  ownerRenewTimer = setInterval(() => renewOwnerLease(leaseMs), renewMs);
  if (typeof ownerRenewTimer.unref === "function") ownerRenewTimer.unref();
}

startOwnerRenewal(workerData.ownerLease);

function complete() {
  // One unit of work finished (committed or failed). Decrement and wake any
  // main-thread drainer blocked in Atomics.wait.
  Atomics.sub(counters, PENDING_WRITE_INDEX, 1);
  Atomics.notify(counters, PENDING_WRITE_INDEX);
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

function reportWriteError(message, error) {
  if (!blockedByTable.has(message.table)) {
    blockedByTable.set(message.table, message.operationId);
  }
  Atomics.add(counters, FAILED_WRITE_INDEX, 1);
  parentPort.postMessage({
    type: "error",
    operationId: message.operationId,
    table: message.table,
    error: error && error.message ? error.message : String(error),
  });
}

function applyWrite(message) {
  if (
    !Number.isSafeInteger(message.operationId) ||
    message.operationId <= 0 ||
    typeof message.table !== "string"
  ) {
    throw new Error("persistence write requires an exact operationId and table");
  }
  const blockedOperationId = blockedByTable.get(message.table);
  if (blockedOperationId !== undefined) {
    throw new Error(
      `persistence table ${message.table} is blocked by failed operation ${blockedOperationId}`,
    );
  }

  // The journaled batch must equal this message exactly. The store compares it
  // inside the apply transaction, parsing the payload once. A null result means
  // synchronous reconciliation applied and deleted the row before this queued
  // message ran. Reporting this exact identity as complete is safe; the
  // controller already released it and ignores the stale success.
  const upserts = copyUpserts(message.upserts);
  const deletes = copyDeletes(message.deletes);
  const applied = sqliteStore.applyPersistenceOperation(
    message.operationId,
    message.table,
    ownerFence,
    { upserts, deletes },
  );
  // R38 06:26 C-1a + 06:49 F1: the journaled lane is not the world role's npcRuntimeState path (index.js's flush returns
  // at the direct lane first), but if it ever carries npc rows the flight map must follow the COMMITTED batch, or a later
  // plan could skip a mover merge. Guarded: a map failure invalidates the map, never the write result. A null result = the
  // same batch was applied earlier by reconciliation, so the update is still exact.
  refreshFlightMapAfterCommit(message.table, upserts, deletes);
  return applied;
}

sqliteStore.onRejectedRows((rows) => parentPort.postMessage({ type: "rejected-rows", rows }));

function finishDeferredWrite(msg) {
  const signal = new Int32Array(msg.signal);
  try {
    const operations = sqliteStore.journalDeferredBatches(msg.batches, ownerFence)
      .map(({ table, operationId, state }) => {
        try {
          if (state !== "applied") {
            if (!sqliteStore.applyPersistenceOperation(operationId, table, ownerFence)) {
              throw new Error(`persistence operation ${operationId} disappeared before apply`);
            }
            publishCommittedLeaseRefresh();   // L1 (R37 S1): this txn refreshed the lease in-txn too; hand the new expiry over after its COMMIT
          }
          return { table, operationId };
        } catch (error) {
          return { table, operationId, error: error.message, code: error.code };
        }
      });
    // R38 06:26 C-1a + 06:49 F1: same belt-and-braces as the "write" lane - if this lane ever carries npcRuntimeState, the
    // flight map follows the committed batch (state "applied" = the same batch was committed earlier, so the update is
    // still exact). Guarded: a map failure invalidates the map, never the deferred write's result.
    for (let i = 0; i < msg.batches.length; i += 1) {
      const batch = msg.batches[i];
      if (!batch || !operations[i] || operations[i].error !== undefined) continue;
      refreshFlightMapAfterCommit(batch.table, batch.upserts, batch.deletes);
    }
    msg.port.postMessage({ operations });
  } catch (error) {
    msg.port.postMessage({ error: error.message, code: error.code });
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    msg.port.close();
    complete();
  }
}

// One direct batch (the former body of the "write-direct" case); a long batch opens the writer gap before the next one.
// `jumped` (X2): this batch ran at a chunk boundary of an EARLIER chunked batch; it never moves the highest-committed slot (that slot
// means "everything up to here is durable"), it answers its own waiter through DIRECT_JUMPED_SLOT.
function runWriteDirect(msg, gapWaitedMs = 0, gapCut = false, jumped = false) {
  try {
    applyingDirect = true;
    publishFoldGate();
    const applyStartedAt = performance.now();
    const busy = applyDirect(msg);
    publishCommittedLeaseRefresh();
    // F3 R4: a test-only kill point right after a JUMPED batch committed and before its ack (the crash prefix this row proves).
    if (jumped) jumpCrashPoint(msg.table);
    const applyMs = performance.now() - applyStartedAt;
    // 93 V3 (coord FINAL): one always-on WARN for a plain npc txn over 1 s, with its named route and size.
    if (plainNpcTxn !== null && applyMs >= SLOW_NPC_TXN_MS) {
      reportSlowNpcTxn(plainNpcTxn.path, msg.seq, Math.round(applyMs), plainNpcTxn.rows, plainNpcTxn.bytes,
        plainNpcTxn.adds, plainNpcTxn.deletes);
    }
    if (!jumped && WRITER_GAP_MS > 0 && applyMs >= WRITER_GAP_AFTER_MS) { gapArmedAt = performance.now(); gapUntil = gapArmedAt + WRITER_GAP_MS; }
    if (directState) {
      if (!jumped) Atomics.store(directState, 0, BigInt(msg.seq));
      else if (directState.length > DIRECT_JUMPED_INDEX) Atomics.store(directState, DIRECT_JUMPED_INDEX, BigInt(msg.seq));
    }
    directEvent();
    parentPort.postMessage({ type: "direct-complete", seq: msg.seq, table: msg.table, applyMs, busyRetries: busy.retries, busyWaitMs: busy.waitedMs,
      gapWaitedMs: Math.round(gapWaitedMs), gapCut, ...(jumped ? { jumped: true } : {}), ...(jumped && msg.jumpable === true ? { smallJump: true } : {}) });
  } catch (error) {
    markDirectFailed(msg, error);
  } finally {
    applyingDirect = false;
    publishFoldGate();
    complete();
  }
}
function markDirectFailed(msg, error) {
  if (directFailedSeq === 0) {
    directFailedSeq = msg.seq;
    // Before the failed seq, so a waiter that sees the failure sees its cause.
    if (directState && directState.length > 3) {
      Atomics.store(directState, 3, isBusyError(error) ? 1n : 0n);
    }
  }
  if (directState) Atomics.store(directState, 1, BigInt(directFailedSeq));
  directEvent();
  Atomics.add(counters, FAILED_WRITE_INDEX, 1);
  parentPort.postMessage({
    type: "direct-error", seq: msg.seq, table: msg.table,
    error: error && error.message ? error.message : String(error),
  });
}

// ── X2 chunked apply (R33 21:19 / 21:30; W6 design sec 18) ───────────────────────────────────────────────────────────────────────────
// A batch of a CHUNK table (world: miningRuntimeState, dungeonRuntimeState) is applied as several short transactions instead of one
// that can run 4-14 s. Each chunk is whole rows only, <= CHUNK_MAX_BYTES of upsert JSON and <= CHUNK_MAX_ROWS rows (upserts + deletes)
// (93 P2: 256 KB / 8 rows by default, down from 1 MB / 32 - see the controller's workerData);
// one row bigger than the budget is its own chunk. Order: non-entity rows first (counters / skeleton; the dungeon's nextInstanceSequence
// first of all), then entity upserts, then deletes; the dungeon's universeReconcileMeta rides in the LAST chunk. Between chunks the
// worker yields to its event loop, so port messages arrive; if the game thread is blocked on a batch of JUMP_TABLES and everything
// queued ahead of it is a chunk-table batch, that batch commits right there. Same-table batches never jump. The batch is acknowledged
// ONCE, after its last chunk (direct-complete, completed slot): no early acknowledgment. A failed chunk = today's loud path; chunks
// already committed stay (rows are idempotent), the batch counts as failed and is re-sent whole after the lane reset.
// A batch with one chunk takes the unchanged runWriteDirect path. No chunk tables (rollback env) = byte-identical to before.
const DIRECT_WAITED_INDEX = 5;   // seq a game-thread waitDirect is blocked on (0 = none)
const DIRECT_JUMPED_INDEX = 6;   // seq of the last batch that jumped and committed
// F3 (go1q 77b, 7 Dec): W2 small-fence jump. The main thread marks a player-mining batch 'jumpable' at post (caller allowlist,
// <=2 rows / <=64 KB, no pending dep-table batch); the worker only honours the flag. Two switches, resolved by the controller:
// JUMP_SMALL = EVEJS_DIRECT_JUMP_SMALL ('' / 0 = off = today's behaviour), JUMP_SMALL_NPC = EVEJS_DIRECT_JUMP_NPC (W2: jump at an
// npc train's chunk boundary; only with this switch, and only past queued npc/chunk batches - never past another plain batch).
const JUMP_SMALL = workerData.directJumpSmall === true;
const JUMP_SMALL_NPC = workerData.directJumpNpc === true;
const NPC_TABLE = "npcRuntimeState";   // R1 n1: the split-storage table that has its OWN chunk path (never the X2 one)
const CHUNK_TABLES = new Set(Array.isArray(workerData.directChunkTables) ? workerData.directChunkTables.map(String) : []);
const JUMP_TABLES = new Set(Array.isArray(workerData.directJumpTables) ? workerData.directJumpTables.map(String) : []);
const CHUNK_MAX_BYTES = Number.isFinite(workerData.directChunkMaxBytes) && workerData.directChunkMaxBytes > 0 ? workerData.directChunkMaxBytes : 262144;
const CHUNK_MAX_ROWS = Number.isFinite(workerData.directChunkMaxRows) && workerData.directChunkMaxRows > 0 ? workerData.directChunkMaxRows : 8;
// P2 R38 06:03 B-1: whole closures PACK together up to this byte budget (and CHUNK_MAX_ROWS) - a closure is never split, and
// a closure bigger than the budget goes alone (counted). One closure per txn would mean 2,600 txns per owner-size batch.
const NPC_CLOSURE_BYTES = Number.isFinite(workerData.directChunkNpcClosureBytes) && workerData.directChunkNpcClosureBytes > 0
  ? workerData.directChunkNpcClosureBytes : 262144;
const CHUNK_ROW_SEP = "\u001f";
const CHUNK_FIRST_KEYS = ["nextInstanceSequence", "version"];
const CHUNK_LAST_KEYS = {
  dungeonRuntimeState: ["universeReconcileMeta"],
  // A cut between chunks must leave the startup redraw eligible to retry.
  miningRuntimeState: ["beltGenerationsKept"],
};
function planChunks(table, rows, deletes) {
  const lastKeys = new Set(CHUNK_LAST_KEYS[table] || []);
  const first = [], plain = [], entities = [], last = [];
  for (const row of rows) {
    if (lastKeys.has(row[0])) last.push(row);
    else if (row[0].includes(CHUNK_ROW_SEP)) entities.push(row);
    else if (CHUNK_FIRST_KEYS.includes(row[0])) first.push(row);
    else plain.push(row);
  }
  const chunks = [];
  let cur = { upserts: [], deletes: [], bytes: 0 };
  const room = (bytes) => cur.upserts.length + cur.deletes.length === 0 ||
    (cur.upserts.length + cur.deletes.length < CHUNK_MAX_ROWS && cur.bytes + bytes <= CHUNK_MAX_BYTES);
  const flush = () => { if (cur.upserts.length + cur.deletes.length > 0) chunks.push(cur); cur = { upserts: [], deletes: [], bytes: 0 }; };
  for (const row of [...first, ...plain, ...entities]) {
    const bytes = row[0].length + row[1].length;
    if (!room(bytes)) flush();
    cur.upserts.push(row); cur.bytes += bytes;
  }
  for (const key of deletes) {
    if (!room(key.length)) flush();
    cur.deletes.push(key); cur.bytes += key.length;
  }
  flush();
  if (last.length) {
    // the reconcile record goes in the final chunk (atomic with, or after, the last instance row), in a chunk of its own when that is full
    for (const row of last) {
      const bytes = row[0].length + row[1].length;
      let c = chunks[chunks.length - 1];
      if (!c || c.upserts.length + c.deletes.length >= CHUNK_MAX_ROWS || c.bytes + bytes > CHUNK_MAX_BYTES) { c = { upserts: [], deletes: [], bytes: 0 }; chunks.push(c); }
      c.upserts.push(row); c.bytes += bytes;
    }
  }
  return chunks;
}
function yieldToLoop(fn) {
  if (typeof setImmediate === "function") setImmediate(fn); else setTimeout(fn, 0);
}
function chunkCrashPoint(table, k) {
  if (typeof sqliteStore.directChunkCrashPoint === "function") sqliteStore.directChunkCrashPoint(table, k);
}
function jumpCrashPoint(table) {
  if (typeof sqliteStore.directJumpCrashPoint === "function") sqliteStore.directJumpCrashPoint(table);
}
// Returns null (take the plain path) or a task for the chunked path.
function chunkedTaskFor(msg) {
  if (CHUNK_TABLES.size === 0 || !CHUNK_TABLES.has(msg.table)) return null;
  // R1 n1: npcRuntimeState is a split-storage table (manifest + counts + mirror/cold pairs). It is chunked ONLY by the
  // npc path below, whose per-row classification keeps the manifest/adds/deletes/non-allowlisted rows in one final txn.
  // A chunk list that names it (an operator env edit) is ignored here rather than chunking it whole-row X2 style.
  if (msg.table === NPC_TABLE) return null;
  if (!Number.isSafeInteger(msg.seq)) return null;
  let rows, gone;
  try { rows = copyUpserts(msg.upserts); gone = copyDeletes(msg.deletes); } catch (error) { return null; }   // the plain path reports it
  const plan = planChunks(msg.table, rows, gone);
  if (plan.length <= 1) return null;
  return (gapWaitedMs, gapCut) => startChunked(msg, plan, gapWaitedMs, gapCut);
}
function startChunked(msg, plan, gapWaitedMs, gapCut, npc = null) {
  const run = { msg, plan, k: 0, applyMs: 0, maxChunkMs: 0, retries: 0, waitedMs: 0, jumped: 0, smallJumps: 0, gapWaitedMs, gapCut, done: false,
    npc, npcFinalMs: 0, startedAt: performance.now(), npcGapMs: 0 };
  activeChunk = run;
  publishFoldGate();
  advanceChunked(run, false);
}
function applyChunk(run) {
  const chunk = run.plan[run.k];
  const final = run.npc !== null && run.k === run.plan.length - 1;
  const t0 = performance.now();
  try {
    if (directFailedSeq !== 0 && run.k === 0) throw new Error(`direct write ${run.msg.seq} blocked behind failed batch ${directFailedSeq}`);
    // T2 (R37 02:31): the npc batch's own totals ride in its final txn's slow-txn record, beside that txn's groups/topDocs.
    // 93 V3: every npc txn's record also carries its path (chunk / final), so no slow save is unattributed.
    const diag = final ? { npcPath: "final", npcBatchChunks: run.plan.length - 1, npcFinalRows: chunk.upserts.length + chunk.deletes.length,
      npcFinalBytes: chunk.bytes, npcScanMs: Math.round(run.npc.scanMs), rowsMovedByFC: run.npc.moved, npcAdds: run.npc.adds,
      npcTrainMs: Math.round(performance.now() - run.startedAt), npcGapMs: Math.round(run.npcGapMs),
      npcLookupMs: Math.round(run.npc.lookupMs || 0), npcPlanFallbacks, npcScanIds: run.npc.scanIds || 0,
      npcClosures: run.npc.closures || 0, npcBigClosures: run.npc.bigClosures || 0, npcLooseClosureRows: run.npc.looseClosureRows || 0,
      npcMemberReads: run.npc.memberReads || 0, npcMemberReadMs: Math.round(run.npc.memberReadMs || 0),
      npcFlightMapWarmMs: run.npc.flightMapWarmMs || 0, npcFlightMapFlights: run.npc.flightMapFlights || 0,
      npcFlightMapMisses: run.npc.flightMapMisses || 0 } : (run.npc !== null ? { npcPath: "chunk" } : null);
    // D2: the FINAL txn runs its deletes first and the manifest/meta upserts last (splitStorage's own order).
    // R0b: finalTxn marks that txn's post-commit r0-topdocs record, so the FINAL docs (flat rows included) are named as such.
    const busy = applyDirect({ seq: run.msg.seq, table: run.msg.table, upserts: chunk.upserts, deletes: chunk.deletes, diag, deletesFirst: final, finalTxn: final });
    const ms = performance.now() - t0;
    run.retries += busy.retries; run.waitedMs += busy.waitedMs;
    run.applyMs += ms;
    // 93 V3: one always-on WARN when a single npc txn (a chunk or the FINAL) is over 1 s.
    if (run.npc !== null && ms >= SLOW_NPC_TXN_MS) {
      reportSlowNpcTxn(final ? "final" : "chunk", run.msg.seq, Math.round(ms),
        chunk.upserts.length + chunk.deletes.length, chunkBytesOf(chunk), final ? run.npc.adds : 0, chunk.deletes.length);
    }
    // T2: maxChunkMs is the slowest UPDATE chunk; the final txn's cost is reported on its own (npcFinalMs).
    if (final) run.npcFinalMs = ms;
    else if (ms > run.maxChunkMs) run.maxChunkMs = ms;
    // D4 (R37 02:19: "at EVERY chunk boundary ... a real window"): arm the writer gap after an npc chunk, so a foreign
    // process polling for the write lock gets a window at the next boundary (the continuation in advanceChunked waits it
    // out). Never while a sync waiter is blocked. Cost cap (W5 30 Nov): gap = min(WRITER_GAP_MS, this chunk's own time)
    // and none for a chunk under 50 ms, so the gap's share of the train stays <= 50 %; trainMs and gapTotalMs ride on the
    // batch's T2 record so R37 sees the trade.
    if (run.npc !== null && !final && WRITER_GAP_MS > 0 && syncWaiters() === 0) {
      const gapMs = Math.min(WRITER_GAP_MS, Math.round(ms));
      if (gapMs >= 50) {
        gapArmedAt = performance.now();
        gapUntil = gapArmedAt + gapMs;
        run.npcGapMs += gapMs;
      }
    }
    run.k += 1;
    chunkCrashPoint(run.msg.table, run.k);
    return true;
  } catch (error) {
    run.done = true; activeChunk = null;
    publishFoldGate();
    markDirectFailed(run.msg, error);
    complete();
    armBacklog();
    return false;
  }
}
function advanceChunked(run, sync) {
  while (!run.done) {
    if (!applyChunk(run)) return;
    if (run.k >= run.plan.length) { finishChunked(run); return; }
    if (!sync) {
      const resume = () => { if (run.done) return; jumpWaitedBatch(run); advanceChunked(run, false); };
      // D4 (R37 02:19/02:28 F-B): after a slow npc chunk the next one waits the writer gap, so a FOREIGN process polling
      // for the write lock gets a real window at the boundary. Never while a sync waiter is blocked (gapOpen checks it).
      if (run.npc !== null && gapOpen()) setTimeout(resume, Math.max(1, Math.ceil(gapUntil - performance.now())));
      else yieldToLoop(resume);
      return;
    }
  }
}
function finishChunked(run) {
  run.done = true; activeChunk = null;
  publishFoldGate();
  try {
    const msg = run.msg;
    if (WRITER_GAP_MS > 0 && run.maxChunkMs >= WRITER_GAP_AFTER_MS) { gapArmedAt = performance.now(); gapUntil = gapArmedAt + WRITER_GAP_MS; }
    const last = run.plan[run.plan.length - 1];
    // T2 (R37 02:31): the npc train's own counters, so the boot scores the train and not only the worst txn.
    const npc = run.npc === null ? {} : {
      npcChunks: run.plan.length - 1, npcFinalRows: last.upserts.length + last.deletes.length, npcFinalBytes: last.bytes,
      npcFinalMs: Math.round(run.npcFinalMs), npcScanMs: Math.round(run.npc.scanMs), rowsMovedByFC: run.npc.moved, npcAdds: run.npc.adds,
      npcTrainMs: Math.round(performance.now() - run.startedAt), npcGapMs: Math.round(run.npcGapMs),
      npcLookupMs: Math.round(run.npc.lookupMs || 0), npcPlanFallbacks, npcFinalTopClass: run.npc.finalTopClass || null, npcScanIds: run.npc.scanIds || 0,
      npcClosures: run.npc.closures || 0, npcBigClosures: run.npc.bigClosures || 0, npcLooseClosureRows: run.npc.looseClosureRows || 0,
      npcMemberReads: run.npc.memberReads || 0, npcMemberReadMs: Math.round(run.npc.memberReadMs || 0),
      npcFlightMapWarmMs: run.npc.flightMapWarmMs || 0, npcFlightMapFlights: run.npc.flightMapFlights || 0,
      npcFlightMapMisses: run.npc.flightMapMisses || 0,
      // F3 W2: how many jumpable fences this train let through at its own chunk boundaries (0 on dev / with the switch off).
      npcSmallJumps: run.smallJumps,
    };
    if (run.npc !== null && NPC_DIAG) {
      console.warn(`[persistence-worker] npc-chunk-batch seq=${msg.seq} rows=${msg.upserts.length} deletes=${msg.deletes.length} ` +
        `chunks=${run.plan.length - 1} maxChunkMs=${Math.round(run.maxChunkMs)} finalRows=${npc.npcFinalRows} finalBytes=${npc.npcFinalBytes} ` +
        `finalMs=${npc.npcFinalMs} finalTopClass=${npc.npcFinalTopClass || "none"} scanMs=${npc.npcScanMs} fcMoved=${npc.rowsMovedByFC} adds=${npc.npcAdds} trainMs=${npc.npcTrainMs} gapMs=${npc.npcGapMs} ` +
        `lookupMs=${npc.npcLookupMs} planFallbacks=${npc.npcPlanFallbacks} closures=${npc.npcClosures} ` +
        `bigClosures=${npc.npcBigClosures} looseClosureRows=${npc.npcLooseClosureRows} scanIds=${npc.npcScanIds} memberReads=${npc.npcMemberReads} ` +
        `memberReadMs=${npc.npcMemberReadMs} mapWarmMs=${npc.npcFlightMapWarmMs} mapFlights=${npc.npcFlightMapFlights} mapMisses=${npc.npcFlightMapMisses}`);
    }
    // ONE acknowledgment, after the last chunk
    if (directState) Atomics.store(directState, 0, BigInt(msg.seq));
    directEvent();
    parentPort.postMessage({ type: "direct-complete", seq: msg.seq, table: msg.table, applyMs: run.applyMs, busyRetries: run.retries, busyWaitMs: run.waitedMs,
      gapWaitedMs: Math.round(run.gapWaitedMs), gapCut: run.gapCut, chunks: run.plan.length, maxChunkMs: run.maxChunkMs, jumpedBatches: run.jumped,
      smallJumps: run.smallJumps, ...npc });
  } finally {
    complete();
    armBacklog();
  }
}
// At a chunk boundary: run the batch a game-thread fence is blocked on, if its table may jump and every batch queued ahead of it is
// itself a chunk-table batch (it never passes an npc / items / economy batch or a lane reset).
// D3/D8 (R37 02:28 F-B): an npc train never lets anything jump past it (its manifest justifies the rows a stock write would land
// on) and it never jumps itself; an npc batch queued ahead of a waiter blocks that waiter's jump (D8 default JUMP_NPC empty).
// F3 W2 (go1q 77b): a batch the main thread marked 'jumpable' may also jump at an npc train's NON-final chunk boundary (own
// EVEJS_DIRECT_JUMP_NPC switch) - past queued npc/chunk batches only, never past another plain batch, a lane reset or a batch of
// its own table; and only as the plain runWriteDirect task (a chunked task would overwrite activeChunk). The npc batch itself
// never jumps. Rows R2/R3/R8/R9.
function jumpWaitedBatch(run) {
  if ((JUMP_TABLES.size === 0 && !JUMP_SMALL) || !directState || directState.length <= DIRECT_JUMPED_INDEX) return;
  const waited = Number(Atomics.load(directState, DIRECT_WAITED_INDEX));
  if (!waited) return;
  const at = directBacklog.findIndex(task => task.meta && task.meta.seq === waited);
  if (at < 0) return;
  const meta = directBacklog[at].meta;
  const small = JUMP_SMALL && meta.jumpable === true;
  if (!small && !JUMP_TABLES.has(meta.table)) return;
  // D3/D8 as before: an npc train lets NOTHING jump past it - except a W2 flagged fence, behind its own switch.
  if (run.npc !== null && !(small && JUMP_SMALL_NPC)) return;
  if (small) {
    if (meta.plain !== true || meta.table === NPC_TABLE) return;   // C3: plain task only; an npc batch never jumps
    if (run.msg.table === meta.table) return;                      // C3: never past the active train's own table (R8)
  }
  for (let i = 0; i < at; i += 1) {
    const ahead = directBacklog[i].meta;
    if (!ahead) return;                                            // a direct-reset / lane task: no jump past it
    if (ahead.table === meta.table) return;                        // C3 same-table FIFO, active or queued (R2)
    if (small && run.npc !== null && JUMP_SMALL_NPC && ahead.table === NPC_TABLE) continue;   // W2: past a queued npc batch (D8 proof)
    if (!CHUNK_TABLES.has(ahead.table)) return;
  }
  const task = directBacklog.splice(at, 1)[0];
  run.jumped += 1;
  if (small) run.smallJumps += 1;
  task(0, false, true);
}
// close: finish every started chunked batch and every queued one, in order, without yielding
function drainDirectForClose() {
  while (activeChunk || directBacklog.length > 0) {
    if (activeChunk) advanceChunked(activeChunk, true);
    else directBacklog.shift()(0, true);
  }
}
function resetDirectLane() {
  directFailedSeq = 0;
  if (directState) Atomics.store(directState, 1, 0n);
  if (directState && directState.length > 3) Atomics.store(directState, 3, 0n);
}

// ── R1 n1 (R37 02:31 T1/T2; design sec 7-14): npcRuntimeState chunked apply, per-row classification ─────────────────────
// npcRuntimeState is a split-storage table for MANY owners (economy, living universe, ambient traffic): its manifest, the
// collection counts, the cold/main pairs and the actor->flight mirror must land in ONE transaction with every add and
// delete (D1/D2). So the worker classifies EVERY row (F-A, never per batch):
//   delete                                              -> FINAL txn (counts move there)
//   upsert whose key is absent (an add)                 -> FINAL txn
//   upsert of a class not in NPC_CLASSES / no row sep   -> FINAL txn (meta/manifest/unknown); P2 closure and naming
//                                                          classes go to the closure planner instead (the P2 block below)
//   upsert that names an id added in this batch (F-C/T1) -> FINAL txn (a referrer must not outrun its target)
//   every other upsert (existing key, allowlisted class)-> a chunk
// The chunks commit first (each its own short txn, the writer lock released + the event loop yielded at every boundary);
// the FINAL txn (adds, deletes, non-allowlisted rows, manifest/meta last) commits after the last chunk; the batch is
// acknowledged once, after FINAL. Chunks are whole rows only: <= CHUNK_MAX_BYTES of upsert JSON and <= CHUNK_MAX_ROWS,
// a bigger row alone (one ~1 MB stock doc = one chunk, its own bounded cost). EVEJS_DIRECT_CHUNK_NPC_CLASSES='' = no
// npc chunking = today's single transaction, byte-identical. A failed chunk = today's loud path (lane held, the whole
// batch re-sent; rows are idempotent). No jump past an npc train (D3/D8).
const NPC_CLASSES = new Set(Array.isArray(workerData.directChunkNpcClasses) ? workerData.directChunkNpcClasses.map(String) : []);
// R0 diag flag (EVEJS_DELETE_KEY_CLASSES=1, resolved by the controller so this file keeps touching no `process` in a bare sandbox).
const NPC_DIAG = workerData.directDiagKeyClasses === true;
// R37 R-1(b): planner fallbacks (a lookup error that is not a missing table) are counted cumulatively and reported in every
// npc train's T2 fields, so the boot must show 0; each fallback is one loud WARN and one npc-plan-fallback message.
let npcPlanFallbacks = 0;
// The three split-storage manifest rows of this table: they go LAST among the FINAL upserts (D2; the txn is atomic, so a
// crash between chunks and FINAL sees the previous complete manifest/meta pair, and counts move only with adds/deletes).
const NPC_MANIFEST_KEYS = new Set(["livingEconomyStorageV2", "livingUniverseStorageV2", "ambientTrafficStorageV2"]);
// F-C bound (R37 02:28): past this many adds the batch goes whole rather than scanning 34 MB per added id.
const NPC_ADD_SCAN_CAP = 200;
// R38 Q5: the content scan matches ids ADDED and DELETED in the same batch; a batch whose id set is over this cap is applied
// whole with a WARN (a pathological delete set must not make the scan unbounded). Adds keep their own stricter cap.
const NPC_SCAN_TOKEN_CAP = 2000;
// P2 (D7 mirror closure, DESIGN-n1 sec 9 / DESIGN R2 part (b)): flight/actor/cold and encounter/retirement rows are chunked
// as atomic CLOSURES (one flight + its cold + the actors naming it + their cold + the encounters/retirements naming it).
// On by default; EVEJS_DIRECT_CHUNK_NPC_CLOSURES='' (resolved by the controller) keeps them whole in the FINAL txn like
// before. A closure unit is never split; units pack up to this many bytes (a bigger unit goes alone, counted).
const NPC_CLOSURES = workerData.directChunkNpcClosures !== false;
// W5 30 Nov + R38 06:03 B-1: closures reuse the existing caps and PACK together (NPC_CLOSURE_BYTES / CHUNK_MAX_ROWS); a
// closure bigger than the caps goes alone and is counted. The caps never split a closure - the packer flushes only between
// whole units, so a closure stays one atomic transaction boundary.
// The closure builder is required LAZILY: sandboxed worker tests stub require() with a fixed dependency list, and they never
// run the npc planner (no allowlist in workerData), so this module is only loaded on a real world worker.
let closurePlannerModule = null;
function closurePlanner() {
  if (closurePlannerModule === null) closurePlannerModule = require("./npcClosurePlan");
  return closurePlannerModule;
}
function npcClassOf(key) {
  const text = String(key);
  const cut = text.indexOf(CHUNK_ROW_SEP);
  return cut >= 0 ? text.slice(0, cut) : null;
}
function npcEntityID(key) {
  const text = String(key);
  const cut = text.indexOf(CHUNK_ROW_SEP);
  return cut >= 0 ? text.slice(cut + 1) : text;
}
// R0b (diag): the class of the largest FINAL upsert, so the npc-chunk-batch line names what the FINAL txn actually carries
// (the telemetry singleton and the MineralPolicy flat row are FINAL rows with no separator; the class is then the whole key).
function finalTopClassOf(rows) {
  let top = null;
  let topBytes = -1;
  for (const row of rows) {
    const bytes = typeof row[1] === "string" ? row[1].length : 0;
    if (bytes <= topBytes) continue;
    topBytes = bytes;
    top = npcClassOf(row[0]) || String(row[0]).slice(0, 48);
  }
  return top;
}
// ── R38 06:07 C-1 (30 Nov): the flight -> stored actorIDs map ────────────────────────────────────────────────────────────
// The planner needs each batch flight's STORED actorIDs (membership is stored on BOTH sides; a mover must land its old and
// new flight closures in one chunk). One typed-VIEW read per batch flight was ~1.4 ms x 2,800 = ~4 s in the PLAN phase, and
// queued game-thread fences wait the plan out. npcRuntimeState has ONE writer (this worker), so a map warmed once at worker
// start as a READER (below: after sqliteStore.init, outside any txn - a store loaded before the worker started is already
// on disk; the plan's call is only a safety net for a cold map) and updated from this worker's own committed flight
// upserts/deletes is exact; a miss falls back to the stored read and is counted (R38 06:53).
let flightActorIDs = null;        // Map<string flightID, string[] actorIDs>; null = not warm
let flightMapWarmMs = 0;
let flightMapFlights = 0;
let flightMapMisses = 0;
function parseFlightActorIDs(json) {   // { known, actorIDs }: known=false = unparsable (the map must not guess)
  try {
    const record = JSON.parse(json);
    return { known: true, actorIDs: record && Array.isArray(record.actorIDs) ? record.actorIDs.map(String) : [] };
  } catch (_) {
    return { known: false, actorIDs: [] };
  }
}
function warmFlightMap() {
  if (flightActorIDs !== null) return;
  const startedAt = performance.now();
  const map = new Map();
  let flights = 0;
  try {
    if (typeof sqliteStore.directRowsWithPrefix === "function") {
      const prefix = `${closurePlanner().FLIGHTS}${CHUNK_ROW_SEP}`;
      for (const row of sqliteStore.directRowsWithPrefix(NPC_TABLE, prefix)) {
        const parsed = parseFlightActorIDs(row.json);
        if (!parsed.known) continue;
        map.set(String(row.key).slice(prefix.length), parsed.actorIDs);
        flights += 1;
      }
    }
  } catch (error) {
    // a missing table = a fresh store (every flight arrives as an add); any other error is loud once and leaves the map
    // empty - every flight then falls back to its stored read, correct but as slow as before
    const text = error && error.message ? error.message : String(error);
    if (!/no such table/i.test(text)) console.warn(`[persistence-worker] npc flight map warm FAILED: ${text.slice(0, 200)}`);
  }
  flightActorIDs = map;
  flightMapWarmMs = Math.round(performance.now() - startedAt);
  flightMapFlights = flights;
}
// Called after a COMMITTED direct batch (the direct lane fails the whole batch on a refused row, so no partial application).
function trackCommittedNpcFlights(table, rows, deletes) {
  if (flightActorIDs === null || table !== NPC_TABLE) return;
  const prefix = `${closurePlanner().FLIGHTS}${CHUNK_ROW_SEP}`;
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = row && row[0];
    const text = String(key);
    if (!text.startsWith(prefix)) continue;
    const parsed = parseFlightActorIDs(row[1]);
    if (parsed.known) flightActorIDs.set(text.slice(prefix.length), parsed.actorIDs);
    else flightActorIDs.delete(text.slice(prefix.length));
  }
  for (const key of Array.isArray(deletes) ? deletes : []) {
    const text = String(key);
    if (text.startsWith(prefix)) flightActorIDs.delete(text.slice(prefix.length));
  }
}
// R38 06:49 F1: called only AFTER a commit (the direct ticket, or a committed journaled batch). A map update failure must
// never reach the write result: on ANY failure the map is INVALIDATED (null) so the next plan re-warms with a full reader
// scan — a stale map must never silently skip a mover merge.
function refreshFlightMapAfterCommit(table, rows, deletes) {
  if (flightActorIDs === null) return;   // not warm: nothing to keep in step; the next plan warms before it reads
  try {
    trackCommittedNpcFlights(table, rows, deletes);
  } catch (error) {
    flightActorIDs = null;
    console.warn(`[persistence-worker] npc flight map INVALIDATED after a commit: ` +
      `${error && error.message ? String(error.message).slice(0, 200) : String(error)}`);
  }
}
// T1: an added id matches a payload as a JSON token - a quoted string, or a number with non-digit boundaries (actorID /
// flightID are JSON numbers). A hit only ever moves a row into the FINAL txn (the safe direction; a false positive costs
// one row its chunk).
// A "unit" is atomic: an economy row (one row) or a closure (several rows that must land together). Units pack in batch
// order; a unit bigger than its limit is still placed whole (its own chunk), so a closure is never split across chunks.
function packNpcUnits(units) {
  const chunks = [];
  let current = { upserts: [], deletes: [], bytes: 0, rows: 0 };
  const flush = () => { if (current.rows > 0) chunks.push(current); current = { upserts: [], deletes: [], bytes: 0, rows: 0 }; };
  for (const unit of units) {
    // R38 06:03 B-1 (restores 4a1261f2e's packing): whole units PACK together up to the chunk caps; a closure is never SPLIT
    // (it is the atomic boundary the load checks and the crash rows reason about) and a closure bigger than the closure byte
    // budget goes alone, counted. One closure per txn would be ~2,600 txns for an owner-size batch.
    const limit = unit.closure ? NPC_CLOSURE_BYTES : CHUNK_MAX_BYTES;
    if (current.rows > 0 && (current.rows + unit.rows.length > CHUNK_MAX_ROWS || current.bytes + unit.bytes > limit)) flush();
    for (const row of unit.rows) current.upserts.push(row);
    current.rows += unit.rows.length;
    current.bytes += unit.bytes;
  }
  flush();
  return chunks;
}
// null = take the plain (single-transaction) path; { overCap: true } = the whole batch, adds over the scan bound;
// otherwise { plan: [chunk..., final], scanMs, moved, adds, lookupMs, closures, bigClosures, looseClosureRows }.
function npcPlanFor(msg) {
  let rows, gone;
  try { rows = copyUpserts(msg.upserts); gone = copyDeletes(msg.deletes); } catch (_) { return null; }   // the plain path reports it
  // R38 06:07 C-1: the flight map is warmed at worker start; this is the safety net (a no-op once warm).
  if (flightActorIDs === null && NPC_CLOSURES) warmFlightMap();
  const mapMissesStart = flightMapMisses;
  const startedAt = performance.now();
  const closureModule = closurePlanner();
  const finalRows = [];
  const choosable = [];
  const closureRows = [];
  const storedActorIDsByFlight = new Map();   // W5: flight side of membership, read per flight in the batch
  const addedIds = [];
  let lookupMs = 0;
  let memberReadMs = 0;   // R38 R-P2-3: the stored-flight reads (+ parse) reported as the member-read part of lookupMs
  for (const [key, json] of rows) {
    const keyClass = npcClassOf(key);
    const allowlisted = keyClass !== null && NPC_CLASSES.has(keyClass);
    const closureClass = NPC_CLOSURES && closurePlanner().isClosureClass(keyClass);
    // R38 05:40 (worker WIRING): a NAMING class (encounter / retirement / roamingGroup) must also reach the planner, or a
    // row naming a chunked flight would land in the FINAL txn AFTER that flight's chunk (sec 9 / 18.11 (iv)). The planner
    // joins such a row to the unit it names (one chunk) or, naming no batch flight, leaves it loose = FINAL as before.
    const namingClass = NPC_CLOSURES && closurePlanner().isNamingClass(keyClass);
    const closureRow = closureClass || namingClass;
    // Every row is looked up: T1 needs the added ids of EVERY class (an added flight/actor sits in FINAL but an economy
    // row may name its numeric id). The lookup runs at this batch's lane turn (the lane is FIFO), so an earlier queued
    // add/delete is already on disk. npcLookupMs is reported per batch (R37 R-1c).
    let exists = false;
    let lookupError = null;
    const lookupStartedAt = performance.now();
    try { exists = sqliteStore.directKeyExists(NPC_TABLE, key); } catch (error) { lookupError = error; }
    lookupMs += performance.now() - lookupStartedAt;
    if (lookupError !== null) {
      // R37 R-1(b): a lookup FAILURE must never silently choose one transaction. A missing table means "no stored row yet"
      // (every row is an add -> FINAL -> the plain path anyway); any other error is loud and counted.
      if (!/no such table/i.test(lookupError && lookupError.message ? lookupError.message : String(lookupError))) {
        return { fallback: lookupError && lookupError.message ? lookupError.message : String(lookupError), lookupMs };
      }
      exists = false;
    }
    if (!exists) {
      addedIds.push(npcEntityID(key));
      // an added closure OR naming row belongs to its unit (the planner marks a unit with an add FINAL, so its other rows
      // land with it); an added naming row that names no batch flight is loose = FINAL either way
      if (closureRow) closureRows.push({ key, json, exists: false });
      else finalRows.push([key, json]);
      continue;
    }
    if (closureRow) {
      closureRows.push({ key, json, exists: true });
      // W5 30 Nov: a flight's STORED row carries its actorIDs; the closure planner unions the old and new flight of an actor
      // that MOVED between flights (membership is stored on both sides). R38 06:07 C-1: the warm map answers it; only a miss
      // pays the typed-view read (counted), and a warm miss caches what it read.
      if (keyClass === closureModule.FLIGHTS) {
        const id = String(npcEntityID(key));
        const readStartedAt = performance.now();
        let stored = flightActorIDs !== null ? flightActorIDs.get(id) : undefined;
        if (stored === undefined) {
          flightMapMisses += 1;
          let json2 = null;
          try { json2 = sqliteStore.directRowJson(NPC_TABLE, key); } catch (error) {
            // R38 06:53 (b): a stored-member read that THROWS must never be silent - the membership would be unknown and a
            // mover merge skipped. The map is invalidated (the next plan re-warms) and the failure is reported.
            flightActorIDs = null;
            console.warn(`[persistence-worker] npc flight member read FAILED: ` +
              `${error && error.message ? String(error.message).slice(0, 200) : String(error)}`);
          }
          const parsed = json2 === null ? null : parseFlightActorIDs(json2);
          if (parsed !== null && parsed.known) {
            stored = parsed.actorIDs;
            if (flightActorIDs !== null) flightActorIDs.set(id, stored);
          }
        }
        if (stored !== undefined) storedActorIDsByFlight.set(id, stored);
        // R38 R-P2-3: the read + parse is timed into BOTH lookupMs (unchanged meaning: everything the planner reads) and
        // memberReadMs (the member-read component, so the boot/rows can see its share of the plan phase).
        const readMs = performance.now() - readStartedAt;
        lookupMs += readMs;
        memberReadMs += readMs;
      }
      continue;
    }
    if (!allowlisted) { finalRows.push([key, json]); continue; }
    choosable.push([key, json]);
  }
  if (addedIds.length > NPC_ADD_SCAN_CAP) return { overCap: true, adds: addedIds.length, tokens: addedIds.length };
  // R38 Q5: the token set is every id ADDED and every id DELETED in this batch (T1: quoted or numeric JSON token matching).
  // A row naming a deleted id is a referrer too - it moves to FINAL with the delete.
  const deletedIds = gone.map(npcEntityID);
  const scanIds = [...addedIds, ...deletedIds];
  if (scanIds.length > NPC_SCAN_TOKEN_CAP) return { overCap: true, adds: addedIds.length, tokens: scanIds.length };
  // R38 R-P2-3: the scan ids are a Set and each payload is tokenized ONCE (its id tokens into a Set, T1 semantics), so
  // testing the id set is membership checks - not one substring scan of the payload per id (at owner size that is ~180
  // ids x ~20 MB of payload text per batch, all on the worker thread the queued fences wait for).
  const scanIdSet = scanIds.length > 0 ? new Set(scanIds.map(String)) : null;
  // R38 06:07 C-2: membership over one pass of the payload's id-shaped spans, no per-payload Set build (payloadNamesId is
  // pinned equal to payloadIdSet/payloadHitsAnyId by npcClosurePlan.test P2-i).
  const payloadNamesScanId = (json) => closureModule.payloadNamesId(json, scanIdSet);
  let moved = 0;
  let closures = 0;
  let bigClosures = 0;
  let looseClosureRows = 0;
  let plannedMemberReads = 0;
  const units = [];
  if (closureRows.length > 0) {
    // P2 (sec 9): the mirror closure is the atomic unit for flights/actors/cold and their encounters/retirements. A unit
    // that carries an ADD (its key is not stored) goes to FINAL; a unit naming an id added in this batch (F-C/T1) too.
    const planned = closureModule.planNpcClosures(closureRows, gone, { storedActorIDsByFlight });
    closures = planned.units.length;
    plannedMemberReads = planned.memberReads || 0;
    for (const row of planned.loose) { finalRows.push([row.key, row.json]); looseClosureRows += 1; }
    for (const unit of planned.units) {
      const unitRows = unit.rows.map(row => [row.key, row.json]);
      if (unit.final) { for (const row of unitRows) finalRows.push(row); continue; }
      if (scanIdSet && unit.rows.some(row => payloadNamesScanId(row.json))) {
        for (const row of unitRows) finalRows.push(row);
        moved += unitRows.length;
        continue;
      }
      let bytes = 0;
      for (const row of unitRows) bytes += row[0].length + row[1].length;
      if (bytes > NPC_CLOSURE_BYTES || unitRows.length > CHUNK_MAX_ROWS) bigClosures += 1;
      units.push({ closure: true, rows: unitRows, bytes });
    }
  }
  for (const row of choosable) {
    if (scanIdSet && payloadNamesScanId(row[1])) { finalRows.push(row); moved += 1; continue; }
    units.push({ closure: false, rows: [row], bytes: row[0].length + row[1].length });
  }
  const scanMs = performance.now() - startedAt;
  const chunks = packNpcUnits(units);
  if (chunks.length === 0) {
    // 93 F3: this was a SILENT null - a whole batch in one txn with no line. Name the route and its size; the caller
    // warns and counts when the txn is over the chunk caps (a plain txn within the caps is bounded and stays quiet).
    let plainBytes = 0;
    for (const [key, json] of rows) plainBytes += key.length + json.length;
    for (const key of gone) plainBytes += key.length;
    return { plain: "nothing-chunkable", rows: rows.length + gone.length, bytes: plainBytes,
      adds: addedIds.length, deletes: gone.length };
  }
  const manifestLast = [];
  const rest = [];
  for (const row of finalRows) (NPC_MANIFEST_KEYS.has(row[0]) ? manifestLast : rest).push(row);
  const final = { upserts: [...rest, ...manifestLast], deletes: gone, bytes: 0 };
  for (const row of final.upserts) final.bytes += row[0].length + row[1].length;
  // One chunk and an empty FINAL is the same work as today's single transaction: keep the plain path (no extra commit).
  // 93 F3: named, so a single chunk over the caps (a giant row goes alone) is warned and counted instead of silent.
  if (chunks.length === 1 && final.upserts.length === 0 && final.deletes.length === 0) {
    const only = chunks[0];
    return { plain: "one-chunk", rows: only.rows, bytes: only.bytes, adds: addedIds.length, deletes: gone.length };
  }
  return { plan: [...chunks, final], scanMs, moved, adds: addedIds.length, scanIds: scanIds.length, lookupMs,
    finalTopClass: finalTopClassOf(final.upserts),
    memberReadMs, closures, bigClosures, looseClosureRows, memberReads: plannedMemberReads,
    flightMapWarmMs, flightMapFlights, flightMapMisses: flightMapMisses - mapMissesStart };
}
// 93 F3: the size of the ONE txn a plain npc path will commit (rows + serialized bytes), for the warn/counter line.
function plainSizeOf(msg) {
  let rows = 0, bytes = 0;
  if (Array.isArray(msg.upserts)) for (const row of msg.upserts) { rows += 1; bytes += String(row[0]).length + String(row[1]).length; }
  if (Array.isArray(msg.deletes)) for (const key of msg.deletes) { rows += 1; bytes += String(key).length; }
  return { rows, bytes };
}
// 93 V3 (coord FINAL 7 Dec): the ruling's always-on slow-npc-txn line. Without the diagnostics env a >1 s npc txn was
// invisible. ONE WARN per slow txn names its path (plain-nochunk|plain-onechunk|overCap|fallback|chunk|final), the seq
// and its size; the parent counts it in getDirectStats() (npcSlowTxns / npcSlowLastPath / npcSlowLastMs).
const SLOW_NPC_TXN_MS = 1000;
// The plain path's one-txn descriptor: set only around its synchronous runWriteDirect call (this worker is single-threaded).
let plainNpcTxn = null;
function reportSlowNpcTxn(pathTag, seq, ms, rows, bytes, adds, deletes) {
  parentPort.postMessage({ type: "npc-slow-txn", seq, path: pathTag, ms, rows, bytes, adds, deletes });
  console.warn(`[persistence-worker] SLOW NPC TXN ${ms} ms path=${pathTag} seq=${seq} rows=${rows} bytes=${bytes} ` +
    `adds=${adds === null ? "?" : adds} deletes=${deletes}`);
}
function runPlainNpc(msg, pathTag, size, adds, deletes, gapWaitedMs, gapCut, jumped) {
  // 93 V3: tag the txn's diag record with its path (the writeDiagnostics record for a >250 ms applyDirectBatch).
  msg.diag = { ...(msg.diag && typeof msg.diag === "object" ? msg.diag : {}), npcPath: pathTag };
  plainNpcTxn = { path: pathTag, rows: size.rows, bytes: size.bytes, adds, deletes };
  try { runWriteDirect(msg, gapWaitedMs, gapCut, jumped); } finally { plainNpcTxn = null; }
}
function chunkBytesOf(chunk) {
  let bytes = 0;
  for (const [key, json] of chunk.upserts) bytes += String(key).length + String(json).length;
  for (const key of chunk.deletes) bytes += String(key).length;
  return bytes;
}
// Coord FINAL V3 route names: the worker's internal plan names -> the six diag/WARN tags.
const NPC_PLAIN_PATH_TAGS = { "nothing-chunkable": "plain-nochunk", "one-chunk": "plain-onechunk" };
function npcChunkedTaskFor(msg) {
  if (NPC_CLASSES.size === 0 || msg.table !== NPC_TABLE) return null;
  if (!Number.isSafeInteger(msg.seq)) return null;
  // Classified when the task reaches the lane head, not now: the key existence reads must see the batches queued BEFORE
  // this one already committed. The reads take no write lock and the scan is CPU-only on the worker thread.
  return (gapWaitedMs, gapCut, jumped) => {
    const planned = npcPlanFor(msg);
    if (planned && planned.fallback) {
      npcPlanFallbacks += 1;
      const size = plainSizeOf(msg);
      parentPort.postMessage({ type: "npc-plain", seq: msg.seq, route: "fallback", rows: size.rows, bytes: size.bytes,
        overCaps: size.rows > CHUNK_MAX_ROWS || size.bytes > CHUNK_MAX_BYTES });
      console.warn(`[persistence-worker] npc-chunk-plan FELL BACK to one transaction (seq=${msg.seq}): ${planned.fallback}`);
      parentPort.postMessage({ type: "npc-plan-fallback", seq: msg.seq, table: msg.table, error: String(planned.fallback).slice(0, 200) });
      runPlainNpc(msg, "fallback", size, null, Array.isArray(msg.deletes) ? msg.deletes.length : 0, gapWaitedMs, gapCut, jumped === true);
      return;
    }
    if (planned && planned.overCap) {
      // F-C fail-safe (R37 02:28): the added-id scan is bounded. Logged always (rare: boot-time batches are all adds).
      const size = plainSizeOf(msg);
      parentPort.postMessage({ type: "npc-plain", seq: msg.seq, route: "overCap", rows: size.rows, bytes: size.bytes, overCaps: true });
      console.warn(`[persistence-worker] npc-chunk-batch whole: adds=${planned.adds} ids=${planned.tokens} over the scan bound ` +
        `(adds ${NPC_ADD_SCAN_CAP}, ids ${NPC_SCAN_TOKEN_CAP}) seq=${msg.seq}`);
      runPlainNpc(msg, "overCap", size, planned.adds, Array.isArray(msg.deletes) ? msg.deletes.length : 0, gapWaitedMs, gapCut, jumped === true);
      return;
    }
    if (planned && planned.plain) {
      // 93 F3 (review F3): the two routes that returned a SILENT null before - nothing chunkable, and one chunk with an
      // empty FINAL. Both still commit ONE txn (adds/deletes/manifest must stay together, D1/D2), so the bound is the
      // caps: a plain txn over them is always WARNed and counted; a bounded one (<= caps) stays quiet as before.
      const overCaps = planned.rows > CHUNK_MAX_ROWS || planned.bytes > CHUNK_MAX_BYTES;
      parentPort.postMessage({ type: "npc-plain", seq: msg.seq, route: planned.plain, rows: planned.rows, bytes: planned.bytes, overCaps });
      if (overCaps) {
        console.warn(`[persistence-worker] npc-chunk-plan PLAIN ${planned.plain}: seq=${msg.seq} rows=${planned.rows} ` +
          `bytes=${planned.bytes} over the chunk caps (rows ${CHUNK_MAX_ROWS}, bytes ${CHUNK_MAX_BYTES}) -> one transaction ` +
          `(adds/deletes/manifest stay together)`);
      }
      runPlainNpc(msg, NPC_PLAIN_PATH_TAGS[planned.plain] || planned.plain,
        { rows: planned.rows, bytes: planned.bytes }, planned.adds, planned.deletes, gapWaitedMs, gapCut, jumped === true);
      return;
    }
    if (!planned) { runWriteDirect(msg, gapWaitedMs, gapCut, jumped === true); return; }   // copy failure: the plain path reports it
    startChunked(msg, planned.plan, gapWaitedMs, gapCut, { scanMs: planned.scanMs, moved: planned.moved, adds: planned.adds, lookupMs: planned.lookupMs,
      finalTopClass: planned.finalTopClass,
      memberReadMs: planned.memberReadMs, scanIds: planned.scanIds, closures: planned.closures, bigClosures: planned.bigClosures,
      looseClosureRows: planned.looseClosureRows, memberReads: planned.memberReads,
      flightMapWarmMs: planned.flightMapWarmMs, flightMapFlights: planned.flightMapFlights, flightMapMisses: planned.flightMapMisses });
  };
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") {
    return;
  }
  switch (msg.type) {
    case "stop-owner-renewal": {
      Atomics.or(ownerRenewalControl, 0, OWNER_RENEWAL_STOP);
      stopOwnerRenewal();
      break;
    }
    case "deferred-write": {
      finishDeferredWrite(msg);
      break;
    }
    case "deferred-ack": {
      try {
        sqliteStore.acknowledgeDeferredOperation(msg.table, msg.operationId, ownerFence);
        parentPort.postMessage({ type: "deferred-ack-complete", table: msg.table, operationId: msg.operationId });
      } catch (error) {
        parentPort.postMessage({ type: "deferred-ack-error", table: msg.table, error: error.message });
      } finally {
        complete();
      }
      break;
    }
    case "write-direct": {
      // R1 n1: npcRuntimeState gets its own classifier (per-row allowlist/adds/F-C); everything else keeps the X2 plan.
      const chunked = chunkedTaskFor(msg) || npcChunkedTaskFor(msg);
      const task = chunked || ((gapWaitedMs, gapCut, jumped) => runWriteDirect(msg, gapWaitedMs, gapCut, jumped === true));
      // F3 C2: the main thread's 'jumpable' flag is only ever honoured as a PLAIN runWriteDirect task (C3); a chunked task ignores it.
      task.meta = { table: msg.table, seq: msg.seq, plain: chunked === null, jumpable: msg.jumpable === true };
      directTask(task);
      break;
    }
    case "direct-reset": {
      // keeps its place behind queued batches; never gapped itself
      if (!activeChunk && directBacklog.length === 0) resetDirectLane(); else directBacklog.push(resetDirectLane);
      break;
    }
    case "write": {
      try {
        const applied = applyWrite(msg);
        publishCommittedLeaseRefresh();
        parentPort.postMessage({
          type: "write-complete",
          operationId: msg.operationId,
          table: msg.table,
          reconciled: applied === null,
        });
      } catch (error) {
        reportWriteError(msg, error);
      } finally {
        complete();
      }
      break;
    }
    case "reconciled": {
      if (
        Number.isSafeInteger(msg.operationId) &&
        typeof msg.table === "string" &&
        blockedByTable.get(msg.table) === msg.operationId
      ) {
        blockedByTable.delete(msg.table);
      }
      break;
    }
    case "close": {
      postLeaseStats(true);                              // the final lease counters reach the controller before the worker goes
      // FIX-2: batches still waiting out a gap are applied now (no gap at close), in order, before the connection closes.
      if (backlogTimer) { clearTimeout(backlogTimer); backlogTimer = null; }
      drainDirectForClose();
      Atomics.or(ownerRenewalControl, 0, OWNER_RENEWAL_STOP);
      let closeError = null;
      try {
        stopOwnerRenewal();
        sqliteStore.close();
      } catch (error) {
        closeError = error && error.message ? error.message : String(error);
      }
      try {
        parentPort.postMessage({ type: "closed", error: closeError });
      } finally {
        // Closing the port lets a successfully closed worker exit naturally.
        // The main thread only calls terminate() as an explicit fallback.
        parentPort.close();
      }
      break;
    }
    default:
      break;
  }
});

// R38 06:07 C-1: warm the flight -> actorIDs map at worker start, as a reader and outside any txn. In the world role this is
// the boot phase (before the game thread runs queued fences), so the ~4-5 s read at ~3.4k flights costs no fence wait; a
// helper role never plans closures and never warms. The first npc plan also warms, as a safety net (a no-op once warm).
if (NPC_CLOSURES && NPC_CLASSES.size > 0) warmFlightMap();
