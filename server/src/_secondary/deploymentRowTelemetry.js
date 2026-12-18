"use strict";

// Owner-felt hitch (24 Nov, coord): measure BEFORE fixing the big per-corporation deployment row (item 2 M). One INFO line every `everyMs` (sim time):
// the top rows by operations count (corporation, operations, serialized bytes of that ONE row) and the livingCorporationStock flush diff since the last
// line (flushes, average ms). Reads only counters kept on save() and the diff totals of the main-thread block ledger; serialises at most `topN` rows.
function createDeploymentRowTelemetry({ top, rowBytes, diffTotals, log, everyMs = 10 * 60 * 1000, topN = 5 }) {
  let lastAtMs = null, lastDiff = { calls: 0, totalMs: 0 };
  return function tick(nowMs) {
    if (lastAtMs === null) { lastAtMs = nowMs; lastDiff = diffTotals() || lastDiff; return false; }
    if (nowMs - lastAtMs < everyMs) return false;
    lastAtMs = nowMs;
    const rows = top(topN) || [];
    const diff = diffTotals() || lastDiff;
    const flushes = Math.max(0, diff.calls - lastDiff.calls), diffMs = Math.max(0, diff.totalMs - lastDiff.totalMs);
    lastDiff = diff;
    if (!rows.length && !flushes) return false;
    const text = rows.map(row => `corp=${row.corporationID} ops=${row.operations} bytes=${rowBytes(row.corporationID)}`).join(" | ") || "none touched yet";
    log.info(`[LivingEconomy] deployment rows top${topN}: ${text}; livingCorporationStock diff since last line: flushes=${flushes} avgMs=${flushes ? Math.round(diffMs / flushes) : 0} totalMs=${Math.round(diffMs)}`);
    return true;
  };
}

module.exports = { createDeploymentRowTelemetry };
