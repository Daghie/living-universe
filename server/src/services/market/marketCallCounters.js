"use strict";

/**
 * LU b29 perf M4: market daemon calls per method, per runtime-performance window (~10 s).
 *
 * The market daemon writes ~0.4 GB/h at 5,000 pilots and has no per-RPC counters of its
 * own, so the Node side counts what it asks for. marketDaemonClient reports each request
 * it sends and each answer it gets; space/runtimePerformanceTelemetry takes and clears the
 * window once per capture. Measurement only: nothing here can delay or fail a call.
 *
 * Memory: one small row per method name, in the window and in the cumulative totals. Method
 * names come from code, so the set is small and fixed; past METHOD_LIMIT names everything else
 * is counted under "other". The cumulative rows let a reader of a sparse history (one line a
 * minute, L9) take differences between any two lines.
 */

const METHOD_LIMIT = 64;
const OTHER = "other";

const windowRows = new Map(); // method -> row, cleared by takeWindow
const cumulativeRows = new Map(); // method -> row, kept for the life of the process
let windowStartedAtMs = Date.now();
let cumulativeCalls = 0;
let cumulativeRequestBytes = 0;
let cumulativeResponseBytes = 0;

function rowFor(method, rows = windowRows) {
  let key = String(method || "unknown");
  let row = rows.get(key);
  if (row) return row;
  if (rows.size >= METHOD_LIMIT) {
    key = OTHER;
    row = rows.get(key);
    if (row) return row;
  }
  row = { method: key, calls: 0, answered: 0, failed: 0, requestBytes: 0, responseBytes: 0,
    totalMs: 0, maximumMs: 0 };
  rows.set(key, row);
  return row;
}

function nonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** One request written to the daemon socket. */
function recordRequest(method, requestBytes) {
  try {
    const bytes = nonNegative(requestBytes);
    for (const row of [rowFor(method), rowFor(method, cumulativeRows)]) {
      row.calls += 1;
      row.requestBytes += bytes;
    }
    cumulativeCalls += 1;
    cumulativeRequestBytes += bytes;
  } catch (_) { /* measurement only */ }
}

/** One answer (or a timeout, ok=false, responseBytes 0) for a request of `method`. */
function recordResponse(method, responseBytes, elapsedMs, ok = true) {
  try {
    const bytes = nonNegative(responseBytes);
    const ms = nonNegative(elapsedMs);
    for (const row of [rowFor(method), rowFor(method, cumulativeRows)]) {
      if (ok === false) row.failed += 1;
      else row.answered += 1;
      row.responseBytes += bytes;
      row.totalMs += ms;
      if (ms > row.maximumMs) row.maximumMs = ms;
    }
    cumulativeResponseBytes += bytes;
  } catch (_) { /* measurement only */ }
}

/** Take and clear the window. Rows are sorted by calls, most first. */
function listRows(rows) {
  return [...rows.values()]
    .sort((left, right) => right.calls - left.calls || right.requestBytes - left.requestBytes)
    .map(row => ({ ...row, totalMs: Math.round(row.totalMs) }));
}

function takeWindow(nowMs = Date.now()) {
  const methods = listRows(windowRows);
  const calls = methods.reduce((sum, row) => sum + row.calls, 0);
  const summary = {
    windowMs: Math.max(0, nowMs - windowStartedAtMs),
    calls,
    methods,
    // Since process start, per method too (b29 review N2: the history may keep 1 window in 6).
    cumulative: { calls: cumulativeCalls, requestBytes: cumulativeRequestBytes,
      responseBytes: cumulativeResponseBytes, methods: listRows(cumulativeRows) },
  };
  windowRows.clear();
  windowStartedAtMs = nowMs;
  return summary;
}

module.exports = {
  METHOD_LIMIT,
  recordRequest,
  recordResponse,
  takeWindow,
  _testing: {
    reset(nowMs = Date.now()) {
      windowRows.clear();
      cumulativeRows.clear();
      windowStartedAtMs = nowMs;
      cumulativeCalls = 0;
      cumulativeRequestBytes = 0;
      cumulativeResponseBytes = 0;
    },
  },
};
