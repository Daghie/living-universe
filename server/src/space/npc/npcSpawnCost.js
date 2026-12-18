"use strict";

// WHAT A HULL SPAWN COSTS, PHASE BY PHASE (issue 16).
//
// The same spawn path has been measured at ~10 ms per hull and at ~1.2 s per
// hull inside one function (docs/FLEET-SCALE.md § The fifth run), and the
// section that says so (`livingUniverse.materialize.spawn`) is one number for
// the whole call: it cannot say which phase decided between those two costs.
// This module names them.
//
// A trace is opened by the caller that owns the spawn (livingUniverseRuntime's
// spawnAtAnchor), joined by the layers underneath (npcService, nativeNpcService,
// materializeNativeRuntimeEntity) through phase(), and closed once. On close it
// is recorded, and:
//   - a spawn at or over SLOW_SPAWN_MS logs a WARN with the whole breakdown,
//     rate-limited to one every SLOW_WARN_INTERVAL_MS (the count is kept);
//   - a summary with the worst spawn since the last one logs every
//     SUMMARY_INTERVAL_MS while spawns happen.
// The same numbers stay readable from status (`scheduler.metrics.spawnCost`)
// so the 10k/15k runs can quote them without log mining.
//
// Cost when nobody is tracing: one null check per phase() call. The trace
// itself costs two clock reads per named phase; a spawn is not a per-tick
// per-entity operation, so that is affordable always-on, which is what the
// live-world diagnosis needs.
//
// Phases nest (native.materialize.scene is inside native.materialize is inside
// native.entity), so they do not add up to the total: the names carry the
// nesting, exactly like the tick profiler's rows.

const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));

// The same bar an observed flight uses to say it was slow.
const SLOW_SPAWN_MS = 250;
const SLOW_WARN_INTERVAL_MS = 5_000;
const SUMMARY_INTERVAL_MS = 60_000;
// A context object is copied into the metrics; keep it small and primitives only.
const CONTEXT_FIELDS = ["flightID", "family", "systemID", "phase", "source", "groupID"];

function clock() {
  return typeof performance === "object" && performance && typeof performance.now === "function"
    ? performance.now()
    : Number(process.hrtime.bigint()) / 1e6;
}

function round1(ms) {
  return Math.round((Number(ms) || 0) * 10) / 10;
}

function pickContext(context) {
  const picked = {};
  if (!context || typeof context !== "object") {
    return picked;
  }
  for (const field of CONTEXT_FIELDS) {
    const value = context[field];
    if (value === undefined || value === null || value === "") {
      continue;
    }
    picked[field] = typeof value === "string" || typeof value === "number"
      ? value
      : String(value);
  }
  return picked;
}

function createBreakdown(phases) {
  const rows = [];
  for (const [name, ms] of phases) {
    if (ms > 0) {
      rows.push([name, round1(ms)]);
    }
  }
  rows.sort((left, right) => right[1] - left[1]);
  const breakdown = {};
  for (const [name, ms] of rows) {
    breakdown[name] = ms;
  }
  return breakdown;
}

function formatBreakdown(breakdown) {
  const parts = [];
  for (const [name, ms] of Object.entries(breakdown || {})) {
    if (ms >= 0.1) {
      parts.push(`${name}=${ms}`);
    }
  }
  return parts.length > 0 ? parts.join(" ") : "no phase over 0.1 ms";
}

function createMetrics() {
  return {
    spawns: 0,
    hulls: 0,
    slowSpawns: 0,
    maxTotalMs: 0,
    maxTotalAtMs: 0,
    maxTotalBreakdown: null,
    maxTotalContext: null,
    lastTotalMs: 0,
    lastBreakdown: null,
    lastContext: null,
    // Worst single call of every named phase since boot.
    phaseMax: {},
    // The worst spawn of each family, so "the slow class" has a name.
    familyMax: {},
  };
}

let metrics = createMetrics();
// The open trace, or null. One spawn at a time: the spawn path is synchronous
// and the layers underneath are called from the same stack.
let active = null;
let lastSlowWarnAtMs = -Infinity;
let lastSummaryAtMs = -Infinity;
let summary = { spawns: 0, hulls: 0, slowSpawns: 0, peakMs: 0, peakBreakdown: null, peakContext: null };

// Start a trace. Returns null when one is already open (a nested caller joins
// the open trace rather than starting a second one; the context of the outer
// caller is the one kept).
function begin(context) {
  if (active) {
    return null;
  }
  active = {
    startedAtMs: clock(),
    context: pickContext(context),
    phases: new Map(),
    hulls: 0,
    hullMaxMs: 0,
    hullTotalMs: 0,
    stack: [],
  };
  return active;
}

function isTracing() {
  return active !== null;
}

// Add one hull's spawn time to the open trace, counted once per hull.
function noteHull(elapsedMs) {
  if (!active) {
    return;
  }
  const ms = Math.max(0, Number(elapsedMs) || 0);
  active.hulls += 1;
  active.hullTotalMs += ms;
  if (ms > active.hullMaxMs) {
    active.hullMaxMs = ms;
  }
}

function beginPhase(name) {
  if (!active) {
    return null;
  }
  const label = String(name || "").trim();
  if (!label) {
    return null;
  }
  const token = { label, startedAtMs: clock() };
  active.stack.push(token);
  return token;
}

function endPhase(token) {
  if (!token || !active) {
    return;
  }
  const elapsedMs = clock() - token.startedAtMs;
  // Pop the token even if a throw left later tokens behind: the token itself
  // is the unit of timing, the stack is only for the (unused) nesting guard.
  const index = active.stack.lastIndexOf(token);
  if (index >= 0) {
    active.stack.length = index;
  }
  active.phases.set(token.label, (active.phases.get(token.label) || 0) + elapsedMs);
  if (elapsedMs > (metrics.phaseMax[token.label] || 0)) {
    metrics.phaseMax[token.label] = round1(elapsedMs);
  }
}

// Time fn() under a named phase, when a trace is open.
function phase(name, fn) {
  if (!active) {
    return fn();
  }
  const token = beginPhase(name);
  try {
    return fn();
  } finally {
    endPhase(token);
  }
}

// Close and record the trace opened by begin(). Safe with null (a begin() that
// declined because another trace was open).
function end(trace) {
  if (!trace || trace !== active) {
    return;
  }
  active = null;
  const totalMs = clock() - trace.startedAtMs;
  // A refusal (no hull spawned, no real work) is not a spawn: recording it
  // would put zero-cost rows into every median and count attempts the spawn
  // never made. A slow attempt that failed before any hull still reports.
  if (trace.hulls === 0 && totalMs < SLOW_SPAWN_MS) {
    return;
  }
  const breakdown = createBreakdown(trace.phases);
  if (trace.hullMaxMs > 0) {
    // Not a phase: the single worst hull inside this spawn.
    breakdown["native.hull.max"] = round1(trace.hullMaxMs);
  }
  metrics.spawns += 1;
  metrics.hulls += trace.hulls;
  metrics.lastTotalMs = round1(totalMs);
  metrics.lastBreakdown = breakdown;
  metrics.lastContext = trace.context;
  if (totalMs > metrics.maxTotalMs) {
    metrics.maxTotalMs = round1(totalMs);
    metrics.maxTotalAtMs = Date.now();
    metrics.maxTotalBreakdown = breakdown;
    metrics.maxTotalContext = trace.context;
  }
  const family = String(trace.context.family || trace.context.source || "unknown");
  const familyEntry = metrics.familyMax[family] || { maxMs: 0, breakdown: null, context: null };
  if (totalMs > familyEntry.maxMs) {
    metrics.familyMax[family] = {
      maxMs: round1(totalMs),
      breakdown,
      context: trace.context,
    };
  }
  summary.spawns += 1;
  summary.hulls += trace.hulls;
  if (totalMs > summary.peakMs) {
    summary.peakMs = round1(totalMs);
    summary.peakBreakdown = breakdown;
    summary.peakContext = trace.context;
  }
  const nowMs = Date.now();
  // A measurement run asks for every spawn, not only the slow ones: medians of
  // N captures need N rows. Developer switch, never a config setting.
  if (process.env.EVEJS_SPAWN_COST_LOG === "all") {
    log.info(
      `[LivingUniverse] hull spawn ${describe(trace.context)} ` +
        `hulls=${trace.hulls} total=${round1(totalMs)} ms ` +
        `hullMax=${round1(trace.hullMaxMs)} ms | ${formatBreakdown(breakdown)}`,
    );
  }
  if (totalMs >= SLOW_SPAWN_MS) {
    metrics.slowSpawns += 1;
    summary.slowSpawns += 1;
    if (nowMs - lastSlowWarnAtMs >= SLOW_WARN_INTERVAL_MS) {
      lastSlowWarnAtMs = nowMs;
      log.warn(
        `[LivingUniverse] hull spawn slow ${describe(trace.context)} ` +
          `hulls=${trace.hulls} total=${round1(totalMs)} ms ` +
          `hullMax=${round1(trace.hullMaxMs)} ms | ${formatBreakdown(breakdown)}`,
      );
    }
  }
  if (nowMs - lastSummaryAtMs >= SUMMARY_INTERVAL_MS) {
    lastSummaryAtMs = nowMs;
    if (summary.spawns > 0) {
      log.info(
        `[LivingUniverse] hull spawns ${summary.spawns} (${summary.hulls} hulls) ` +
          `${summary.slowSpawns} over ${SLOW_SPAWN_MS} ms, worst ` +
          `${describe(summary.peakContext)} total=${summary.peakMs} ms | ` +
          `${formatBreakdown(summary.peakBreakdown)}`,
      );
    }
    summary = { spawns: 0, hulls: 0, slowSpawns: 0, peakMs: 0, peakBreakdown: null, peakContext: null };
  }
}

function describe(context) {
  const parts = [];
  if (context && context.flightID) parts.push(`flight=${context.flightID}`);
  if (context && context.family) parts.push(`family=${context.family}`);
  if (context && context.systemID) parts.push(`system=${context.systemID}`);
  if (context && context.phase) parts.push(`phase=${context.phase}`);
  if (context && context.groupID) parts.push(`group=${context.groupID}`);
  if (context && context.source) parts.push(`source=${context.source}`);
  return parts.length > 0 ? parts.join(" ") : "context=none";
}

// Plain, detached copy for status readers. Rebuilt on each read: the object is
// small (a handful of phase rows) and status is read on a timer, never per tick.
function getMetrics() {
  return {
    spawns: metrics.spawns,
    hulls: metrics.hulls,
    slowSpawns: metrics.slowSpawns,
    maxTotalMs: metrics.maxTotalMs,
    maxTotalAtMs: metrics.maxTotalAtMs,
    maxTotalBreakdown: metrics.maxTotalBreakdown ? { ...metrics.maxTotalBreakdown } : null,
    maxTotalContext: metrics.maxTotalContext ? { ...metrics.maxTotalContext } : null,
    lastTotalMs: metrics.lastTotalMs,
    lastBreakdown: metrics.lastBreakdown ? { ...metrics.lastBreakdown } : null,
    lastContext: metrics.lastContext ? { ...metrics.lastContext } : null,
    phaseMax: { ...metrics.phaseMax },
    familyMax: Object.fromEntries(
      Object.entries(metrics.familyMax).map(([family, entry]) => [family, {
        maxMs: entry.maxMs,
        breakdown: entry.breakdown ? { ...entry.breakdown } : null,
        context: entry.context ? { ...entry.context } : null,
      }]),
    ),
  };
}

// A world reset (resize, live reset, test fixture) starts from zero again.
function reset() {
  active = null;
  metrics = createMetrics();
  lastSlowWarnAtMs = -Infinity;
  lastSummaryAtMs = -Infinity;
  summary = { spawns: 0, hulls: 0, slowSpawns: 0, peakMs: 0, peakBreakdown: null, peakContext: null };
}

module.exports = {
  SLOW_SPAWN_MS,
  begin,
  beginPhase,
  end,
  endPhase,
  getMetrics,
  isTracing,
  noteHull,
  phase,
  reset,
};
module.exports._testing = {
  reset,
};
