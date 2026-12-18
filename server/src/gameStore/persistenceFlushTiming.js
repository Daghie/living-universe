"use strict";

const FLUSH_INTERVAL_MS = 2_000;

// performance.now() shares the process's monotonic clock across worker threads.
// Recalculate after each flush so a late callback skips elapsed slots.
function nextFlushDelayMs(intervalMs = FLUSH_INTERVAL_MS) {
  return Math.floor(intervalMs - (performance.now() % intervalMs)) + 1;
}

module.exports = { FLUSH_INTERVAL_MS, nextFlushDelayMs };
