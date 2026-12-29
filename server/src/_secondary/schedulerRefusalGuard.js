"use strict";

// LU #628: what the durable scheduler does when the store refuses it ("not now": owner lease expired,
// database busy). A dispatch pass whose lease writes or commit were refused used to leave the timer
// unarmed, stalling every due job. This retries on a back-off, one WARN per chain, and puts the pass's
// leases back so no attempt is spent. Every command that changes a job commits before it answers: an
// acknowledged job is durable. Hooked into stock's services/scheduler/durableSchedulerProcess.worker.js
// by single calls; the job rules (leases, slots, wake times, dead letters) are stock's.

const COMMIT_AMBIGUOUS_CODE = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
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
const RETRYABLE_STORE_CODES = new Set([
  "PERSISTENCE_OWNER_UNREACHABLE",
  "SQLITE_BUSY",
  "SCHEDULED_JOB_WRITE_FAILED",
  COMMIT_AMBIGUOUS_CODE,
]);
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
function errorCodeChain(error) {
  const codes = [];
  for (let at = error; at && codes.length < 3; at = at.cause) if (at.code) codes.push(at.code);
  return codes.join(" <- ") || "unknown";
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// commitJobs, dispatchDueJobs, readJobs, setWakeTimer, writeJob: the worker's own functions.
function createSchedulerRefusalGuard({ commitJobs, deadLetterState: DEAD_LETTER_STATE, dispatchDueJobs, log, readJobs, setWakeTimer, writeJob }) {
  let commitRetryTimer = null;
  let commitRetryAttempt = 0;
  let dispatchRetryTimer = null;
  let dispatchRetryAttempt = 0;
  let dispatchChainStartedAtMs = 0;
  let dispatchLastWarnAtMs = 0;
  let commandRefusalEpisode = false;
  // A refused pass's leases, kept so the next pass re-leases from the original
  // (no attempt spent) unless a command changed or removed the job.
  const unpublishedLeases = new Map();

  // The store refuses writes while ownership cannot be proved. Nothing was
  // written; the caller hears the same answer as a save that failed.
  function storeCall(operation, refusal) {
    try {
      return operation();
    } catch (error) {
      if (isRetryableStoreRefusal(error)) throw notWritten(ambiguousCommitError(error, refusal));
      throw error;
    }
  }

  // The store throws (rather than answering FLUSH_ERROR) when it refuses a save
  // because the owner row is unreachable. The table stays dirty either way, so
  // both get the same answer and the same back-off that lands the save.
  let flushCause = null;
  async function flush(operation) {
    flushCause = null;
    try {
      return await operation();
    } catch (error) {
      if (!isRetryableStoreRefusal(error)) throw error;
      flushCause = error;
      return { success: false, errorMsg: error.message };
    }
  }

  // The worker's commit; a refused one arms the back-off that lands the save.
  async function commit() {
    try {
      await commitJobs();
    } catch (error) {
      if (!error || error.code !== COMMIT_AMBIGUOUS_CODE) throw error;
      if (flushCause && !error.cause) error.cause = flushCause;
      scheduleCommitRetry(error);
      throw error;
    }
    noteCommitSucceeded();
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
    void commit().catch((error) => {
      // Already re-armed by commit; anything else is not a failed save.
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

  // Only schedule, cancel, list and get: safe to run again (the row is keyed by jobID).
  async function runCommand(command, operation) {
    if (command !== "schedule" && command !== "cancel" && command !== "list" && command !== "get") return operation();
    const deadlineMs = Date.now() + COMMAND_RETRY_MS;
    for (;;) {
      try {
        const result = await operation();
        commandRefusalEpisode = false;
        return result;
      } catch (error) {
        const readRefused = (command === "list" || command === "get") && error && error.code === "PERSISTENCE_OWNER_UNREACHABLE";
        if (!error || (error.notWritten !== true && !readRefused)) throw error;
        // Nothing was written (or it was a read), so the same command is safe to run again.
        if (commandRefusalEpisode || Date.now() + COMMAND_RETRY_STEP_MS > deadlineMs) {
          commandRefusalEpisode = true;
          throw error;
        }
        await delay(COMMAND_RETRY_STEP_MS);
      }
    }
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

  // The save is failing: lease nothing until it lands. A successful commit
  // re-arms the pass (noteCommitSucceeded); a refused pass is already deferred.
  function standsDown() {
    return Boolean(commitRetryTimer || dispatchRetryTimer);
  }

  function watchDispatch(pass) {
    pass.then(noteDispatchSucceeded, (error) => {
      // A refusal that never clears must stay visible; a non-refusal is a bug,
      // but the scheduler keeps running and the chain is logged either way.
      putBackUnpublishedLeases();
      // A failed commit already armed its own back-off, which re-runs this pass.
      if (!commitRetryTimer) deferDispatch(error);
    });
  }

  // R1.4: after a crash, a committed lease whose job never ran is offered again
  // only once it expires (its attempt is spent once). Say how many.
  function logStart() {
    const jobs = Object.values(readJobs()).filter(Boolean);
    const running = jobs.filter(job => job.state === "running").length;
    const scheduled = jobs.filter(job => job.state === "scheduled").length;
    log.info(
      `[DurableScheduler] scheduler started: ${running} running lease${running === 1 ? "" : "s"} ` +
        `will be re-offered after expiry, ${scheduled} scheduled`,
    );
  }

  // Shutdown: a lease a refused pass never published must not be saved as running
  // (one lease of delay, an attempt spent). Best effort: the store may still refuse.
  function stop() {
    if (commitRetryTimer) clearTimeout(commitRetryTimer);
    commitRetryTimer = null;
    if (dispatchRetryTimer) clearTimeout(dispatchRetryTimer);
    dispatchRetryTimer = null;
    putBackUnpublishedLeases();
  }

  return {
    commit, dispatchView, flush, logStart, runCommand, standsDown, stop, storeCall, watchDispatch,
    leased: (original, lease) => unpublishedLeases.set(lease.jobID, { original, leaseToken: lease.leaseToken }),
    published: (lease) => unpublishedLeases.delete(lease.jobID),
  };
}

module.exports = { createSchedulerRefusalGuard, isRetryableStoreRefusal };
