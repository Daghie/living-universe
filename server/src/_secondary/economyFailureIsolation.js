"use strict";

const { isPending: isPersistencePending } = require("./persistencePending");

const MAX_STAGES = 64;
const MAX_COUNT = 1_000_000_000;
const WARNING_INTERVAL_MS = 60_000;
const BOOT_AT_MS = Math.round(Date.now() - process.uptime() * 1000);
const MAX_OVERFLOW_NAMES = 256;
// Not persisted: stage names past MAX_STAGES, remembered (bounded) so each is logged once.
const overflowByState = new WeakMap();
const bounded = value => String(value || "unknown").replace(/[\r\n\x1b]/g, " ").slice(0, 240);
const increment = value => Math.min(MAX_COUNT, Math.max(0, Math.trunc(Number(value) || 0)) + 1);
function itemID(item) {
  return bounded(typeof item === "object" && item
    ? item.depositID || item.jobID || item.runID || item.demandID || item.orderID || item.tradeID ||
      item.token || item.flightID || item.siteID || item.reservationID ||
      item.actorID || item.id || item.corporationID && `corporation:${item.corporationID}` || `${item.stationID || item.station?.stationID}:${item.typeID || item.good?.typeID}`
    : item);
}

// PF6: past MAX_STAGES no detail row is kept (the cap bounds the saved state), but
// a failing stage is never silent: each new overflow stage is logged once, up to
// MAX_OVERFLOW_NAMES names; beyond that one throttled summary line carries the count.
function recordOverflow(state, name, item, error, nowMs, warn) {
  let over = overflowByState.get(state);
  if (!over) overflowByState.set(state, over = { names: new Set(), failures: 0, lastSummaryAtMs: null });
  over.failures = increment(over.failures);
  const stages = Object.keys(state.stageFailures).length;
  let line = null;
  if (!over.names.has(name) && over.names.size < MAX_OVERFLOW_NAMES) {
    over.names.add(name);
    line = `[LivingEconomy] WARNING: STALLED stage=${name} item=${itemID(item)}: ${bounded(error?.message || error)}` +
      ` (stage over cap: ${stages} stages kept, no detail row)`;
  } else if (over.lastSummaryAtMs === null || nowMs < over.lastSummaryAtMs || nowMs - over.lastSummaryAtMs >= WARNING_INTERVAL_MS) {
    over.lastSummaryAtMs = nowMs;
    line = `[LivingEconomy] WARNING: stage ${name} failing (${over.names.size}+ stages over cap, ${over.failures} failures not detailed)`;
  }
  if (line) try { warn(line); } catch { /* Diagnostics must not interrupt settlement. */ }
}

// One fixed-size diagnostic per stage; no item history, timer, scan or retry loop.
// Receipts and transaction fences remain owned by each operation. In particular,
// catching an error must never roll back a committed custody receipt in memory.
function recordFailure(state, stage, item, error, nowMs, warn, bootAtMs = BOOT_AT_MS) {
  const records = state.stageFailures ||= {};
  const name = bounded(stage);
  if (!records[name] && Object.keys(records).length >= MAX_STAGES) return recordOverflow(state, name, item, error, nowMs, warn);
  const row = records[name] ||= { failures: 0, suppressedWarnings: 0, lastWarningAtMs: null };
  if (row.bootAtMs !== bootAtMs) {
    row.bootAtMs = bootAtMs;
    row.failuresSinceBoot = 0;
  }
  row.failuresSinceBoot = increment(row.failuresSinceBoot);
  row.failures = increment(row.failures);
  row.lastFailure = { itemID: itemID(item), error: bounded(error?.message || error), atMs: nowMs };
  if (row.lastWarningAtMs === null || nowMs < row.lastWarningAtMs || nowMs - row.lastWarningAtMs >= WARNING_INTERVAL_MS) {
    row.lastWarningAtMs = nowMs;
    try {
      warn(`[LivingEconomy] WARNING: STALLED stage=${name} item=${row.lastFailure.itemID}: ${row.lastFailure.error}` +
        (row.suppressedWarnings ? ` (${row.suppressedWarnings} warnings suppressed)` : ""));
    } catch { /* Diagnostics must not interrupt settlement. */ }
    row.suppressedWarnings = 0;
  } else row.suppressedWarnings = increment(row.suppressedWarnings);
  return row;
}

// Only the bounded stage diagnostics are read. Old persisted counters describe
// the previous boot until a new failure updates them; lifetime counts stay put.
// A status read neither resets history nor visits pending work/world records.
function snapshotFailures(state, bootAtMs = BOOT_AT_MS) {
  const result = {};
  for (const [stage, row] of Object.entries(state.stageFailures || {}).slice(0, MAX_STAGES)) {
    result[stage] = { ...row, bootAtMs,
      failuresSinceBoot: row.bootAtMs === bootAtMs ? Math.min(MAX_COUNT, Math.max(0,
        Math.trunc(Number(row.failuresSinceBoot) || 0))) : 0,
      lastFailure: row.lastFailure ? { ...row.lastFailure } : null };
  }
  return result;
}

// The X-Eve durability breaker. addEvent throws these when production is paused,
// and nothing may be isolated past one: stock and ISK would settle in memory with
// no journal event to account for them. Both isolation helpers rethrow them so
// the whole pulse stops and the tick records one failed pulse.
const isProductionPaused = error => Boolean(error) && error.xEveProductionPaused === true;

// Catalog stations and goods are frozen, and strict mode makes a write to one a
// TypeError, so the last error is recorded only on an object that accepts it.
// The stage diagnostic below always carries the failure.
function failItem(state, stage, item, error, nowMs, reportFailure) {
  if (isPersistencePending(error)) return;
  if (isProductionPaused(error)) throw error;
  if (item && typeof item === "object" && Object.isExtensible(item)) item.lastError = bounded(error?.message || error);
  if (reportFailure) return reportFailure(stage, item, error);
  return recordFailure(state, stage, item, error, nowMs, message => require("../utils/logger").warn(message));
}

// Preserve batch receipts, ordering and their existing O(items) cost. A thrown
// line becomes a failed result at its original index; later lines still run.
// A failure of the submission is told apart from a failure of the handler: only
// a failed submission replays the batch, because a handler fault says nothing
// about the receipts.
async function settleBatch(entries, submit, failed, workBudget) {
  let results = null;
  try {
    results = await submit(entries, workBudget);
    if (!Array.isArray(results) || results.length !== entries.length) throw new Error("STOCK_BATCH_RESULT_COUNT");
  } catch (error) {
    if (isProductionPaused(error)) throw error;
    // An ambiguous batch may already have committed lines. Replay their exact
    // identities, never mint new ones. Only the exceptional path splits a batch.
    // Attribute failures after replay identifies the failed line, rather than
    // accusing the batch's first (possibly healthy) item.
    results = null;
  }
  if (results) {
    for (let index = 0; index < entries.length; index++) {
      if (!results[index]?.success && !results[index]?.pending) reportEntry(failed, entries[index], results[index]?.error ||
        new Error(results[index]?.errorMsg || "STOCK_ADJUSTMENT_DEFERRED"));
    }
    return results;
  }
  results = [];
  for (const entry of entries) {
    let rows = null, submitError = null;
    try {
      rows = await submit([entry], workBudget);
    } catch (error) {
      if (isProductionPaused(error)) throw error;
      submitError = error;
    }
    if (submitError) {
      reportEntry(failed, entry, submitError);
      results.push({ success: false, error: submitError, retryable: true });
      continue;
    }
    const result = rows?.[0];
    if (!result?.success) reportEntry(failed, entry, result?.error || new Error(result?.errorMsg || "STOCK_ADJUSTMENT_DEFERRED"));
    results.push(result);
  }
  return results;
}

// The batched stock adjustment of a dependency bag: ONE decision for the three call sites that used to carry their own
// `typeof adjustStocks === "function" ? batch : per-row` (livingEconomySalvage, and two in livingEconomyIndustry).
// The pulse port promises `adjustStocks` (the registry checks it when a stage registers), so on the pulse path this is
// the batch member. A hand-built bag (unit tests, verify scripts) may carry only the single-row `adjustStock`; it is run
// one row at a time and one argument each, as the adapter was always called: a concurrent map would hand it
// (row, index, array) and race its writes. A bag with neither is a caller error, thrown here at the caller's boundary
// (settleBatch would otherwise turn a missing function into one failed line per item).
function adjustStocksOf(bag, owner) {
  if (bag && typeof bag.adjustStocks === "function") return bag.adjustStocks;
  if (!bag || typeof bag.adjustStock !== "function") {
    throw new TypeError(`${owner} needs adjustStocks (or adjustStock) in its dependencies`);
  }
  return async (rows) => {
    const results = [];
    for (const row of rows) results.push(await bag.adjustStock(row));
    return results;
  };
}

// A throwing failure handler must not abort or replay the batch it reports on.
function reportEntry(failed, entry, error) {
  if (isPersistencePending(error)) return;
  if (isProductionPaused(error)) throw error;
  try {
    failed(entry, error);
  } catch (handlerError) {
    if (isProductionPaused(handlerError)) throw handlerError;
    try { require("../utils/logger").warn(`[LivingEconomy] WARNING: batch failure handler threw: ${bounded(handlerError?.message || handlerError)}`); } catch { /* Diagnostics must not interrupt settlement. */ }
  }
}

module.exports = { recordFailure, snapshotFailures, failItem, isProductionPaused, itemID, settleBatch, adjustStocksOf, WARNING_INTERVAL_MS, MAX_COUNT, BOOT_AT_MS };
