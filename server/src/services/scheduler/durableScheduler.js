"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const log = require(path.join(__dirname, "../../utils/logger"));
const mainThreadBlockLedger = require(path.join(__dirname, "../../utils/mainThreadBlockLedger"));
const { createOrderedProcessClient } = require(path.join(
  __dirname,
  "../_shared/orderedProcessClient",
));
const {
  configuredLeaseMs,
  recommendedOuterStartupTimeoutMs,
} = require(path.join(__dirname, "../../gameStore/persistenceLeasePolicy"));

// A handler that keeps throwing produced no output at all: the retry path only
// records lastError into the job row, and a handler whose failure is a *thrown*
// error (rather than a failure-shaped result) never reaches the domain's own
// retry reporting. Failures below this are ordinary transient noise; at or
// above it every retry says so, at the backoff's pace rather than per tick.
const RETRY_WARN_ATTEMPT = 5;
// Port 261126.2 (r92 fill2, R32 option 1): a job type whose handler throws a PENDING error (a save that is queued, not failed) retries on
// a short FIXED delay, so it meets the acknowledged save instead of waiting out the doubling backoff. Real errors keep the doubling
// backoff. A pending outcome does NOT consume the dead-letter attempt budget (R32 must-have): the retry command carries pendingRetry and
// the worker hands the attempt back, so a long ack stall can never dead-letter (= strand) the reservation; a real error still counts.
// Overridable per scheduler (options.pendingRetryTypes) for tests.
const DEFAULT_PENDING_RETRY_TYPES = Object.freeze({
  "market-fill.recover": Object.freeze({ delayMs: 2_000 }),
  // W107: an install settlement whose save is queued ("FLUSH_PENDING") meets
  // the acknowledged save on the short delay instead of the doubling backoff.
  "industry.install-settle": Object.freeze({ delayMs: 2_000 }),
});
const DEFAULT_RESTART_DELAY_MS = 250;
const DEFAULT_MAX_STARTUP_RESTART_ATTEMPTS = 3;
// b23 L2: past the fast restart budget the helper used to stay down for the
// rest of the run (no bills, expiry, timed jobs or global sites). A startup
// that fails on a locked disk can succeed a minute later, so keep trying at a
// pace that costs nothing: one fork and one log line per attempt.
const DEFAULT_SLOW_RESTART_DELAY_MS = 30_000;
// Three flush attempts can each spend two SQLite busy-timeout windows
// journaling and applying the write. Reserve this much time for execution
// even if the request also has to wait behind another commit.
const DEFAULT_REQUEST_PHASE_TIMEOUT_MS = 40_000;
const MUTATING_COMMANDS = new Set(["schedule", "cancel", "ack", "retry"]);
// A handler starts in the microtask drain after its validateLease reply, and
// the worker publishes every due job of a pass back to back, so a burst of due
// jobs used to run all of their handlers' synchronous parts as one block,
// ahead of timers, I/O and the scene tick. Handlers still start at once while
// the current event-loop turn has spent less than this on them; later ones
// wait in due order for the following turns (at least one per turn). A lone
// job is never delayed. Lease validation, the handler, ack and retry are
// unchanged; only the turn a validated handler starts in moves.
const HANDLER_ENTRY_BUDGET_MS = 25;

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function createDurableScheduler(options = {}) {
  const handlers = new Map();
  const retryBaseMs = Math.max(10, Math.trunc(Number(options.retryBaseMs) || 1_000));
  const pendingRetryTypes = options.pendingRetryTypes || DEFAULT_PENDING_RETRY_TYPES;
  const pendingWarnLimit = options.pendingWarnLimit || require(path.join(__dirname, "../../utils/logRateLimit")).createLogRateLimit();
  const schedulerLog = options.logger || log;
  const orderedProcessClientFactory =
    options.orderedProcessClientFactory || createOrderedProcessClient;
  const persistenceOwnerInstanceId = String(
    options.persistenceOwnerInstanceId ||
      `scheduler-supervisor:${process.pid}:${crypto.randomUUID()}`,
  ).trim();
  if (!persistenceOwnerInstanceId) {
    throw new TypeError("durable scheduler requires a persistence owner instance ID");
  }
  const childEnvironment = {
    ...(options.env && typeof options.env === "object" ? options.env : {}),
    EVEJS_GAMESTORE_OWNER_INSTANCE: persistenceOwnerInstanceId,
  };
  const configuredAcquireWait =
    childEnvironment.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS === undefined
      ? process.env.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS
      : childEnvironment.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS;
  const defaultStartupTimeoutMs = recommendedOuterStartupTimeoutMs(
    configuredLeaseMs(
      childEnvironment.EVEJS_PERSISTENCE_OWNER_LEASE_MS === undefined
        ? process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS
        : childEnvironment.EVEJS_PERSISTENCE_OWNER_LEASE_MS,
    ),
    configuredAcquireWait,
  );
  const restartDelayMs = positiveInteger(
    options.restartDelayMs,
    DEFAULT_RESTART_DELAY_MS,
  );
  const maxStartupRestartAttempts = positiveInteger(
    options.maxStartupRestartAttempts,
    DEFAULT_MAX_STARTUP_RESTART_ATTEMPTS,
  );
  const slowRestartDelayMs = positiveInteger(
    options.slowRestartDelayMs,
    DEFAULT_SLOW_RESTART_DELAY_MS,
  );
  let slowRestartAttempts = 0;
  const configuredRequestTimeoutMs = positiveInteger(options.requestTimeoutMs, null);
  const requestTimeoutMs = configuredRequestTimeoutMs ?? 2 * DEFAULT_REQUEST_PHASE_TIMEOUT_MS;
  const requestStartTimeoutMs = configuredRequestTimeoutMs ?? DEFAULT_REQUEST_PHASE_TIMEOUT_MS;
  let closing = false;
  let desiredRunning = false;
  let state = "idle";
  let startPromise = null;
  let shutdownPromise = null;
  let restartTimer = null;
  let restartCount = 0;
  let startupRestartAttempts = 0;
  let lastExit = null;
  let lastRestartError = null;
  const staleLeaseInspectionLanes = new Map();
  // Tests may pass a smaller budget; the server always uses the default.
  const entryBudgetMs = Number.isFinite(options.handlerEntryBudgetMs) && options.handlerEntryBudgetMs >= 0
    ? options.handlerEntryBudgetMs
    : HANDLER_ENTRY_BUDGET_MS;
  const entryQueue = []; // validated handler entries waiting for a turn, in order
  let entryPump = null; // the setImmediate that opens the next turn
  let entryTurnSpentMs = 0; // handler time spent in the current turn
  let deferredEntries = 0;

  // Runs one handler's synchronous part and returns what it returned. A
  // synchronous throw reaches the caller, as the inline `await handler()` did.
  function runEntry(invoke) {
    const startedAt = performance.now();
    try {
      return invoke();
    } finally {
      entryTurnSpentMs += performance.now() - startedAt;
    }
  }

  function runQueuedEntry() {
    const entry = entryQueue.shift();
    try {
      entry.resolve(runEntry(entry.invoke));
    } catch (error) {
      entry.reject(error);
    }
  }

  function pumpEntries() {
    entryPump = null;
    entryTurnSpentMs = 0;
    let ran = 0;
    while (entryQueue.length > 0 && (ran === 0 || entryTurnSpentMs < entryBudgetMs)) {
      runQueuedEntry();
      ran += 1;
    }
    // Reopen a turn while entries wait, or to forget this turn's spend before
    // the next inline entry is measured against it.
    if (entryQueue.length > 0 || entryTurnSpentMs > 0) armEntryPump();
  }

  function armEntryPump() {
    if (entryPump === null) entryPump = setImmediate(pumpEntries);
  }

  // Inline while nothing waits and the turn's budget lasts; otherwise in order
  // in a following turn.
  function enterHandler(invoke) {
    if (entryQueue.length === 0 && entryTurnSpentMs < entryBudgetMs) {
      try {
        return runEntry(invoke);
      } finally {
        armEntryPump();
      }
    }
    deferredEntries += 1;
    return new Promise((resolve, reject) => {
      entryQueue.push({ invoke, reject, resolve });
      armEntryPump();
    });
  }

  // Shutdown starts every waiting handler at once, as inline entry would
  // already have done, so none starts after the scheduler has closed.
  function drainEntries() {
    while (entryQueue.length > 0) runQueuedEntry();
  }

  function clearRestartTimer() {
    if (!restartTimer) return;
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  function snapshotHealth() {
    return Object.freeze({
      desiredRunning,
      lastExit,
      lastRestartError,
      persistenceOwnerInstanceId,
      restartCount,
      slowRestartAttempts,
      startupRestartAttempts,
      state,
    });
  }

  function scheduleRestart(exit, delayMs = restartDelayMs) {
    if (
      !desiredRunning || closing || restartTimer ||
      state === "closing" || state === "closed"
    ) {
      return;
    }
    state = "restarting";
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!desiredRunning || closing) return;
      restartCount += 1;
      void start().catch((error) => {
        lastRestartError = Object.freeze({
          code: String(error && error.code || "SCHEDULER_RESTART_FAILED"),
          message: String(error && error.message || error),
        });
        schedulerLog.error(
          `[DurableScheduler] process restart failed after unexpected exit ` +
            `(code=${exit.code == null ? "none" : exit.code} ` +
            `signal=${exit.signal || "none"}): ${lastRestartError.message}`,
        );
      });
    }, delayMs);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  const client = orderedProcessClientFactory({
    authorityName: "scheduler",
    workerPath: path.join(__dirname, "durableSchedulerProcess.worker.js"),
    env: childEnvironment,
    maxPending: options.maxPending || 256,
    requestTimeoutMs,
    startupTimeoutMs: positiveInteger(
      options.startupTimeoutMs,
      defaultStartupTimeoutMs,
    ),
    shutdownTimeoutMs: options.shutdownTimeoutMs || 10_000,
    onEvent(event) {
      if (event.topic !== "scheduler.due" || closing) return;
      void dispatch(event.payload).catch((error) => {
        void reportDispatchProtocolFailure(event.payload, error);
      });
    },
    onExit(exit) {
      if (!exit || exit.unexpected !== true) return;
      lastExit = Object.freeze({ ...exit });
      const exitSummary =
        `[DurableScheduler] process exited unexpectedly ` +
        `(previousState=${exit.previousState || "unknown"} ` +
        `code=${exit.code == null ? "none" : exit.code} ` +
        `signal=${exit.signal || "none"})`;
      if (exit.previousState === "starting") {
        if (startupRestartAttempts >= maxStartupRestartAttempts) {
          slowRestartAttempts += 1;
          schedulerLog.error(
            `${exitSummary}; startup restart limit reached; scheduled jobs are ` +
              `paused, slow retry ${slowRestartAttempts} in ${slowRestartDelayMs} ms`,
          );
          scheduleRestart(exit, slowRestartDelayMs);
          return;
        }
        startupRestartAttempts += 1;
      } else if (exit.previousState === "ready") {
        startupRestartAttempts = 0;
      } else {
        state = "failed";
        schedulerLog.warn(`${exitSummary}; state is not restartable`);
        return;
      }
      schedulerLog.warn(`${exitSummary}; scheduling restart`);
      scheduleRestart(exit);
    },
  });

  function start() {
    desiredRunning = true;
    if (state === "started") return Promise.resolve(client.getStats());
    if (startPromise) return startPromise;
    if (closing || state === "closing" || state === "closed") {
      return Promise.reject(new Error("durable scheduler is shutting down"));
    }
    clearRestartTimer();
    state = "starting";
    startPromise = Promise.resolve()
      .then(() => client.start())
      .then((result) => {
        state = "started";
        if (slowRestartAttempts > 0) {
          schedulerLog.info(
            `[DurableScheduler] process recovered after ${slowRestartAttempts} ` +
              `slow retr${slowRestartAttempts === 1 ? "y" : "ies"}; scheduled jobs resume`,
          );
        }
        slowRestartAttempts = 0;
        startupRestartAttempts = 0;
        lastRestartError = null;
        return result;
      })
      .catch((error) => {
        state = desiredRunning && !closing
          ? (restartTimer ? "restarting" : "failed")
          : "closed";
        throw error;
      })
      .finally(() => {
        startPromise = null;
      });
    return startPromise;
  }

  function call(command, payload) {
    return start().then(async () => {
      const startByMs = performance.timeOrigin + performance.now() + requestStartTimeoutMs;
      try {
        return await client.call(command, payload, { startByMs });
      } catch (error) {
        if (
          MUTATING_COMMANDS.has(command) &&
          error?.code === "AUTHORITY_REQUEST_TIMEOUT" &&
          error.phase === "execution"
        ) {
          const ambiguous = new Error("Scheduler request timed out during execution. Commit outcome is unknown.", {
            cause: error,
          });
          ambiguous.code = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
          throw ambiguous;
        }
        throw error;
      }
    });
  }

  async function inspectStaleLeaseReplacement(job) {
    const jobID = String(job && job.jobID || "unknown");
    const jobType = String(job && job.type || "unknown");
    try {
      const replacement = await call("get", { jobID });
      const replacementState = String(replacement && replacement.state || "");
      if (
        replacement &&
        String(replacement.type || "") === jobType &&
        ["running", "scheduled"].includes(replacementState) &&
        replacement.leaseToken !== (job && job.leaseToken)
      ) {
        schedulerLog.info(
          `[DurableScheduler] Superseded stale lease job=${jobID} ` +
            `type=${jobType} replacementState=${replacementState}; ` +
            `durable work remains queued`,
        );
        return;
      }
    } catch (_) {
      // ignored: if recovery cannot be proven, retain the warning below.
    }
    schedulerLog.warn(
      `[DurableScheduler] dispatch protocol failed job=${jobID} ` +
        "code=SCHEDULED_JOB_LEASE_STALE: Scheduled job lease is stale",
    );
  }

  function reportDispatchProtocolFailure(job, error) {
    if (error && error.code === "SCHEDULED_JOB_LEASE_STALE") {
      const inspectionKey = [
        String(job && job.jobID || "unknown"),
        String(job && job.type || "unknown"),
      ].join("\u001f");
      const existing = staleLeaseInspectionLanes.get(inspectionKey);
      if (existing) {
        return existing;
      }
      const inspection = inspectStaleLeaseReplacement(job).finally(() => {
        if (staleLeaseInspectionLanes.get(inspectionKey) === inspection) {
          staleLeaseInspectionLanes.delete(inspectionKey);
        }
      });
      staleLeaseInspectionLanes.set(inspectionKey, inspection);
      return inspection;
    }
    const jobID = String(job && job.jobID || "unknown");
    schedulerLog.warn(
      `[DurableScheduler] dispatch protocol failed job=${jobID} ` +
        `code=${String(error && error.code || "UNKNOWN")}: ` +
        `${String(error && error.message || "Unknown scheduler failure")}`,
    );
    return Promise.resolve();
  }

  async function dispatch(job) {
    // A due event can sit in the parent IPC/event-loop queue past its worker
    // lease. The worker may already have re-leased the same job and published a
    // replacement event, so validate the token before entering domain code.
    // Checking only at ack/retry time lets both deliveries execute the handler.
    await call("validateLease", {
      jobID: job.jobID,
      leaseToken: job.leaseToken,
    });
    const handler = handlers.get(String(job && job.type || ""));
    if (!handler) {
      await call("retry", {
        jobID: job.jobID,
        leaseToken: job.leaseToken,
        dueAtMs: Date.now() + retryBaseMs,
        error: `No handler registered for ${job.type}`,
      });
      return;
    }
    try {
      // b23 L3: a due job's handler runs on the game thread. When the part
      // before its first await holds it, the [TickGap] line names the job type.
      // Port 261115.2: stock's per-turn entry budget decides the turn the
      // handler starts in; the timing wraps only the handler's own
      // synchronous part, so a deferred entry is measured when it runs.
      await enterHandler(() => {
        const handlerStartedAtPerfMs = performance.now();
        const handled = handler(Object.freeze({
          attempt: Number(job.attempt || 0),
          dueAtMs: Number(job.dueAtMs || 0),
          jobID: String(job.jobID),
          payload: job.payload,
          type: String(job.type),
        }));
        const handlerSyncMs = performance.now() - handlerStartedAtPerfMs;
        if (handlerSyncMs >= mainThreadBlockLedger.SLOW_TIMER_MS) {
          mainThreadBlockLedger.noteTimerRun(
            `scheduler.job:${job.type}`, handlerStartedAtPerfMs, handlerSyncMs);
        }
        return handled;
      });
      await call("ack", {
        jobID: job.jobID,
        leaseToken: job.leaseToken,
      });
      // b23: success is silent, so a job whose failures were already logged
      // (attempt >= RETRY_WARN_ATTEMPT) says once that it settled.
      if (Number(job.attempt || 0) > RETRY_WARN_ATTEMPT) {
        schedulerLog.info(
          `[DurableScheduler] job=${job.jobID} type=${job.type} settled ` +
            `at attempt=${Number(job.attempt)} after earlier failures`,
        );
      }
    } catch (error) {
      const attempt = Math.max(0, Number(job.attempt) || 0);
      const exponent = Math.min(8, Math.max(0, Number(job.attempt || 1) - 1));
      const errorMsg = error && error.message || "Scheduled handler failed";
      const pendingRule = error && error.pending === true ? pendingRetryTypes[String(job.type || "")] : null;
      const fixedPending = Boolean(pendingRule);
      const retried = await call("retry", {
        jobID: job.jobID,
        leaseToken: job.leaseToken,
        dueAtMs: Date.now() + (fixedPending ? pendingRule.delayMs : retryBaseMs * (2 ** exponent)),
        ...(fixedPending ? { pendingRetry: true } : {}),
        error: errorMsg,
      });
      if (retried && retried.state === "dead-letter") {
        schedulerLog.error(
          `[DurableScheduler] Dead-lettered job=${job.jobID} type=${job.type} ` +
            `after ${attempt} attempts: ${errorMsg}. It will not run again until ` +
            `it is rescheduled or cancelled; its durable record still holds the ` +
            `work and needs operator or recovery-pass review`,
        );
        return;
      }
      if (attempt >= RETRY_WARN_ATTEMPT) {
        // A pending retry fires every few seconds: first 5 per job, then 1/min, held-back count on the next line. Real errors always print.
        const gate = fixedPending ? pendingWarnLimit.check(String(job.jobID)) : null;
        if (!gate || gate.allow) {
          schedulerLog.warn(
            `[DurableScheduler] job=${job.jobID} type=${job.type} failed ` +
              `attempt=${attempt}: ${errorMsg}` +
              (gate && gate.suppressed > 0 ? ` [${gate.suppressed} similar pending lines suppressed since the last one]` : ""),
          );
        }
      }
    }
  }

  return Object.freeze({
    start,
    schedule: (job) => call("schedule", job),
    cancel: (jobID) => call("cancel", { jobID }),
    list: () => call("list", {}),
    register(type, handler) {
      const normalizedType = String(type || "").trim();
      if (!normalizedType || typeof handler !== "function") {
        throw new TypeError("scheduler handlers require a type and function");
      }
      if (handlers.has(normalizedType)) {
        throw new Error(`scheduler handler already registered: ${normalizedType}`);
      }
      handlers.set(normalizedType, handler);
      return () => handlers.delete(normalizedType);
    },
    getHealth: snapshotHealth,
    getStats: () => Object.freeze({
      ...client.getStats(),
      // Handler entries waiting for a turn now, and entries ever deferred.
      entries: Object.freeze({
        queued: entryQueue.length,
        deferred: deferredEntries,
      }),
      supervisor: snapshotHealth(),
    }),
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      drainEntries();
      closing = true;
      desiredRunning = false;
      state = "closing";
      clearRestartTimer();
      shutdownPromise = (async () => {
        if (startPromise) await startPromise.catch(() => null);
        try {
          return await client.shutdown();
        } finally {
          state = "closed";
        }
      })();
      return shutdownPromise;
    },
  });
}

module.exports = { createDurableScheduler };
