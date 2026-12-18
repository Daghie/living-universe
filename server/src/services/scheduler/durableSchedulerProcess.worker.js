"use strict";

process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const {
  installProcessLifecycleLogging,
} = require(path.join(__dirname, "../../utils/processLifecycle"));

installProcessLifecycleLogging({
  appName: "eve.js durable scheduler",
  signals: [],
});

// This worker hosts the store for the scheduler process, so it keeps the raw
// module for lifecycle (shutdown). Every read and mutation of scheduledJobs
// goes through the ownership repository bound to the scheduler domain.
const gameStore = require(path.join(__dirname, "../../gameStore"));
const log = require(path.join(__dirname, "../../utils/logger"));
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
const database = createTableRepository("service:scheduler", { strict: true });
// 0.12.9 installs the owner-process shutdown hook on the store it opens. LU's
// database binding is the scoped repository, so the hook takes the raw module
// instead -- it is a process-lifecycle concern, not a table one.
const { shutdownAndExit } = require(path.join(__dirname, "../../gameStore/ownerProcessShutdown"))
  .installOwnerProcessShutdown(gameStore);
const { createOrderedProcessHost } = require(path.join(
  __dirname,
  "../_shared/orderedProcessHost",
));

const TABLE_NAME = "scheduledJobs";
const DEFAULT_LEASE_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// A job that cannot succeed used to retry forever. With the backoff capped at
// 256s that is ~15 attempts/hour of invisible failure -- one settlement job
// reached attempt 297 over 20 hours without a single log line, while its
// pending record silently blocked every later operation for that character.
// Past this ceiling a job stops being rescheduled and parks in "dead-letter",
// where it keeps its payload and lastError for a recovery pass to inspect.
// Nothing revives a dead-lettered job automatically: re-`schedule` (which
// resets attempt) or `cancel` are the only ways out, so the ceiling cannot
// become a retry loop of its own.
// Overridable so a test can reach the ceiling without paying 25 durable
// round-trips; production never sets it.
const DEAD_LETTER_ATTEMPT_CEILING = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS)) || 25,
);
// Shared with the owners that read this state back out of `list()`; see
// scheduledJobStates.js for why it cannot be spelled twice.
const { DEAD_LETTER_JOB_STATE: DEAD_LETTER_STATE } = require(path.join(
  __dirname,
  "./scheduledJobStates",
));
const COMMIT_AMBIGUOUS_CODE = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
const FLUSH_ATTEMPTS = 3;
const FLUSH_RETRY_DELAY_MS = 100;
let publishEvent = null;
let timer = null;
let commitRetryTimer = null;
let commitRetryAttempt = 0;
let closing = false;
let jobLane = Promise.resolve();

function runInJobLane(operation) {
  const result = jobLane.then(operation);
  jobLane = result.catch(() => {});
  return result;
}

// LU #628 (kept on the stock 261130.2 job-lane design): a dispatch pass whose
// lease writes or commit the store refuses (owner lease expired, database busy)
// used to leave the timer unarmed, stalling every due job. Retry on a back-off,
// one WARN per chain, and put the pass's leases back so no attempt is spent.
const COMMIT_RETRY_BASE_MS = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_COMMIT_RETRY_BASE_MS)) || 250,
);
const COMMIT_RETRY_MAX_MS = Math.max(
  COMMIT_RETRY_BASE_MS,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_COMMIT_RETRY_MAX_MS)) || 30_000,
);
const DISPATCH_WARN_MS = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_DISPATCH_WARN_MS)) || 60_000,
);
let dispatchRetryTimer = null;
let dispatchRetryAttempt = 0;
let dispatchChainStartedAtMs = 0;
let dispatchLastWarnAtMs = 0;
const RETRYABLE_STORE_CODES = new Set([
  "PERSISTENCE_OWNER_UNREACHABLE",
  "SQLITE_BUSY",
  "SCHEDULED_JOB_WRITE_FAILED",
  COMMIT_AMBIGUOUS_CODE,
]);
// A refused pass's leases, kept so the next pass re-leases from the original
// (no attempt spent) unless a command changed or removed the job.
const unpublishedLeases = new Map();

// A store refusal that says "not now", not "never": nothing was saved, the
// caller may try again. A takeover (PERSISTENCE_OWNER_SUPERSEDED) is not one.
function isRetryableStoreRefusal(error) {
  return Boolean(error) && (
    RETRYABLE_STORE_CODES.has(error.code) || error.retryable === true || error.busy === true
  );
}

function ambiguousCommitError(cause, fallback) {
  const error = new Error(cause && cause.message || fallback, { cause });
  error.code = COMMIT_AMBIGUOUS_CODE;
  error.retryable = true;
  return error;
}

// R18 X2 (pick A): a write/remove the store refused before anything reached the cache. Only these are retried by
// the command wrapper below; a save that failed AFTER the cache took the row is already queued by the commit back-off.
function notWritten(error) {
  error.notWritten = true;
  return error;
}

// Command retry cap: ONE wait per refusal episode, shorter than every caller's request timeout (scheduler client 10 s).
// The helper's lane is serial (one command at a time, arrival order = per-job order), so at most one command waits;
// commands queued behind it in the same episode try once. Production never sets the override.
const COMMAND_RETRY_MS = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_COMMAND_RETRY_MS)) || 2500,
);
const COMMAND_RETRY_STEP_MS = 100;
let commandRefusalEpisode = false;

async function runCommandWithRetry(command, payload, context) {
  let deadlineMs = Date.now() + COMMAND_RETRY_MS;
  for (;;) {
    try {
      const result = await handleCommand(command, payload, context);
      commandRefusalEpisode = false;
      return result;
    } catch (error) {
      const readRefused = (command === "list" || command === "get") && error && error.code === "PERSISTENCE_OWNER_UNREACHABLE";
      if (!error || (error.notWritten !== true && !readRefused)) throw error;
      // Nothing was written (or it was a read), so the same command is safe to run again (the row is keyed by jobID).
      if (commandRefusalEpisode || Date.now() + COMMAND_RETRY_STEP_MS > deadlineMs) {
        commandRefusalEpisode = true;
        throw error;
      }
      await delay(COMMAND_RETRY_STEP_MS);
    }
  }
}

function errorCodeChain(error) {
  const codes = [];
  for (let at = error; at && codes.length < 3; at = at.cause) if (at.code) codes.push(at.code);
  return codes.join(" <- ") || "unknown";
}

function deferDispatch(error) {
  if (dispatchRetryTimer) return;
  dispatchRetryAttempt += 1;
  const delayMs = Math.min(
    COMMIT_RETRY_MAX_MS,
    COMMIT_RETRY_BASE_MS * (2 ** Math.min(20, dispatchRetryAttempt - 1)),
  );
  const nowMs = Date.now();
  if (dispatchRetryAttempt === 1) dispatchChainStartedAtMs = nowMs;
  if (dispatchRetryAttempt === 1 || nowMs - dispatchLastWarnAtMs >= DISPATCH_WARN_MS) {
    dispatchLastWarnAtMs = nowMs;
    let due = 0;
    try {
      due = Object.values(readJobs()).filter(job => job && job.state !== DEAD_LETTER_STATE &&
        (job.state === "scheduled" ? Number(job.dueAtMs) <= nowMs : Number(job.leaseUntilMs || 0) <= nowMs)).length;
    } catch (_) {
      // ignored: the count is context for the WARN; the deferral itself stands
    }
    log.warn(
      `[DurableScheduler] scheduled job dispatch deferred: store refused ` +
        `(${errorCodeChain(error)}: ${error && error.message || "unknown"}); jobs stay queued, ` +
        `retry ${dispatchRetryAttempt} in ${delayMs} ms, deferred for ` +
        `${Math.round((nowMs - dispatchChainStartedAtMs) / 1000)} s, ${due} due job${due === 1 ? "" : "s"}`,
    );
  }
  dispatchRetryTimer = setTimeout(() => {
    dispatchRetryTimer = null;
    dispatchDueJobs();
  }, delayMs);
  if (typeof dispatchRetryTimer.unref === "function") dispatchRetryTimer.unref();
}

function noteDispatchSucceeded() {
  if (dispatchRetryAttempt === 0) return;
  log.info(
    `[DurableScheduler] scheduled job dispatch resumed after ${dispatchRetryAttempt} ` +
      `deferred pass${dispatchRetryAttempt === 1 ? "" : "es"}`,
  );
  dispatchRetryAttempt = 0;
  dispatchChainStartedAtMs = 0;
  dispatchLastWarnAtMs = 0;
}

// The job as it stands for this pass: an unpublished lease of a refused pass
// counts as its original, so leasing it again does not spend another attempt.
// A command that changed or removed the job since then wins.
function dispatchView(cachedJobs) {
  const jobs = { ...cachedJobs };
  for (const [jobID, entry] of unpublishedLeases) {
    const cached = jobs[jobID];
    if (!cached || cached.leaseToken !== entry.leaseToken) {
      unpublishedLeases.delete(jobID);
      continue;
    }
    jobs[jobID] = entry.original;
  }
  return jobs;
}

// Best effort: put a refused pass's leases back as their originals. A store that
// refuses the put-back leaves the entry for dispatchView / the next shutdown.
function putBackUnpublishedLeases() {
  if (unpublishedLeases.size === 0) return;
  let cachedJobs = {};
  try { cachedJobs = readJobs(); } catch (_) { return; }
  for (const [jobID, entry] of [...unpublishedLeases]) {
    const cached = cachedJobs[jobID];
    if (!cached || cached.leaseToken !== entry.leaseToken) { unpublishedLeases.delete(jobID); continue; }
    try {
      writeJob(jobID, entry.original);
      unpublishedLeases.delete(jobID);
    } catch (_) {
      // ignored: dispatchView keeps the original for the next pass
    }
  }
}

function cloneValue(value) {
  return value === undefined || value === null
    ? value
    : typeof structuredClone === "function"
      ? structuredClone(value)
      : JSON.parse(JSON.stringify(value));
}

function normalizeJobID(value) {
  const jobID = String(value || "").trim();
  if (!jobID || jobID.length > 320) {
    const error = new Error("Scheduled job ID is invalid");
    error.code = "SCHEDULED_JOB_ID_INVALID";
    throw error;
  }
  return jobID;
}

function normalizeType(value) {
  const type = String(value || "").trim();
  if (!type || type.length > 160) {
    const error = new Error("Scheduled job type is invalid");
    error.code = "SCHEDULED_JOB_TYPE_INVALID";
    throw error;
  }
  return type;
}

function normalizeDueAtMs(value) {
  const dueAtMs = Math.trunc(Number(value));
  if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) {
    const error = new Error("Scheduled job due time is invalid");
    error.code = "SCHEDULED_JOB_DUE_INVALID";
    throw error;
  }
  return dueAtMs;
}

function readJobs() {
  database.ensureTable(TABLE_NAME);
  const result = database.read(TABLE_NAME, "/");
  return result && result.success && result.data && typeof result.data === "object"
    ? result.data
    : {};
}

function writeJob(jobID, job) {
  let result;
  try {
    result = database.write(TABLE_NAME, `/${jobID}`, cloneValue(job));
  } catch (error) {
    // #628: the store refuses writes while ownership cannot be proved. Nothing
    // was written; the caller hears the same answer as a save that failed.
    if (isRetryableStoreRefusal(error)) throw notWritten(ambiguousCommitError(error, "Scheduled job write refused"));
    throw error;
  }
  if (!result || result.success !== true) {
    const error = new Error(result && result.errorMsg || "Scheduled job write failed");
    error.code = "SCHEDULED_JOB_WRITE_FAILED";
    throw error;
  }
}

// #628: the store throws (rather than answering FLUSH_ERROR) when it refuses a
// save because the owner row is unreachable. The table stays dirty either way,
// so both get the same answer and the same back-off that lands the save.
async function flushJobs(caller) {
  try {
    return await database.flushTableDurable(TABLE_NAME, { caller, includeSqliteCode: true });
  } catch (error) {
    if (!isRetryableStoreRefusal(error)) throw error;
    return { success: false, errorMsg: error.message, cause: error };
  }
}

async function commitJobs() {
  for (let attempt = 1; attempt <= FLUSH_ATTEMPTS; attempt += 1) {
    const flush = await flushJobs("scheduler.commit");
    if (flush && flush.success === true) {
      noteCommitSucceeded();
      return;
    }
    const busy = /^SQLITE_BUSY(?:_|$)/.test(flush && flush.sqliteCode || "");
    if (busy && attempt < FLUSH_ATTEMPTS) {
      await delay(FLUSH_RETRY_DELAY_MS);
      continue;
    }
    const error = new Error(flush && flush.errorMsg || "Scheduled job flush failed",
      flush && flush.cause ? { cause: flush.cause } : undefined);
    error.code = COMMIT_AMBIGUOUS_CODE;
    scheduleCommitRetry(error);
    throw error;
  }
}

// A failed flush leaves the table dirty, so the next successful flush lands
// everything still unsaved. A command whose save failed still answers
// SCHEDULED_JOB_COMMIT_AMBIGUOUS, as before; nothing else would ask for that
// flush once it has returned, so one back-off timer does. While it is armed
// the dispatch pass leases nothing: a lease is published only after its commit.
function scheduleCommitRetry(error) {
  if (commitRetryTimer) return;
  commitRetryAttempt += 1;
  const delayMs = Math.min(
    COMMIT_RETRY_MAX_MS,
    COMMIT_RETRY_BASE_MS * (2 ** Math.min(20, commitRetryAttempt - 1)),
  );
  log.warn(
    `[DurableScheduler] scheduled job save failed (${error && error.message || "unknown"}); ` +
      `jobs stay queued, retry ${commitRetryAttempt} in ${delayMs} ms`,
  );
  commitRetryTimer = setTimeout(retryCommit, delayMs);
  if (typeof commitRetryTimer.unref === "function") commitRetryTimer.unref();
}

function retryCommit() {
  commitRetryTimer = null;
  void commitJobs().catch((error) => {
    // Already re-armed by commitJobs; anything else is not a failed save.
    if (!error || error.code !== COMMIT_AMBIGUOUS_CODE) throw error;
  });
}

function noteCommitSucceeded() {
  if (commitRetryAttempt === 0) return;
  log.info(
    `[DurableScheduler] scheduled job save recovered after ${commitRetryAttempt} ` +
      `failed attempt${commitRetryAttempt === 1 ? "" : "s"}`,
  );
  commitRetryAttempt = 0;
  if (commitRetryTimer) clearTimeout(commitRetryTimer);
  commitRetryTimer = null;
  // Dispatch stood down while the save was failing; anything that came due in
  // the meantime runs now. Deferred so the commit's own caller finishes first.
  setWakeTimer(Date.now());
}

async function removeJob(jobID) {
  let result;
  try {
    result = database.remove(TABLE_NAME, `/${jobID}`);
  } catch (error) {
    if (isRetryableStoreRefusal(error)) throw notWritten(ambiguousCommitError(error, "Scheduled job remove refused"));
    throw error;
  }
  if (result && result.success === false && result.errorMsg !== "ENTRY_NOT_FOUND") {
    const error = new Error(result.errorMsg || "Scheduled job remove failed");
    error.code = "SCHEDULED_JOB_REMOVE_FAILED";
    throw error;
  }
  await commitJobs();
  return true;
}

function nextWakeAtMs(nowMs = Date.now()) {
  let next = Number.POSITIVE_INFINITY;
  for (const job of Object.values(readJobs())) {
    if (!job || job.state === DEAD_LETTER_STATE) continue;
    const candidate = job.state === "running"
      ? Number(job.leaseUntilMs || 0)
      : Number(job.dueAtMs || 0);
    if (candidate >= 0 && candidate < next) next = candidate;
  }
  return Number.isFinite(next) ? Math.max(nowMs, next) : null;
}

let armedWakeAtMs = null;

function setWakeTimer(wakeAtMs) {
  if (timer) clearTimeout(timer);
  timer = null;
  armedWakeAtMs = null;
  if (closing || wakeAtMs === null) return;
  const delayMs = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, wakeAtMs - Date.now()));
  armedWakeAtMs = Date.now() + delayMs;
  timer = setTimeout(() => {
    timer = null;
    armedWakeAtMs = null;
    void dispatchDueJobs().catch((error) => {
      setImmediate(() => {
        // LU #628: a retryable refusal is handled by the dispatch deferral above.
        if (isRetryableStoreRefusal(error)) return;
        if (gameStore.isPersistenceOwnerFailure(error)) return;
        if (error?.code !== "SCHEDULED_JOB_COMMIT_AMBIGUOUS") throw error;
        if (database.isShutdownInProgress()) return;
        log.error(`[DurableScheduler] Stopping after an unconfirmed job commit: ${error.message}`);
        void shutdownAndExit(error.code, 1);
      });
    });
  }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
}

// Full scan: startup and after each dispatch pass.
function armTimer() {
  setWakeTimer(nextWakeAtMs());
}

// A new or changed job can only move the wake earlier. A removed or postponed
// job leaves the timer where it is; that wake finds nothing due and rescans.
function armTimerAt(wakeAtMs) {
  if (timer && armedWakeAtMs !== null && armedWakeAtMs <= wakeAtMs) return;
  setWakeTimer(Math.max(Date.now(), wakeAtMs));
}

// Dispatch passes whose leases are written but not yet saved and published. Shutdown waits for
// them as it waits for the job lane.
const pendingDispatches = new Set();

// The leases are written inside the job lane; the wait for their save is not. That wait is up to
// one 2 s group slot, and holding the lane through it made every other command wait too
// (EW-0627). Commands that run during the wait only change memory, and none of them can act on a
// new lease: its token reaches the game only through the publish below.
function dispatchDueJobs() {
  // The save is failing: lease nothing until it lands. A successful commit
  // re-arms this pass (noteCommitSucceeded); a refused pass is already deferred.
  if (commitRetryTimer || dispatchRetryTimer) return Promise.resolve();
  const pass = runInJobLane(leaseDueJobs).then(publishLeasedJobs);
  pendingDispatches.add(pass);
  const forget = () => pendingDispatches.delete(pass);
  pass.then(
    (value) => { forget(); noteDispatchSucceeded(); return value; },
    (error) => {
      forget();
      // A refusal that never clears must stay visible; a non-refusal is a bug,
      // but the scheduler keeps running and the chain is logged either way.
      putBackUnpublishedLeases();
      // A failed commit already armed its own back-off, which re-runs this pass.
      if (!commitRetryTimer) deferDispatch(error);
    },
  );
  return pass;
}

async function leaseDueJobs() {
  if (closing || database.isShutdownInProgress()) return null;
  const leasedJobs = [];
  const nowMs = Date.now();
  const jobs = Object.values(dispatchView(readJobs()))
    .filter(Boolean)
    .sort((left, right) => Number(left.dueAtMs) - Number(right.dueAtMs));
  for (const current of jobs) {
    let job = current;
    if (job.state === DEAD_LETTER_STATE) continue;
    if (job.state === "running") {
      if (Number(job.leaseUntilMs || 0) > nowMs) continue;
      job = {
        ...job,
        state: "scheduled",
        dueAtMs: nowMs,
        leaseToken: null,
        leaseUntilMs: 0,
      };
    }
    if (job.state !== "scheduled" || Number(job.dueAtMs) > nowMs) continue;
    const leased = {
      ...job,
      state: "running",
      attempt: Math.max(0, Math.trunc(Number(job.attempt) || 0)) + 1,
      leaseToken: crypto.randomUUID(),
      leaseUntilMs: nowMs + DEFAULT_LEASE_MS,
      updatedAtMs: nowMs,
    };
    writeJob(leased.jobID, leased);
    unpublishedLeases.set(leased.jobID, { original: current, leaseToken: leased.leaseToken });
    leasedJobs.push(leased);
  }
  return leasedJobs;
}

async function publishLeasedJobs(leasedJobs) {
  if (leasedJobs === null) return;
  // A lease reaches disk, with the store's next group, before the game hears of it: after a
  // crash a delivered job is never handed out again under a lease nobody saved.
  if (leasedJobs.length > 0) await commitJobs();
  // A cancel, schedule or retry during the wait may have replaced the lease. Only a lease still
  // held now is published: lease tokens are never reused, so one still held was held through the
  // save above and is on disk.
  const jobs = leasedJobs.length > 0 ? readJobs() : {};
  for (const leased of leasedJobs) {
    const current = jobs[leased.jobID];
    if (!current || current.state !== "running" || current.leaseToken !== leased.leaseToken) {
      unpublishedLeases.delete(leased.jobID);
      continue;
    }
    unpublishedLeases.delete(leased.jobID);
    if (publishEvent) publishEvent("scheduler.due", cloneValue(leased));
  }
  armTimer();
}

function requireLease(payload = {}) {
  const jobID = normalizeJobID(payload.jobID);
  const current = readJobs()[jobID];
  if (!current || current.state !== "running" || current.leaseToken !== payload.leaseToken) {
    const error = new Error("Scheduled job lease is stale");
    error.code = "SCHEDULED_JOB_LEASE_STALE";
    throw error;
  }
  return current;
}

function assertCommandHasTime(command, startByMs) {
  if (performance.timeOrigin + performance.now() >= startByMs) {
    const error = new Error(`Scheduler command ${command} expired before execution`);
    error.code = "AUTHORITY_REQUEST_TIMEOUT";
    throw error;
  }
}

async function handleCommand(command, payload = {}, { metadata }) {
  assertCommandHasTime(command, metadata.startByMs);
  // Every command that changes a job commits before it answers: an acknowledged
  // job is durable, and a save the store refuses answers COMMIT_AMBIGUOUS (the
  // commit back-off then lands the change).
  if (command === "schedule") {
    const jobID = normalizeJobID(payload.jobID);
    const type = normalizeType(payload.type);
    const dueAtMs = normalizeDueAtMs(payload.dueAtMs);
    const jobPayload = cloneValue(payload.payload || {});
    const current = readJobs()[jobID];
    // Owners reconcile persisted work after dispatch has already started.
    // Reasserting the same job must not revoke an active handler's lease:
    // its ack/retry still owns this execution. Do not extend the deadline;
    // changed work and expired leases must retain normal rescheduling.
    if (
      current && current.state === "running" && current.leaseToken &&
      Number(current.leaseUntilMs || 0) > Date.now() &&
      current.type === type && current.dueAtMs === dueAtMs &&
      isDeepStrictEqual(current.payload, jobPayload)
    ) {
      return cloneValue(current);
    }
    // Owner reconciliation reasserts every saved deadline at startup. An
    // identical scheduled job is already durable; rewriting it only to bump
    // updatedAtMs cost a committed SQLite write per job.
    if (
      current && current.state === "scheduled" &&
      current.type === type && current.dueAtMs === dueAtMs &&
      isDeepStrictEqual(current.payload, jobPayload)
    ) {
      return cloneValue(current);
    }
    // Scheduling a job that is parked in dead-letter is the deliberate act of
    // re-arming it -- a restart after the fix, or a recovery pass handing the
    // work back. Carrying the exhausted attempt count over would burn the new
    // budget on the first failure, so a dead-lettered job starts clean. This
    // cannot loop: nothing schedules on a timer, only on an explicit request.
    const revived = Boolean(current && current.state === DEAD_LETTER_STATE);
    const next = {
      jobID,
      type,
      dueAtMs,
      payload: jobPayload,
      state: "scheduled",
      attempt: current && current.type === type && !revived
        ? Number(current.attempt || 0)
        : 0,
      leaseToken: null,
      leaseUntilMs: 0,
      lastError: null,
      deadLetteredAtMs: 0,
      createdAtMs: current && current.createdAtMs || Date.now(),
      updatedAtMs: Date.now(),
    };
    writeJob(jobID, next);
    armTimerAt(dueAtMs);
    await commitJobs();
    return cloneValue(next);
  }
  if (command === "cancel") {
    await removeJob(normalizeJobID(payload.jobID));
    return true;
  }
  if (command === "ack") {
    const current = requireLease(payload);
    await removeJob(current.jobID);
    return true;
  }
  if (command === "validateLease") {
    requireLease(payload);
    return true;
  }
  if (command === "retry") {
    const current = requireLease(payload);
    const attempt = Math.max(0, Math.trunc(Number(current.attempt) || 0));
    // R32 (r92 fill2, kept from LU): a pending outcome (a queued save not yet
    // acknowledged) hands its attempt back: it is not a failure.
    const pendingRetry = payload.pendingRetry === true;
    const deadLettered = !pendingRetry && attempt >= DEAD_LETTER_ATTEMPT_CEILING;
    const next = {
      ...current,
      ...(pendingRetry ? { attempt: Math.max(0, attempt - 1) } : {}),
      state: deadLettered ? DEAD_LETTER_STATE : "scheduled",
      dueAtMs: deadLettered
        ? Number(current.dueAtMs) || Date.now()
        : normalizeDueAtMs(payload.dueAtMs),
      leaseToken: null,
      leaseUntilMs: 0,
      lastError: String(payload.error || "").slice(0, 1000),
      deadLetteredAtMs: deadLettered
        ? Number(current.deadLetteredAtMs) || Date.now()
        : 0,
      updatedAtMs: Date.now(),
    };
    writeJob(current.jobID, next);
    if (!deadLettered) armTimerAt(next.dueAtMs);
    await commitJobs();
    return cloneValue(next);
  }
  if (command === "get") {
    return cloneValue(readJobs()[normalizeJobID(payload.jobID)] || null);
  }
  if (command === "list") {
    return Object.values(readJobs()).filter(Boolean).map(cloneValue);
  }
  const error = new Error(`Unknown scheduler command: ${command}`);
  error.code = "SCHEDULER_COMMAND_UNKNOWN";
  throw error;
}

createOrderedProcessHost({
  authorityName: "scheduler",
  onStart({ publish }) {
    database.ensureTable(TABLE_NAME);
    publishEvent = publish;
    // #628 R1.4: after a crash, a committed lease whose job never ran is offered
    // again only once it expires (its attempt is spent once). Say how many.
    const jobs = Object.values(readJobs()).filter(Boolean);
    const running = jobs.filter(job => job.state === "running").length;
    const scheduled = jobs.filter(job => job.state === "scheduled").length;
    log.info(
      `[DurableScheduler] scheduler started: ${running} running lease${running === 1 ? "" : "s"} ` +
        `will be re-offered after expiry, ${scheduled} scheduled`,
    );
    armTimer();
  },
  handleCommand(command, payload, context) {
    return runInJobLane(() =>
      command === "schedule" || command === "cancel" || command === "list" || command === "get"
        ? runCommandWithRetry(command, payload, context)
        : handleCommand(command, payload, context));
  },
  async onShutdown() {
    closing = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (commitRetryTimer) clearTimeout(commitRetryTimer);
    commitRetryTimer = null;
    if (dispatchRetryTimer) clearTimeout(dispatchRetryTimer);
    dispatchRetryTimer = null;
    // A lease a refused pass never published must not be saved as running
    // (one lease of delay, an attempt spent). Best effort: the store may still refuse.
    putBackUnpublishedLeases();
    await jobLane;
    await Promise.allSettled([...pendingDispatches]);
    return gameStore.shutdown("scheduler-host");
  },
});
