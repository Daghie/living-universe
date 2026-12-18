"use strict";

// b22 A2 step 3: ONE boot line and ONE stop line, the same key=value fields, so the
// bundle-end kill -9 / restart comparison needs no database reads:
//
//   [PersistenceSummary] phase=boot ops.npcRuntimeState=12 ... fullDiffs.npcRuntimeState=0
//     capsuleerPendingRetries=3 stock.500001=1234 ledgerChecksum=ab12... leiReplays=0
//
// It runs at boot and at stop only. The checksum walks the stock ledger once.

const crypto = require("crypto");

// Stable JSON: object keys sorted, so the same state always hashes the same.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// The ledger = faction material balances + the hull stock rows. Any changed row changes it.
function ledgerChecksum(ledger) {
  const balances = ledger.factionResources?.listBalances?.() || [];
  const stock = ledger.listStock?.() || [];
  const sortKey = row => canonical(row);
  const body = canonical({
    balances: balances.map(sortKey).sort(),
    stock: stock.map(sortKey).sort(),
  });
  return crypto.createHash("sha1").update(body).digest("hex").slice(0, 16);
}

function stockTotalsByFaction(ledger) {
  const totals = {};
  for (const row of ledger.factionResources?.listBalances?.() || []) {
    const faction = Number(row.factionID) || 0;
    totals[faction] = (totals[faction] || 0) + (Number(row.available) || 0);
  }
  return totals;
}

function buildFields({ ledger, database, fenceStats }) {
  const counters = database.getPersistenceCounters();
  const fields = [];
  for (const [table, ops] of Object.entries(counters.direct.opsByTable || {}).sort()) {
    fields.push([`ops.${table}`, ops]);
  }
  for (const [table, count] of Object.entries(counters.fullDiffs || {}).sort()) {
    fields.push([`fullDiffs.${table}`, count]);
  }
  // B8 (R26 condition): a BUSY retry hides nothing - it is counted in the summary line the G3b digest reads.
  const direct = counters.direct || {};
  fields.push(["direct.failed", direct.failed || 0]);
  fields.push(["direct.busyRetries", direct.busyRetries || 0]);
  fields.push(["direct.busyRetryBatches", direct.busyRetryBatches || 0]);
  fields.push(["direct.busyWaitMs", Math.round(direct.busyWaitMs || 0)]);
  // FIX-2 (R32 F2-3, coord add-on): the world worker's writer gap - batches that waited it out, the ms waited, gaps a synchronous waiter cut short.
  fields.push(["direct.gapBatches", direct.gapBatches || 0]);
  fields.push(["direct.gapWaitMs", Math.round(direct.gapWaitMs || 0)]);
  fields.push(["direct.gapCutBatches", direct.gapCutBatches || 0]);
  // W15 sec 19 L3: the lease keeper's counters per role (renewOk / renewBusySkipped / inTxnRefreshes / maxRenewGapMs); zero when no keeper has reported.
  for (const role of ["world", "wallet", "scheduler"]) {
    const lease = (direct.lease && direct.lease[role]) || {};
    fields.push([`lease.${role}.renewOk`, lease.renewOk || 0]);
    fields.push([`lease.${role}.busySkipped`, lease.renewBusySkipped || 0]);
    fields.push([`lease.${role}.inTxn`, lease.inTxnRefreshes || 0]);
    fields.push([`lease.${role}.maxGapMs`, Math.round(lease.maxRenewGapMs || 0)]);
  }
  fields.push(["backpressureSkips", counters.backpressureSkips]);
  fields.push(["capsuleerPendingRetries", (fenceStats.pending || {}).capsuleerRecoveryState || 0]);
  // b22.x A2 (#410): handoffOrSync callers that fell back to the synchronous fence, and their worst wait.
  const fallbacks = Object.values(fenceStats.syncFallbacks || {});
  fields.push(["handoffSyncFallbacks", fallbacks.reduce((sum, row) => sum + row.count, 0)]);
  fields.push(["handoffSyncFallbackMaxMs", Math.round(fallbacks.reduce((max, row) => Math.max(max, row.maxMs), 0))]);
  for (const [faction, total] of Object.entries(stockTotalsByFaction(ledger)).sort()) {
    fields.push([`stock.${faction}`, total]);
  }
  fields.push(["ledgerChecksum", ledgerChecksum(ledger)]);
  fields.push(["leiReplays", ledger.deployments?.getReplayCount?.() || 0]);
  // R27 C4: the un-submitted backlog per table (drain proof for G1-B/G3b: no monotone growth); miningRuntimeState is always present.
  const dirtyKeys = { miningRuntimeState: 0, ...(counters.dirtyKeys || {}) };
  for (const table of Object.keys(dirtyKeys).sort()) {
    fields.push([`dirtyKeys.${table}`, dirtyKeys[table]]);
    fields.push([`oldestDirtyAgeMs.${table}`, Math.round((counters.oldestDirtyAgeMs || {})[table] || 0)]);
  }
  return fields;
}

function formatLine(phase, fields) {
  return `[PersistenceSummary] phase=${phase} ${fields.map(([key, value]) => `${key}=${value}`).join(" ")}`;
}

// deps: { ledger, database, fenceStats, log }. Never throws: a summary must not stop a boot or a stop.
function emitSummary(phase, deps) {
  try {
    const line = formatLine(phase, buildFields(deps));
    (deps.log?.info || console.log)(line);
    return line;
  } catch (error) {
    (deps.log?.warn || console.warn)(`[PersistenceSummary] phase=${phase} unavailable: ${error && error.message}`);
    return null;
  }
}

// R27 C4 (G1-B/G3b drain proof): a compact periodic line - the un-submitted backlog per table and its age, WITHOUT the ledger checksum.
// Pass rule: oldestDirtyAgeMs.miningRuntimeState never grows monotonically across lines and stays < 60 s in steady play.
function backlogFields(counters) {
  const dirtyKeys = { miningRuntimeState: 0, ...((counters && counters.dirtyKeys) || {}) };
  const fields = [];
  for (const table of Object.keys(dirtyKeys).sort()) {
    fields.push([`dirtyKeys.${table}`, dirtyKeys[table]]);
    fields.push([`oldestDirtyAgeMs.${table}`, Math.round(((counters && counters.oldestDirtyAgeMs) || {})[table] || 0)]);
  }
  return fields;
}

function emitBacklogLine(deps) {
  try {
    const line = `[PersistenceBacklog] ${backlogFields(deps.database.getPersistenceCounters()).map(([key, value]) => `${key}=${value}`).join(" ")}`;
    (deps.log?.info || console.log)(line);
    return line;
  } catch (error) {
    (deps.log?.warn || console.warn)(`[PersistenceBacklog] unavailable: ${error && error.message}`);
    return null;
  }
}

// Every `everyMs` (default 60 s) for the life of the process; unref'd so it never keeps the process alive.
function startBacklogReporting(everyMs = 60000) {
  const path = require("path");
  const timer = setInterval(() => emitBacklogLine({
    database: require(path.join(__dirname, "../../../gameStore")),
    log: require(path.join(__dirname, "../../../utils/logger")),
  }), everyMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

// The production wiring: the process's own stock ledger, store and fence counters.
function emitProductionSummary(phase) {
  const path = require("path");
  return emitSummary(phase, {
    ledger: require(path.join(__dirname, "./livingCorporationStock")).getDefaultCorporationStockLedger(),
    database: require(path.join(__dirname, "../../../gameStore")),
    fenceStats: require(path.join(__dirname, "../../../gameStore/durableHandoff")).getFenceStats(),
    log: require(path.join(__dirname, "../../../utils/logger")),
  });
}

module.exports = { startBacklogReporting, emitBacklogLine, backlogFields, emitProductionSummary, emitSummary, buildFields, formatLine, ledgerChecksum, stockTotalsByFaction, canonical };
