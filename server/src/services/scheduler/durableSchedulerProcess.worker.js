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

const database = require(path.join(__dirname, "../../gameStore"));
const { shutdownAndExit } = require(path.join(__dirname, "../../gameStore/ownerProcessShutdown"))
  .installOwnerProcessShutdown(database);
const log = require(path.join(__dirname, "../../utils/logger"));
const { createOrderedProcessHost } = require(path.join(
  __dirname,
  "../_shared/orderedProcessHost",
));

const TABLE_NAME = "scheduledJobs";
const DEFAULT_LEASE_MS = 30_000;
const MAX_ACTIVE_LEASES = 32;
const WORKER_LEASE_PREFIX = `${crypto.randomUUID()}:`;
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
const FLUSH_ATTEMPTS = 3;
const FLUSH_RETRY_DELAY_MS = 100;
let publishEvent = null;
let timer = null;
let closing = false;
let jobLane = Promise.resolve();

function runInJobLane(operation) {
  const result = jobLane.then(operation);
  jobLane = result.catch(() => {});
  return result;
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
  const result = guard.storeCall(() => database.write(TABLE_NAME, `/${jobID}`, cloneValue(job)), "Scheduled job write refused");
  if (!result || result.success !== true) {
    const error = new Error(result && result.errorMsg || "Scheduled job write failed");
    error.code = "SCHEDULED_JOB_WRITE_FAILED";
    throw error;
  }
}

async function commitJobs() {
  for (let attempt = 1; attempt <= FLUSH_ATTEMPTS; attempt += 1) {
    const flush = await guard.flush(() => database.flushTableDurable(TABLE_NAME, { includeSqliteCode: true }));
    if (flush.success) return;
    const busy = /^SQLITE_BUSY(?:_|$)/.test(flush.sqliteCode || "");
    if (!busy || attempt === FLUSH_ATTEMPTS) {
      const error = new Error(flush.errorMsg || "Scheduled job flush failed");
      error.code = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
      throw error;
    }
    await delay(FLUSH_RETRY_DELAY_MS);
  }
}

// LU #628: a store that refuses for a while delays the jobs instead of stopping them, and a command
// that changes a job commits before it answers (_secondary/schedulerRefusalGuard.js).
const { createSchedulerRefusalGuard, isRetryableStoreRefusal } = require("../../_secondary/schedulerRefusalGuard");
const guard = createSchedulerRefusalGuard({
  commitJobs, deadLetterState: DEAD_LETTER_STATE, dispatchDueJobs, log, readJobs, setWakeTimer, writeJob,
});

async function removeJob(jobID) {
  const result = guard.storeCall(() => database.remove(TABLE_NAME, `/${jobID}`), "Scheduled job remove refused");
  if (result && result.success === false && result.errorMsg !== "ENTRY_NOT_FOUND") {
    const error = new Error(result.errorMsg || "Scheduled job remove failed");
    error.code = "SCHEDULED_JOB_REMOVE_FAILED";
    throw error;
  }
  await guard.commit();
  return true;
}

function hasActiveLease(job, nowMs) {
  return job?.state === "running" && Number(job.leaseUntilMs || 0) > nowMs;
}

function holdsDispatchSlot(job, nowMs) {
  return hasActiveLease(job, nowMs) && String(job.leaseToken || "").startsWith(WORKER_LEASE_PREFIX);
}

function nextWakeAtMs(nowMs = Date.now()) {
  let activeLeases = 0;
  let nextExpiry = Number.POSITIVE_INFINITY;
  let nextDue = Number.POSITIVE_INFINITY;
  for (const job of Object.values(readJobs())) {
    if (!job || job.state === DEAD_LETTER_STATE) continue;
    if (holdsDispatchSlot(job, nowMs)) {
      activeLeases += 1;
      nextExpiry = Math.min(nextExpiry, Number(job.leaseUntilMs));
    } else if (job.state === "running") {
      nextDue = Math.min(nextDue, Math.max(nowMs, Number(job.leaseUntilMs || 0)));
    } else if (job.state === "scheduled") {
      nextDue = Math.min(nextDue, Number(job.dueAtMs || 0));
    }
  }
  const next = activeLeases >= MAX_ACTIVE_LEASES ? nextExpiry : Math.min(nextExpiry, nextDue);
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
        if (isRetryableStoreRefusal(error)) return; // LU: the dispatch deferral handles it
        if (database.isPersistenceOwnerFailure(error)) return;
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
  if (guard.standsDown()) return Promise.resolve(); // LU
  const pass = runInJobLane(leaseDueJobs).then(publishLeasedJobs);
  pendingDispatches.add(pass);
  const forget = () => pendingDispatches.delete(pass);
  pass.then(forget, forget);
  guard.watchDispatch(pass); // LU
  return pass;
}

async function leaseDueJobs() {
  if (closing || database.isShutdownInProgress()) return null;
  const leasedJobs = [];
  const nowMs = Date.now();
  const jobs = Object.values(guard.dispatchView(readJobs()))
    .filter(Boolean)
    .sort((left, right) => Number(left.dueAtMs) - Number(right.dueAtMs));
  const available = MAX_ACTIVE_LEASES - jobs.filter(job => holdsDispatchSlot(job, nowMs)).length;
  for (const current of jobs) {
    if (leasedJobs.length >= available) break;
    let job = current;
    if (job.state === DEAD_LETTER_STATE) continue;
    if (job.state === "running") {
      if (hasActiveLease(job, nowMs)) continue;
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
      leaseToken: `${WORKER_LEASE_PREFIX}${crypto.randomUUID()}`,
      leaseUntilMs: nowMs + DEFAULT_LEASE_MS,
      updatedAtMs: nowMs,
    };
    writeJob(leased.jobID, leased);
    guard.leased(current, leased);
    leasedJobs.push(leased);
  }
  return leasedJobs;
}

async function publishLeasedJobs(leasedJobs) {
  if (leasedJobs === null) return;
  // A lease reaches disk, with the store's next group, before the game hears of it: after a
  // crash a delivered job is never handed out again under a lease nobody saved.
  if (leasedJobs.length > 0) await guard.commit();
  // A cancel, schedule or retry during the wait may have replaced the lease. Only a lease still
  // held now is published: lease tokens are never reused, so one still held was held through the
  // save above and is on disk.
  const jobs = leasedJobs.length > 0 ? readJobs() : {};
  for (const leased of leasedJobs) {
    guard.published(leased);
    const current = jobs[leased.jobID];
    if (!current || current.state !== "running" || current.leaseToken !== leased.leaseToken) {
      continue;
    }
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
  // Commands answer at once; the store's group save on the 2 s slot writes their changes. A hard
  // kill inside that gap loses them, which the owner accepts.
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
    armTimerAt(current?.state === "running" ? Date.now() : dueAtMs);
    await guard.commit();
    return cloneValue(next);
  }
  if (command === "cancel") {
    const jobID = normalizeJobID(payload.jobID);
    const wasRunning = readJobs()[jobID]?.state === "running";
    await removeJob(jobID);
    if (wasRunning) armTimerAt(Date.now());
    return true;
  }
  if (command === "ack") {
    const current = requireLease(payload);
    await removeJob(current.jobID);
    armTimerAt(Date.now());
    return true;
  }
  if (command === "validateLease") {
    requireLease(payload);
    return true;
  }
  if (command === "retry") {
    const current = requireLease(payload);
    const attempt = Math.max(0, Math.trunc(Number(current.attempt) || 0));
    // LU R32: a pending outcome (a queued save not yet acknowledged) hands its attempt back.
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
    armTimerAt(Date.now());
    await guard.commit();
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
    guard.logStart(); // LU
    armTimer();
  },
  handleCommand(command, payload, context) {
    return runInJobLane(() => guard.runCommand(command, () => handleCommand(command, payload, context)));
  },
  async onShutdown() {
    closing = true;
    if (timer) clearTimeout(timer);
    timer = null;
    guard.stop(); // LU
    await jobLane;
    await Promise.allSettled([...pendingDispatches]);
    return database.shutdown("scheduler-host");
  },
});
