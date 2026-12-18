"use strict";
// B8 (R26): the loud lines of the direct lane. A retried BUSY batch and a slow COMMIT must never be silent: a retry that
// hides a multi-second write elsewhere is the failure mode this file exists to prevent.
const COMMIT_STALL_MS = 1000;
// Total budget of the direct lane's BUSY retry, from the batch start. THU#1 (17 Dec): was 10 s (2 x busy_timeout); npcRuntimeState /
// dungeonRuntimeState txns held the one writer lock 20-53 s, so scheduledJobs / walletAuthorityState direct writes failed with
// 'database is locked'. Now a setting (xeve.performance.persistenceDirectBusyRetryBudgetMs, default 60 s, 10 s .. 60 s: the max stays under the 60 s fence-stuck ERR watchdog and the 80 s lease refresh). Past the
// budget the batch still fails loudly exactly as before (strict save check unchanged).
const DIRECT_BUSY_RETRY_BUDGET_MS = 60000;
const DIRECT_BUSY_RETRY_BUDGET_MIN_MS = 10000, DIRECT_BUSY_RETRY_BUDGET_MAX_MS = 60000;
const schema = [{
  domain: "xeve", section: "performance", key: "persistenceDirectBusyRetryBudgetMs",
  defaultValue: DIRECT_BUSY_RETRY_BUDGET_MS, envVar: "EVEJS_PERSISTENCE_DIRECT_BUSY_RETRY_BUDGET_MS", envType: "number",
  minValue: DIRECT_BUSY_RETRY_BUDGET_MIN_MS, maxValue: DIRECT_BUSY_RETRY_BUDGET_MAX_MS,
  description: ["How long a direct-lane write (scheduler, wallet, ...) keeps retrying 'database is locked' while another writer holds the store, in milliseconds."],
  validValues: "10000 to 60000 milliseconds.",
}];
// Resolved per call (not at module load): the setting file is read when the config module first loads. A role process with no
// config module falls back to the env var, then the default. Always clamped.
function getDirectBusyRetryBudgetMs(env = process.env, readConfig = () => require("../config").persistenceDirectBusyRetryBudgetMs) {
  let value;
  try { value = Number(readConfig()); } catch (_error) { value = NaN; }
  if (!Number.isFinite(value)) value = Number(env.EVEJS_PERSISTENCE_DIRECT_BUSY_RETRY_BUDGET_MS);
  if (!Number.isFinite(value) || value <= 0) return DIRECT_BUSY_RETRY_BUDGET_MS;
  return Math.max(DIRECT_BUSY_RETRY_BUDGET_MIN_MS, Math.min(DIRECT_BUSY_RETRY_BUDGET_MAX_MS, value));
}
const role = () => process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone";

// One direct batch that needed SQLITE_BUSY retries before it landed (retries > 0).
function describeBusyRetry({ table, seq, retries, waitedMs, budgetMs, applyMs }) {
  return `[DATABASE] direct batch ${seq} on ${table} (role=${role()}, pid=${process.pid}) needed ${retries} SQLITE_BUSY retr${retries === 1 ? "y" : "ies"}; ` +
    `waited ${Math.round(waitedMs)} ms of a ${Math.round(budgetMs)} ms budget (total ${Math.round(applyMs)} ms): another connection held the ` +
    `writer lock - holder: see <db>.diagnostics/*-active.jsonl (EVEJS_SQLITE_WRITE_DIAGNOSTICS)`;
}

// A direct batch whose apply (BEGIN..COMMIT) took >= COMMIT_STALL_MS. null when it did not.
function describeCommitStall({ table, seq, applyMs }) {
  if (!(Number(applyMs) >= COMMIT_STALL_MS)) return null;
  return `[DATABASE] commit stall >= ${COMMIT_STALL_MS} ms: table=${table} role=${role()} pid=${process.pid} seq=${seq} applyMs=${Math.round(applyMs)}; ` +
    `holder/body split: <db>.diagnostics/*-completed.jsonl (commitMs vs diff/journal)`;
}

// One line per (kind, table) per `windowMs`; lines dropped in between are counted and the next line says how many.
// Returns the text to log, or null when this line is suppressed.
function createLineThrottle({ windowMs = 1000, now = Date.now } = {}) {
  const state = new Map();
  return (kind, table, text) => {
    const key = `${kind}:${table}`, at = now(), entry = state.get(key) || { at: -Infinity, suppressed: 0 };
    if (at - entry.at < windowMs) { entry.suppressed += 1; state.set(key, entry); return null; }
    state.set(key, { at, suppressed: 0 });
    return entry.suppressed > 0 ? `${text} [${entry.suppressed} similar line(s) for this table suppressed]` : text;
  };
}

module.exports = { createLineThrottle, COMMIT_STALL_MS, DIRECT_BUSY_RETRY_BUDGET_MS, getDirectBusyRetryBudgetMs, schema, describeBusyRetry, describeCommitStall };
