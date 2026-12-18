"use strict";

/**
 * TICK STALL WATCH
 *
 * The 100 ms space tick occasionally takes seconds. That is the most visible
 * performance fault a player can hit -- the whole cluster freezes -- and until
 * this module it was also the least explicable: `runtimeTick.workMs.maximum`
 * said a tick had cost 4.3 seconds and nothing anywhere said what it had been
 * doing. The tick profiler could not answer it either, because the profiler
 * averages a 100-tick window, and one four-second tick inside a hundred normal
 * ones is a number in a mean rather than an event with a cause.
 *
 * So this watches every tick, keeps only the current one's top-level costs, and
 * when a tick crosses the threshold it writes one report naming:
 *
 *   - which top-level sections were inside it, largest first;
 *   - which scene, if the time was scene work;
 *   - how much of it was garbage collection (from the GC observer the
 *     performance telemetry already runs);
 *   - how much of it was the main thread blocked in a synchronous primitive --
 *     a persistence-worker drain or a sqlite flush -- via
 *     `utils/mainThreadBlockLedger`;
 *   - and what is left over once all of those are subtracted.
 *
 * It is ON by default, because a stall that needs a flag turned on to be seen is
 * a stall nobody catches: they arrive minutes apart on a normally loaded server
 * and there is no repro to run under a profiler. The cost of being on is one
 * `performance.now()` pair per TOP-LEVEL section per tick -- roughly thirty
 * pairs -- and nothing at all inside them. The per-NPC `npc.think.*` lanes run
 * thousands of times a tick and are not worth timing on every ordinary tick.
 *
 * Nested timing retains the post-stall window by default. Continuous timing
 * is available explicitly; its measured cost grows with nested calls per tick.
 * Event-loop gaps between ticks of at least the threshold also report
 * timer/save blockers, and any wrapped repeating timer that ran slowly.
 *
 *   EVEJS_TICK_STALL_WATCH=0        turn it off entirely
 *   EVEJS_TICK_STALL_MS=2000        raise the threshold (default 1000)
 *   EVEJS_TICK_STALL_DEEP_TICKS=-1  always time nested frames
 *   EVEJS_TICK_STALL_DEEP_TICKS=0   never arm deep timing
 *   EVEJS_TICK_STALL_DEEP_TICKS=900 time 900 ticks after a stall (default)
 */

const log = require("../utils/logger");
const mainThreadBlockLedger = require("../utils/mainThreadBlockLedger");
const { performance } = require("perf_hooks");
const killProfile = require("../_secondary/killProfile");

const DEFAULT_THRESHOLD_MS = 1000;
const DEFAULT_DEEP_TICKS = 900; // Preserve the default until continuous timing is cheap at full-world scale.
const RECENT_STALL_LIMIT = 20;
const REPORTED_SECTION_LIMIT = 8;
const REPORTED_NESTED_LIMIT = 6;
const REPORTED_BLOCK_LIMIT = 4;

const ENABLED = process.env.EVEJS_TICK_STALL_WATCH !== "0";
const THRESHOLD_MS = (() => {
  const configured = Number(process.env.EVEJS_TICK_STALL_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_THRESHOLD_MS;
})();
const DEEP_TICKS = (() => {
  const setting = process.env.EVEJS_TICK_STALL_DEEP_TICKS;
  const configured = setting === undefined ? NaN : Number(setting);
  return Number.isFinite(configured) && configured >= -1 ? configured : DEFAULT_DEEP_TICKS;
})();

// Current tick only. Cleared at every tick boundary, so a stall report is about
// the tick that stalled and not about a window average that contains it.
const sectionTotals = new Map(); // label → { totalMs, calls }
const nestedTotals = new Map(); // label → { totalMs, calls }, deep ticks only
let frameDepth = 0;
let tickStartedAtPerfMs = 0;
let ticksObserved = 0;
let stallsObserved = 0;
let deepTicksRemaining = 0;
const recentStalls = [];
const recentGaps = [];
let tickEndedAtPerfMs = null;
let previousTargetMs = 100;
let gapsObserved = 0;

function isEnabled() {
  return ENABLED;
}

function getThresholdMs() {
  return THRESHOLD_MS;
}

function isDeep() {
  return DEEP_TICKS === -1 || deepTicksRemaining > 0;
}

function beginTick(startedAtPerfMs) {
  if (killProfile.enabled) killProfile.beginTick(startedAtPerfMs);
  if (!ENABLED) {
    return;
  }
  const started = Number(startedAtPerfMs);
  if (tickEndedAtPerfMs !== null && started - tickEndedAtPerfMs >= THRESHOLD_MS) {
    const gap = { capturedAtMs: Date.now(), gapMs: started - tickEndedAtPerfMs,
      overrunMs: started - tickEndedAtPerfMs - previousTargetMs,
      blocking: mainThreadBlockLedger.summarizeWindow() };
    gapsObserved++;
    recentGaps.push(gap);
    if (recentGaps.length > RECENT_STALL_LIMIT) recentGaps.shift();
    // Deferred for the same reason as a stall report: the GC observer delivers
    // its entries asynchronously. A long collection between two ticks is a gap
    // with no save and no timer in it, and used to read as "cause unknown".
    const gapStartedAtPerfMs = tickEndedAtPerfMs;
    setImmediate(() => {
      gap.gc = collectGcPauses(gapStartedAtPerfMs, started);
      log.warn(describeGap(gap));
    });
  }
  sectionTotals.clear();
  nestedTotals.clear();
  frameDepth = 0;
  tickStartedAtPerfMs = Number(startedAtPerfMs);
  ticksObserved += 1;
  if (deepTicksRemaining > 0) {
    deepTicksRemaining -= 1;
  }
  mainThreadBlockLedger.beginWindow(tickStartedAtPerfMs);
}

/**
 * Open a timed frame. Returns the start timestamp for the caller to hand back,
 * or 0 when the frame is nested and deep timing is not armed (or the watch is
 * off) -- in which case the caller pays for no clock read at all, which is the
 * whole reason the per-NPC section calls are affordable on an ordinary tick.
 */
function enterFrame() {
  if (!ENABLED) {
    return 0;
  }
  frameDepth += 1;
  return frameDepth === 1 || isDeep() ? performance.now() : 0;
}

function exitFrame(label, startedAtPerfMs) {
  if (!ENABLED) {
    return;
  }
  frameDepth = Math.max(0, frameDepth - 1);
  if (!(startedAtPerfMs > 0)) {
    return;
  }
  const elapsedMs = performance.now() - startedAtPerfMs;
  const key = String(label);
  // After decrementing, a depth still above zero means this frame had a parent,
  // so its milliseconds are already inside that parent's row. Nested rows are
  // context, never addends.
  const totals = frameDepth > 0 ? nestedTotals : sectionTotals;
  let entry = totals.get(key);
  if (!entry) {
    entry = { totalMs: 0, calls: 0 };
    totals.set(key, entry);
  }
  entry.totalMs += elapsedMs;
  entry.calls += 1;
}

function collectGcPauses(startPerfMs, endPerfMs) {
  try {
    // Lazy: the telemetry module owns the GC observer, and requiring it from
    // here at load time would make the pair circular through the runtime.
    const telemetry = require("./runtimePerformanceTelemetry");
    if (typeof telemetry.getGcPausesBetween !== "function") {
      return null;
    }
    return telemetry.getGcPausesBetween(startPerfMs, endPerfMs);
  } catch (error) {
    return { unavailable: error.message };
  }
}

function formatMs(value) {
  return `${(Math.round(Number(value) * 10) / 10).toFixed(1)} ms`;
}

function buildStall(tickSummary, sections, nested = [], capturedBlocking, startedAt = tickStartedAtPerfMs) {
  const tickDurationMs = Number(tickSummary.tickDurationMs);
  const endPerfMs = startedAt + tickDurationMs;
  const blocking = capturedBlocking || mainThreadBlockLedger.summarizeWindow();
  const gc = collectGcPauses(startedAt, endPerfMs);
  const attributedMs = sections.reduce((sum, section) => sum + section.totalMs, 0);
  return {
    capturedAtMs: Date.now(),
    thresholdMs: THRESHOLD_MS,
    tickDurationMs,
    actualIntervalMs: Number(tickSummary.actualIntervalMs) || 0,
    targetTickIntervalMs: Number(tickSummary.targetTickIntervalMs) || 0,
    tickedSceneCount: Number(tickSummary.tickedSceneCount) || 0,
    sections: sections.slice(0, REPORTED_SECTION_LIMIT),
    // Present only on a stall that landed inside the deep window armed by an
    // earlier one. Already counted inside their parents.
    nested: nested.slice(0, REPORTED_NESTED_LIMIT),
    // Everything the tick spent outside any top-level section. A large figure
    // here is itself the finding: it means the cost is in tick() code that no
    // section wraps, and the next move is to wrap it.
    unattributedMs: Math.max(0, tickDurationMs - attributedMs),
    blocking: {
      phases: (blocking.phases || []).slice(0, 12),
      totalMs: blocking.totalMs,
      calls: blocking.calls,
      byLabel: blocking.byLabel.slice(0, REPORTED_BLOCK_LIMIT),
    },
    gc,
  };
}

function describeStall(stall) {
  const lines = [
    `[TickStall] space tick took ${formatMs(stall.tickDurationMs)} against a ` +
      `${stall.targetTickIntervalMs} ms target ` +
      `(interval ${formatMs(stall.actualIntervalMs)}, ${stall.tickedSceneCount} scenes ticked)`,
  ];
  for (const section of stall.sections) {
    lines.push(
      `    ${section.label.padEnd(40)} ${formatMs(section.totalMs).padStart(12)}` +
        ` (${section.calls} call${section.calls === 1 ? "" : "s"})`,
    );
  }
  lines.push(`    ${"unattributed to any section".padEnd(40)} ${formatMs(stall.unattributedMs).padStart(12)}`);
  if (Array.isArray(stall.nested) && stall.nested.length > 0) {
    lines.push("  inside those, largest first (already counted above):");
    for (const entry of stall.nested) {
      lines.push(
        `    ↳ ${entry.label.padEnd(38)} ${formatMs(entry.totalMs).padStart(12)}` +
          ` (${entry.calls} call${entry.calls === 1 ? "" : "s"})`,
      );
    }
  } else if (stall.deepArmed) {
    lines.push("  deep timing armed — the next stall within 900 ticks will name what is inside these");
  }
  if (stall.blocking.calls > 0) {
    const detail = stall.blocking.byLabel
      .map((entry) => `${entry.label} ${formatMs(entry.totalMs)} × ${entry.calls}`)
      .join(", ");
    lines.push(
      `  main thread blocked synchronously for ${formatMs(stall.blocking.totalMs)}` +
        ` across ${stall.blocking.calls} call${stall.blocking.calls === 1 ? "" : "s"}: ${detail}`,
    );
  } else {
    lines.push("  main thread blocked synchronously for 0.0 ms — no persistence or sqlite wait inside this tick");
  }
  if (stall.blocking.phases?.length) {
    lines.push("  save phases (inside the blocking calls): " + stall.blocking.phases
      .map(row => `${row.label} ${formatMs(row.totalMs)} × ${row.calls}`).join(", "));
  }
  if (stall.gc && Number.isFinite(stall.gc.totalMs)) {
    lines.push(
      `  garbage collection inside the tick: ${formatMs(stall.gc.totalMs)}` +
        ` across ${stall.gc.count} pause${stall.gc.count === 1 ? "" : "s"}` +
        ` (largest ${formatMs(stall.gc.maximumMs)})`,
    );
  } else if (stall.gc && stall.gc.unavailable) {
    lines.push(`  garbage collection inside the tick: unavailable (${stall.gc.unavailable})`);
  }
  return lines.join("\n");
}

function describeGap(gap) {
  const blockers = gap.blocking.byLabel.slice(0, REPORTED_BLOCK_LIMIT)
    .map(row => `${row.label} ${formatMs(row.totalMs)} × ${row.calls}`).join(", ");
  const phases = (gap.blocking.phases || []).slice(0, 12)
    .map(row => `${row.label} ${formatMs(row.totalMs)}`).join(", ");
  // Wrapped repeating timers whose run held the thread (mainThreadBlockLedger.wrapTimer).
  const timers = (gap.blocking.timers || []).slice(0, REPORTED_BLOCK_LIMIT)
    .map(row => `${row.label} ${formatMs(row.totalMs)} × ${row.calls}`).join(", ");
  const gc = gap.gc && gap.gc.totalMs > 0
    ? `garbage collection ${formatMs(gap.gc.totalMs)} across ${gap.gc.count} ` +
      `pause${gap.gc.count === 1 ? "" : "s"} (largest ${formatMs(gap.gc.maximumMs)})`
    : "";
  const cause = [blockers, timers && `slow timers: ${timers}`, gc].filter(Boolean).join("; ");
  return `[TickGap] event loop between space ticks took ${formatMs(gap.gapMs)} ` +
    `(interval overrun ${formatMs(gap.overrunMs)}); ` +
    (cause || "no recorded save or timer; cause unknown") + (phases ? `; save phases: ${phases}` : "");
}

/**
 * Called once per tick with the summary the runtime just built. Below the
 * threshold this is a compare and a return.
 *
 * The report is emitted on setImmediate rather than inline, because the GC
 * observer delivers its entries for this tick asynchronously: asking for them
 * before the event loop turns would report every stall as GC-free whether or
 * not it was.
 */
function finishTick(runtime, tickSummary) {
  if (killProfile.enabled) killProfile.finishTick(tickSummary, THRESHOLD_MS);
  if (!ENABLED || !tickSummary) {
    return null;
  }
  const tickDurationMs = Number(tickSummary.tickDurationMs);
  if (!Number.isFinite(tickDurationMs)) return null;
  const startedAt = tickStartedAtPerfMs;
  const blocking = tickDurationMs >= THRESHOLD_MS ? mainThreadBlockLedger.summarizeWindow() : null;
  tickEndedAtPerfMs = tickStartedAtPerfMs + tickDurationMs;
  previousTargetMs = Number(tickSummary.targetTickIntervalMs) || 100;
  // Capture the tick before resetting; delayed diagnostics must never read the
  // next tick's window. Subsequent timer saves belong to the inter-tick gap.
  mainThreadBlockLedger.beginWindow(tickEndedAtPerfMs);
  if (!Number.isFinite(tickDurationMs) || tickDurationMs < THRESHOLD_MS) {
    return null;
  }
  stallsObserved += 1;
  const toRows = (totals) =>
    [...totals.entries()]
      .map(([label, entry]) => ({ label, totalMs: entry.totalMs, calls: entry.calls }))
      .sort((left, right) => right.totalMs - left.totalMs);
  const sections = toRows(sectionTotals);
  const nested = toRows(nestedTotals);
  // Arm (or re-arm) deep timing. A stall that already had it keeps it, because
  // the interesting one may be the stall after this.
  const deepArmed = DEEP_TICKS > 0;
  if (deepArmed) {
    deepTicksRemaining = DEEP_TICKS;
  }
  setImmediate(() => {
    let stall;
    try {
      stall = buildStall(tickSummary, sections, nested, blocking, startedAt);
      stall.deepArmed = deepArmed;
      log.warn(describeStall(stall));
    } catch (error) {
      log.warn(`[TickStall] stall report failed: ${error.message}`);
      return;
    }
    recentStalls.push(stall);
    if (recentStalls.length > RECENT_STALL_LIMIT) {
      recentStalls.shift();
    }
    if (runtime && typeof runtime === "object") {
      runtime._recentTickStalls = recentStalls;
    }
  });
  return { tickDurationMs, sections };
}

function getRecentStalls() {
  return recentStalls.slice();
}

function summarize() {
  return {
    enabled: ENABLED,
    thresholdMs: THRESHOLD_MS,
    gapsObserved,
    recentGaps: recentGaps.slice(-5),
    deepTicks: DEEP_TICKS,
    deepTicksRemaining,
    ticksObserved,
    stallsObserved,
    retainedStallLimit: RECENT_STALL_LIMIT,
    recent: recentStalls.slice(-5),
  };
}

module.exports = {
  DEFAULT_THRESHOLD_MS,
  DEFAULT_DEEP_TICKS,
  isEnabled,
  isDeep,
  getThresholdMs,
  beginTick,
  enterFrame,
  exitFrame,
  finishTick,
  getRecentStalls,
  getRecentGaps: () => recentGaps.slice(),
  summarize,
  _testing: {
    buildStall,
    describeStall,
    describeGap,
    setTickStartForTests(startedAtPerfMs) {
      tickStartedAtPerfMs = Number(startedAtPerfMs);
    },
    reset() {
      sectionTotals.clear();
      nestedTotals.clear();
      frameDepth = 0;
      tickStartedAtPerfMs = 0;
      ticksObserved = 0;
      stallsObserved = 0;
      deepTicksRemaining = 0;
      recentStalls.length = 0;
      recentGaps.length = 0;
      tickEndedAtPerfMs = null;
      previousTargetMs = 100;
      gapsObserved = 0;
    },
    armDeep(ticks) {
      deepTicksRemaining = Number(ticks) || 0;
    },
    getFrameDepth() {
      return frameDepth;
    },
    getSectionTotals() {
      return [...sectionTotals.entries()].map(([label, entry]) => ({ label, ...entry }));
    },
    getNestedTotals() {
      return [...nestedTotals.entries()].map(([label, entry]) => ({ label, ...entry }));
    },
  },
};
