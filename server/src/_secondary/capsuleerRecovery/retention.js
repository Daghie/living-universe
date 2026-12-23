"use strict";

// C-P1: completed hold/group rows used to live forever (memory + boot walk grew
// each week). A row is prunable only when it is `complete` (its release, custody
// and settlement already ran), carries a finite completedAtMs older than the
// retention, and is not awaiting a fence. A row without completedAtMs (older
// saves) is kept. The retention outlasts any realistic replay of the same loss.
const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const PRUNE_BATCH = 64;

function prunable(row, nowMs, retentionMs = COMPLETED_RETENTION_MS) {
  if (!row || row.phase !== "complete") return false;
  const completedAtMs = Number(row.completedAtMs);
  return Number.isFinite(completedAtMs) && completedAtMs > 0 && nowMs - completedAtMs >= retentionMs;
}

module.exports = { COMPLETED_RETENTION_MS, PRUNE_EVERY_MS, PRUNE_BATCH, prunable };
