"use strict";

// R18 X2 A5: a `void schedule...().catch(() => null)` dropped a refused scheduler command without a trace. This says it,
// once per owner name per minute, so a stuck scheduler is visible without a line per refusal. The durable record stays,
// startup reconciliation re-asserts it (unchanged); this only adds the WARN.
const WARN_INTERVAL_MS = 60_000;
const lastWarnAtMs = new Map();

function warnSchedulerQueueFailure(owner, error, nowMs = Date.now()) {
  const last = lastWarnAtMs.get(owner) || 0;
  if (nowMs - last < WARN_INTERVAL_MS) return false;
  lastWarnAtMs.set(owner, nowMs);
  require("../../utils/logger").warn(
    `[${owner}] scheduler command refused (${error && (error.code || error.message) || "unknown"}); ` +
      "the durable record stays and startup reconciliation re-asserts it",
  );
  return true;
}

module.exports = { warnSchedulerQueueFailure, WARN_INTERVAL_MS };
