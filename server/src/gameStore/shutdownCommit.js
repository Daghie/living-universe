"use strict";

// b23 L6: what a stopping store owes its tables, and how it says so.
//
// The shutdown flush used to give every table exactly one attempt. A table whose
// save met "database is locked" at that moment was reported and then abandoned,
// and nothing told the next boot. This module holds the three pieces that change
// that, and nothing here runs on a healthy stop:
//
//   retryFailedTables   the bounded retry (back-off, one progress line a round)
//   describeTables      the per-table "committed / NOT committed" wording
//   marker read/write   a small JSON file beside the database, so the next boot
//                       can report a stop that left tables uncommitted. It is a
//                       file, not a row, because the database being locked is the
//                       usual reason a stop is unclean in the first place.
//
// Everything is a pure function of its arguments (clock, sleep and file system
// are injectable), so tests/shutdownCommit.test.js drives it without a store.

const fs = require("node:fs");
const path = require("node:path");

// The Linux launcher gives a stopping server 30 s before it kills the process
// tree, and the worker drain at close can take up to 20 s of that
// (persistenceWorker.js DRAIN_TIMEOUT_MS). 8 s keeps budget + drain inside it.
const DEFAULT_RETRY_BUDGET_MS = 8000;
const RETRY_BACKOFF_MS = Object.freeze([250, 500, 1000, 2000, 4000, 5000]);

// Only a storage failure is worth waiting for: the lock may clear, the worker may
// get through. That is a save reported busy ("database is locked"), one whose wait
// for the save thread timed out, or one still pending in the worker. A FLUSH_ERROR
// that is none of those (a code bug, a bad row, a constraint) fails the same way
// every time. A suspended or held table is quarantined by its owner on purpose, a
// rejected prerequisite is a decision, and a lost owner role must stop writing;
// none of those change while the stopping thread sleeps.
function isRetryableFailure(result) {
  if (!result || result.success) return false;
  return result.busy === true || result.timedOut === true || result.errorMsg === "FLUSH_PENDING";
}

function retryBudgetFromEnv(env = process.env) {
  const raw = env.EVEJS_SHUTDOWN_FLUSH_RETRY_MS;
  if (raw === undefined || raw === "") return DEFAULT_RETRY_BUDGET_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : DEFAULT_RETRY_BUDGET_MS;
}

// A blocking sleep: the shutdown flush is synchronous by design (it also runs
// from the process "exit" hook), and the persistence worker needs no turn of this
// thread's event loop to commit or to accept a retry.
function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function failureReason(result) {
  if (!result) return "FLUSH_ERROR";
  const code = result.errorMsg || "FLUSH_ERROR";
  const detail = result.message || result.reason || result.cause || "";
  return detail && detail !== code ? `${code}: ${detail}` : code;
}

function describeTables(results) {
  const committed = [];
  const uncommitted = [];
  for (const result of Array.isArray(results) ? results : []) {
    if (result.success) committed.push(result.table);
    else uncommitted.push(`${result.table} (${failureReason(result)})`);
  }
  return {
    committed,
    uncommitted,
    text: `committed: ${committed.length ? committed.join(", ") : "none"}; ` +
      `NOT committed: ${uncommitted.length ? uncommitted.join(", ") : "none"}`,
  };
}

/**
 * Retry the failed entries of `results` in place until they commit or the budget
 * is spent. `attempt(table)` performs one synchronous flush and returns its
 * result. Returns { rounds, waitedMs, recovered: [table], remaining: [table] }.
 *
 * The budget bounds when a new attempt may START; one attempt can itself block
 * for the persistence worker's own wait deadline, so the worst case is the budget
 * plus one attempt.
 */
function retryFailedTables(options = {}) {
  const results = Array.isArray(options.results) ? options.results : [];
  const attempt = options.attempt;
  const budgetMs = Math.max(0, Number(options.budgetMs) || 0);
  const now = options.now || Date.now;
  const sleep = options.sleep || sleepSync;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const backoff = Array.isArray(options.backoffMs) && options.backoffMs.length
    ? options.backoffMs
    : RETRY_BACKOFF_MS;

  const startedAt = now();
  const deadline = startedAt + budgetMs;
  const recovered = [];
  let rounds = 0;
  const pending = () => results.filter(isRetryableFailure);

  while (budgetMs > 0 && typeof attempt === "function") {
    const waiting = pending();
    if (waiting.length === 0) break;
    const remainingMs = deadline - now();
    if (remainingMs <= 0) break;
    sleep(Math.min(backoff[Math.min(rounds, backoff.length - 1)], remainingMs));
    rounds += 1;
    onProgress({
      round: rounds,
      tables: waiting.map((result) => result.table),
      reasons: waiting.map((result) => `${result.table} (${failureReason(result)})`),
      remainingMs: Math.max(0, deadline - now()),
      budgetMs,
    });
    let attemptedThisRound = 0;
    for (const previous of waiting) {
      // A table not reached before the deadline keeps the failure it already has.
      // Only the first attempt of the first round runs regardless: the budget
      // bounds when an attempt may START, and a retry that never attempts is no
      // retry. Against a locked database each attempt blocks about 10 s, so
      // without this one round over four tables would run 40 s on an 8 s budget.
      if ((rounds > 1 || attemptedThisRound > 0) && now() >= deadline) break;
      attemptedThisRound += 1;
      const next = attempt(previous.table) || { success: false, errorMsg: "FLUSH_ERROR" };
      const index = results.indexOf(previous);
      results[index] = {
        table: previous.table,
        ...next,
        attempts: (previous.attempts || 1) + 1,
      };
      if (next.success) recovered.push(previous.table);
    }
  }

  return {
    rounds,
    waitedMs: now() - startedAt,
    recovered,
    remaining: results.filter((result) => !result.success).map((result) => result.table),
  };
}

// ── The marker the next boot reads ──────────────────────────────────

function markerPath(storeDir, role) {
  const safeRole = String(role || "store").replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(storeDir, `unclean-shutdown.${safeRole}.json`);
}

function writeMarker(storeDir, role, payload, fileSystem = fs) {
  const file = markerPath(storeDir, role);
  const record = {
    version: 1,
    role: String(role || ""),
    stoppedAt: new Date().toISOString(),
    pid: process.pid,
    ...payload,
  };
  fileSystem.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

function clearMarker(storeDir, role, fileSystem = fs) {
  try {
    fileSystem.rmSync(markerPath(storeDir, role), { force: true });
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Read the previous stop's marker and set it aside as `*.reported.json` (kept as
 * evidence, replaced by the next one), so it is reported once. Returns the record
 * or null. Never throws: a marker that cannot be read is itself reported.
 */
function consumeMarker(storeDir, role, fileSystem = fs) {
  const file = markerPath(storeDir, role);
  let text;
  try {
    text = fileSystem.readFileSync(file, "utf8");
  } catch (error) {
    return null;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    record = { unreadable: true, tables: [] };
  }
  try {
    fileSystem.renameSync(file, file.replace(/\.json$/, ".reported.json"));
  } catch (error) {
    try { fileSystem.rmSync(file, { force: true }); } catch (removeError) { /* reported below anyway */ }
  }
  return record && typeof record === "object" ? record : { unreadable: true, tables: [] };
}

// phase "retrying": written before the stop started retrying, and never replaced,
// so the process was killed (or crashed) mid-retry. phase "final": the stop's own
// verdict after the save thread closed.
function formatBootLine(record) {
  const tables = Array.isArray(record && record.tables) ? record.tables : [];
  const names = tables
    .map((entry) => (entry && entry.table ? `${entry.table} (${entry.reason || "FLUSH_ERROR"})` : ""))
    .filter(Boolean);
  const when = record && record.stoppedAt ? ` at ${record.stoppedAt}` : "";
  const killed = record && record.phase === "retrying"
    ? " (it ended while its failed saves were still being retried)"
    : "";
  if (names.length === 0) {
    return `previous stop${when} was NOT clean, and its record of uncommitted tables could not be read`;
  }
  // Only a stop killed during its first pass leaves these: unsaved tables it had
  // not reached yet. Nothing is known about them either way.
  const pending = (Array.isArray(record && record.notAttempted) ? record.notAttempted : [])
    .filter(Boolean).map(String);
  const unreached = pending.length
    ? ` ${pending.length} other table(s) had not been attempted yet: ${pending.join(", ")}.`
    : "";
  return `previous stop${when} was NOT clean${killed}: ${names.length} table(s) were NOT committed: ` +
    `${names.join(", ")}. Their changes since their last successful save were not confirmed committed ` +
    `and may be lost.${unreached}`;
}

module.exports = {
  DEFAULT_RETRY_BUDGET_MS,
  RETRY_BACKOFF_MS,
  clearMarker,
  consumeMarker,
  describeTables,
  failureReason,
  formatBootLine,
  isRetryableFailure,
  markerPath,
  retryBudgetFromEnv,
  retryFailedTables,
  sleepSync,
  writeMarker,
};
