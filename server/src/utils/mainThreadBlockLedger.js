"use strict";

/**
 * MAIN-THREAD BLOCK LEDGER
 *
 * Node has exactly one thread that runs game logic, and a handful of places in
 * this tree stop it on purpose: `Atomics.wait` on the persistence worker, and
 * better-sqlite3 statements on the main connection. When one of those takes
 * seconds the symptom is a multi-second space tick with nothing in the tick's
 * own profile to explain it -- every subsystem row is small, and the time is
 * simply gone.
 *
 * This is the ledger those primitives report to. It is deliberately not a
 * profiler: it records only the OUTERMOST blocking call (a drain nested inside
 * a flush is the flush's time, not a second entry), and it keeps one small
 * accumulator for the window the caller is currently asking about rather than a
 * history, so "what blocked the thread during this tick" is answered with no
 * per-call allocation and no bound on the call count.
 *
 * **Every call is counted, however short.** The first version skipped anything
 * under a millisecond, on the reasoning that a 1 ms flush is not the story --
 * and then the first live capture was a startup tick that spent 1.8 seconds in
 * 256 separate flushes of one table. Death by a thousand cuts is exactly the
 * shape this is here to catch, so there is no floor.
 *
 * Wiring a new blocking primitive in is one call:
 *
 *   mainThreadBlockLedger.measure("gameStore.flushTableSync", table, () => ...)
 *
 * `space/tickStallWatch.js` is the consumer.
 *
 * **Repeating timers report here too, but only when they are slow.** A timer
 * callback that computes for two seconds blocks the thread exactly as a flush
 * does, and never touches a blocking primitive, so the ledger had nothing to
 * say about it: a four-day run wrote ~11,500 gap lines ending "cause unknown".
 *
 *   setInterval(mainThreadBlockLedger.wrapTimer("estate.projectScheduler", fn), ms)
 *
 * A wrapped run costs two clock reads. It writes a row only when it held the
 * thread for SLOW_TIMER_MS or longer, and never a log line of its own. A timer
 * row is context, like a save phase: a save inside the timer is still counted
 * once, under the save's own label. Only the synchronous part of an async
 * callback is measured -- which is the part that blocks.
 */

const path = require("path");
const { performance } = require("perf_hooks");
// N1: names the running wrapped function while it still holds the thread (worker-thread stall watchdog).
const stallWatchdog = require("./mainThreadWatchdog");

const windowTotals = new Map(); // label → { calls, totalMs }
const cumulativeByLabel = new Map();
const phaseTotals = new Map(); // Context only: never added to outer blocked time.
const SLOW_TIMER_MS = 250;
const timerTotals = new Map(); // Context only, slow runs only.
const cumulativeSlowTimers = new Map();
// b30 hireling pass (DESIGN-hireling-pass-world-scan-20261121.md): every run of a wrapped
// timer, not only the slow ones, so a timer's steady cost is measured, not only its tail
// over SLOW_TIMER_MS. One row per label (labels are fixed at wrap time), plain numbers.
const TIMER_RUN_OVER_MS = 100;
const cumulativeTimerRuns = new Map(); // label -> { calls, totalMs, maximumMs, over100 }
function recordTimerRun(label, durationMs) {
  let row = cumulativeTimerRuns.get(label);
  if (!row) { row = { calls: 0, totalMs: 0, maximumMs: 0, over100: 0 }; cumulativeTimerRuns.set(label, row); }
  row.calls += 1;
  row.totalMs += durationMs;
  if (durationMs > row.maximumMs) row.maximumMs = durationMs;
  if (durationMs > TIMER_RUN_OVER_MS) row.over100 += 1;
}
let activeSave = null;
let windowStartedAtPerfMs = 0;
let windowTotalMs = 0;
let windowCalls = 0;
let cumulativeTotalMs = 0;
let cumulativeCalls = 0;
let depth = 0;
let observer = null;

// b23 D1.0: one runtime-performance window (~10 s). The per-tick window above is
// cleared at every tick boundary; this one is cleared only when the telemetry
// capture takes it, so a 10 s line can name what held the thread (top3), each
// save phase per table, the rows each flush re-serialised and the code sites of
// synchronous flushes. Small fixed maps keyed by label; no per-call allocation
// once a label exists.
const telemetryBlockers = new Map(); // label → { calls, totalMs, maximumMs }
const telemetryPhases = new Map(); // label → { calls, totalMs, maximumMs }
const telemetryRows = new Map(); // table → flush row counts
const telemetrySyncCallers = new Map(); // table@site → { table, site, calls, totalMs, maximumMs }
let telemetryStartedAtMs = Date.now();
const TELEMETRY_LIST_LIMIT = 12;

function addTimed(map, key, durationMs, init) {
  let row = map.get(key);
  if (!row) {
    row = init ? init() : { calls: 0, totalMs: 0, maximumMs: 0 };
    map.set(key, row);
  }
  row.calls += 1;
  row.totalMs += durationMs;
  if (durationMs > row.maximumMs) row.maximumMs = durationMs;
  return row;
}

function buildLabel(kind, detail) {
  const kindText = String(kind || "unknown");
  if (detail === undefined || detail === null || detail === "") {
    return kindText;
  }
  return `${kindText}:${detail}`;
}

/**
 * Start attributing blocking to a new window (one space tick). A call already
 * in progress when this runs contributes only the part after it, which is why
 * the window start is kept rather than just cleared.
 */
function beginWindow(startedAtPerfMs) {
  windowTotals.clear();
  phaseTotals.clear();
  timerTotals.clear();
  // Number(...) || performance.now() would have thrown away a window starting
  // at 0, which is every test and the first millisecond of the process.
  const requested = Number(startedAtPerfMs);
  windowStartedAtPerfMs = Number.isFinite(requested) ? requested : performance.now();
  windowTotalMs = 0;
  windowCalls = 0;
}

function record(kind, detail, startedAtPerfMs, durationMs) {
  const label = buildLabel(kind, detail);
  let cumulative = cumulativeByLabel.get(label);
  if (!cumulative) {
    cumulative = { calls: 0, totalMs: 0, maximumMs: 0 };
    cumulativeByLabel.set(label, cumulative);
  }
  cumulative.calls += 1;
  cumulative.totalMs += durationMs;
  cumulative.maximumMs = Math.max(cumulative.maximumMs, durationMs);
  cumulativeTotalMs += durationMs;
  cumulativeCalls += 1;
  addTimed(telemetryBlockers, label, durationMs);
  if (observer) {
    try { observer(kind, detail, startedAtPerfMs, durationMs); }
    catch (_) { /* optional diagnostics cannot affect a persistence fence */ }
  }

  // Only the part of the call that fell inside the current window belongs to it.
  const windowMs = Math.max(
    0,
    Math.min(durationMs, startedAtPerfMs + durationMs - windowStartedAtPerfMs),
  );
  if (windowMs <= 0) {
    return;
  }
  let inWindow = windowTotals.get(label);
  if (!inWindow) {
    inWindow = { calls: 0, totalMs: 0 };
    windowTotals.set(label, inWindow);
  }
  inWindow.calls += 1;
  inWindow.totalMs += windowMs;
  windowTotalMs += windowMs;
  windowCalls += 1;
}

/**
 * Run fn, and record how long the main thread was inside it.
 *
 * Nested calls run fn and record nothing: their milliseconds are already inside
 * the outermost call's, and counting both would make the ledger's total exceed
 * the wall clock it is trying to explain. `detail` is joined onto `kind` only
 * when an entry is written, so a call outside any window allocates no label.
 */
function measure(kind, detail, fn) {
  depth += 1;
  const measuring = depth === 1;
  const startedAtPerfMs = measuring ? performance.now() : 0;
  try {
    return fn();
  } finally {
    depth -= 1;
    if (measuring) {
      record(kind, detail, startedAtPerfMs, performance.now() - startedAtPerfMs);
    }
  }
}

// Separate save phases explain an outer block without counting it twice.
function recordPhase(phase, table, startedAtPerfMs, durationMs) {
  const elapsed = Math.max(0, Number(durationMs) || 0);
  const label = buildLabel(phase, table);
  let row = phaseTotals.get(label);
  if (!row) { row = { calls: 0, totalMs: 0 }; phaseTotals.set(label, row); }
  row.calls++;
  row.totalMs += Math.max(0, Math.min(elapsed, startedAtPerfMs + elapsed - windowStartedAtPerfMs));
  if (activeSave) activeSave[phase] = (activeSave[phase] || 0) + elapsed;
  addTimed(telemetryPhases, label, elapsed);
}

/**
 * b23 D1.0: how much one flush re-serialised on the game thread. `full` is a
 * whole-table diff; a partial diff re-serialises only tracked rows.
 * b29 perf M1: `written` = { writtenRows, writtenBytes, deletedRows }, the part of the
 * re-serialised rows whose fingerprint changed and so went to the save worker.
 */
function recordFlushRows(table, serializedRows, serializedBytes, partial, written = null) {
  const key = String(table || "unknown");
  let row = telemetryRows.get(key);
  if (!row) {
    row = { table: key, flushes: 0, fullFlushes: 0, serializedRows: 0, serializedBytes: 0,
      maximumSerializedRows: 0, maximumSerializedBytes: 0,
      writtenRows: 0, writtenBytes: 0, deletedRows: 0, maximumWrittenBytes: 0 };
    telemetryRows.set(key, row);
  }
  const rows = Math.max(0, Number(serializedRows) || 0);
  const bytes = Math.max(0, Number(serializedBytes) || 0);
  row.flushes += 1;
  if (partial !== true) row.fullFlushes += 1;
  row.serializedRows += rows;
  row.serializedBytes += bytes;
  if (rows > row.maximumSerializedRows) row.maximumSerializedRows = rows;
  if (bytes > row.maximumSerializedBytes) row.maximumSerializedBytes = bytes;
  if (written) {
    const writtenBytes = Math.max(0, Number(written.writtenBytes) || 0);
    row.writtenRows += Math.max(0, Number(written.writtenRows) || 0);
    row.writtenBytes += writtenBytes;
    row.deletedRows += Math.max(0, Number(written.deletedRows) || 0);
    if (writtenBytes > row.maximumWrittenBytes) row.maximumWrittenBytes = writtenBytes;
  }
}

/**
 * b23 D1.0: the first stack frame outside the persistence layer, as
 * "file.js:line". Called once per synchronous flush, which already costs
 * milliseconds; a stack capture is microseconds.
 */
const PERSISTENCE_FRAME = /[\\/]gameStore[\\/]|[\\/]mainThreadBlockLedger\.js$/;
function callerSite(fromFn) {
  return callerPath(fromFn || callerSite).site;
}

// b24: how many frames above the site a slow sync flush also names. The site is
// often a shared store wrapper (livingUniverseState.flushDurably's fallback is
// reached from ~40 checkpoints), so the frames above it say which one it was.
const CALLER_VIA_FRAMES = 6;

function callerPath(fromFn) {
  const holder = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 24;
  try { Error.captureStackTrace(holder, fromFn || callerPath); }
  finally { Error.stackTraceLimit = limit; }
  let fallback = "";
  let site = "";
  const via = [];
  for (const line of String(holder.stack || "").split("\n").slice(1)) {
    const match = /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line);
    if (!match || match[1].startsWith("node:")) continue;
    const frame = `${path.basename(match[1])}:${match[2]}`;
    if (site) {
      via.push(frame);
      if (via.length >= CALLER_VIA_FRAMES) break;
      continue;
    }
    if (!PERSISTENCE_FRAME.test(match[1])) site = frame;
    else if (!fallback) fallback = frame;
  }
  return { site: site || fallback || "unknown", via: via.join(" < ") };
}

// A sync flush that returned in under this many ms (a clean table, a no-op) is
// counted under site "fast" with no stack capture.
const CALLER_SITE_MIN_MS = 1;
let callerSiteMinMs = CALLER_SITE_MIN_MS;

/**
 * Called from the finally block of a sync flush, while its frame is still on
 * the stack: a slow call names its site, a cheap one costs no stack capture.
 */
function recordSyncCall(table, fromFn, durationMs) {
  const elapsed = Math.max(0, Number(durationMs) || 0);
  if (elapsed < callerSiteMinMs) {
    recordSyncCaller(table, "fast", elapsed);
    return;
  }
  const { site, via } = callerPath(fromFn);
  recordSyncCaller(table, site, elapsed, via);
}

// b26: the same for a flushTableAsync handoff, so a long gameStore.flushTable turn names its caller.
// Its site is marked "async " and a cheap call is not recorded at all (no new "fast" rows).
function recordAsyncCall(table, fromFn, durationMs) {
  const elapsed = Math.max(0, Number(durationMs) || 0);
  if (elapsed < callerSiteMinMs) return;
  const { site, via } = callerPath(fromFn);
  recordSyncCaller(table, `async ${site}`, elapsed, via);
}

// `via`: the frames above the site, nearest first (b24). Each path is its own
// row, so a shared wrapper site splits into the checkpoints that reached it.
function recordSyncCaller(table, site, durationMs, via = "") {
  const tableText = String(table || "unknown");
  const siteText = String(site || "unknown");
  const viaText = String(via || "");
  addTimed(telemetrySyncCallers, `${tableText}@${siteText}@${viaText}`, Math.max(0, Number(durationMs) || 0),
    () => ({ table: tableText, site: siteText, ...(viaText ? { via: viaText } : {}), calls: 0, totalMs: 0, maximumMs: 0 }));
}

const byWindowTotal = (left, right) => right.totalMs - left.totalMs;
const roundMs = (value) => Math.round(value * 1000) / 1000;
function listTimed(map, limit) {
  return [...map.entries()]
    .map(([label, row]) => ({ label, ...row }))
    .sort(byWindowTotal)
    .slice(0, limit)
    .map(row => ({ ...row, totalMs: roundMs(row.totalMs), maximumMs: roundMs(row.maximumMs) }));
}

/**
 * Take and clear the telemetry window. The capture in
 * space/runtimePerformanceTelemetry.js calls this once per snapshot.
 */
function takeTelemetryWindow(nowMs = Date.now()) {
  const blockers = listTimed(telemetryBlockers, TELEMETRY_LIST_LIMIT);
  const phases = listTimed(telemetryPhases, TELEMETRY_LIST_LIMIT);
  const summary = {
    windowMs: Math.max(0, nowMs - telemetryStartedAtMs),
    top3: blockers.slice(0, 3),
    blockers,
    // Phases sit inside the blockers above (never add the two lists up).
    top3Phases: phases.slice(0, 3),
    phases,
    rows: [...telemetryRows.values()]
      .sort((left, right) => right.serializedRows - left.serializedRows)
      .slice(0, TELEMETRY_LIST_LIMIT)
      .map(row => ({ ...row })),
    syncCallers: listTimed(telemetrySyncCallers, TELEMETRY_LIST_LIMIT)
      .map(({ label, ...row }) => row),
  };
  telemetryBlockers.clear();
  telemetryPhases.clear();
  telemetryRows.clear();
  telemetrySyncCallers.clear();
  telemetryStartedAtMs = nowMs;
  return summary;
}

function measurePhase(phase, table, fn) {
  const started = performance.now();
  const marked = stallWatchdog.enter(buildLabel(phase, table));
  try { return fn(); }
  finally {
    stallWatchdog.leave(marked);
    recordPhase(phase, table, started, performance.now() - started);
  }
}

function measureSave(kind, table, fn, onSlowSave) {
  if (activeSave) return measure(kind, table, fn);
  activeSave = {};
  const started = performance.now();
  try { return measure(kind, table, fn); }
  finally {
    const elapsedMs = performance.now() - started;
    if (onSlowSave && elapsedMs >= 250) {
      try { onSlowSave(kind, table, elapsedMs, activeSave); }
      catch (_) { /* Diagnostics cannot alter a save result or exception. */ }
    }
    activeSave = null;
  }
}

function savePhases() {
  return activeSave ? { ...activeSave } : null;
}

function recordSlowTimer(label, startedAtPerfMs, durationMs) {
  let cumulative = cumulativeSlowTimers.get(label);
  if (!cumulative) {
    cumulative = { calls: 0, totalMs: 0, maximumMs: 0 };
    cumulativeSlowTimers.set(label, cumulative);
  }
  cumulative.calls += 1;
  cumulative.totalMs += durationMs;
  cumulative.maximumMs = Math.max(cumulative.maximumMs, durationMs);
  const windowMs = Math.min(durationMs, startedAtPerfMs + durationMs - windowStartedAtPerfMs);
  if (windowMs <= 0) return;
  let row = timerTotals.get(label);
  if (!row) { row = { calls: 0, totalMs: 0 }; timerTotals.set(label, row); }
  row.calls += 1;
  row.totalMs += windowMs;
}

/**
 * Wrap a repeating timer's callback so a slow run can be named. The label is
 * fixed here, once, so a run allocates nothing; below the threshold a run is
 * two clock reads and a compare.
 */
function wrapTimer(label, fn, thresholdMs = SLOW_TIMER_MS) {
  const name = String(label || "timer");
  return function measuredTimer(...args) {
    const startedAtPerfMs = performance.now();
    const marked = stallWatchdog.enter(name);
    try {
      return fn.apply(this, args);
    } finally {
      stallWatchdog.leave(marked);
      const durationMs = performance.now() - startedAtPerfMs;
      recordTimerRun(name, durationMs);
      if (durationMs >= thresholdMs) recordSlowTimer(name, startedAtPerfMs, durationMs);
    }
  };
}

// For a caller that already timed its own run.
function noteTimerRun(label, startedAtPerfMs, durationMs, thresholdMs = SLOW_TIMER_MS) {
  if (durationMs >= thresholdMs) recordSlowTimer(String(label), startedAtPerfMs, durationMs);
}

const byTotalMs = (left, right) => right.totalMs - left.totalMs;

function summarizeWindow() {
  return {
    timers: [...timerTotals.entries()].map(([label, row]) => ({ label, ...row })).sort(byTotalMs),
    phases: [...phaseTotals.entries()].map(([label, row]) => ({ label, ...row }))
      .sort((a, b) => b.totalMs - a.totalMs),
    totalMs: windowTotalMs,
    calls: windowCalls,
    byLabel: [...windowTotals.entries()]
      .map(([label, entry]) => ({ label, ...entry }))
      .sort((left, right) => right.totalMs - left.totalMs),
  };
}

function summarize() {
  return {
    cumulativeCalls,
    cumulativeTotalMs,
    byLabel: [...cumulativeByLabel.entries()]
      .map(([label, entry]) => ({ label, ...entry }))
      .sort((left, right) => right.totalMs - left.totalMs),
    // Wrapped timers whose run held the thread for SLOW_TIMER_MS or longer.
    slowTimers: [...cumulativeSlowTimers.entries()]
      .map(([label, entry]) => ({ label, ...entry })).sort(byTotalMs),
    // Every run of each wrapped timer since start-up (calls, total, longest, over 100 ms).
    timerRuns: [...cumulativeTimerRuns.entries()]
      .map(([label, entry]) => ({ label, ...entry })).sort(byTotalMs),
  };
}

module.exports = {
  observe(listener) {
    observer = listener;
    return () => { if (observer === listener) observer = null; };
  },
  measure,
  measureSave,
  measurePhase,
  wrapTimer,
  noteTimerRun,
  SLOW_TIMER_MS,
  recordPhase,
  // cumulative { calls, totalMs } of one phase on one table (deploymentRowTelemetry reads the livingCorporationStock diff from it)
  phaseTotalsFor(kind, table) { const row = phaseTotals.get(buildLabel(kind, table)); return row ? { calls: row.calls, totalMs: row.totalMs } : null; },
  recordFlushRows,
  recordSyncCall,
  recordAsyncCall,
  recordSyncCaller,
  callerSite,
  takeTelemetryWindow,
  savePhases,
  beginWindow,
  summarizeWindow,
  summarize,
  _testing: {
    record,
    setCallerSiteMinMs(value) {
      callerSiteMinMs = Number.isFinite(Number(value)) ? Number(value) : CALLER_SITE_MIN_MS;
    },
    reset() {
      windowTotals.clear();
      cumulativeByLabel.clear();
      phaseTotals.clear();
      timerTotals.clear();
      cumulativeSlowTimers.clear();
      cumulativeTimerRuns.clear();
      activeSave = null;
      windowStartedAtPerfMs = 0;
      windowTotalMs = 0;
      windowCalls = 0;
      cumulativeTotalMs = 0;
      cumulativeCalls = 0;
      depth = 0;
    },
    getDepth() {
      return depth;
    },
  },
};
