"use strict";

/**
 * TICK PROFILER
 *
 * Per-subsystem timing for the 10 Hz space tick. The runtime already tracks
 * per-SCENE tick cost (scene._lastTickWorkMs); this adds the per-SUBSYSTEM
 * breakdown WITHIN a scene tick (npc/drone/fighter/mining/...).
 *
 * Two outputs:
 *
 * 1. Always on: a breakdown of each runtime tick, taken by the runtime with
 *    takeTickBreakdown() and attached to its tick summary, which the server
 *    health monitor reads. It uses SELF time: a section nested inside another
 *    (superTitanShow inside mv.entityLoop) is subtracted from its parent, so the
 *    parts add up to the tick. Each tick also names its most expensive scene and
 *    that scene's largest part.
 *
 *    LU: with EVEJS_TICK_PROFILE off, only SHALLOW sections and phases are timed
 *    for it -- those opened directly in the runtime tick or directly in a scene
 *    (livingUniverse, structures, scene.prepare, npc, drone, mv.*, ...). Deeper
 *    ones (the per-NPC npc.think.* lanes, up to tens of thousands of calls per
 *    tick) run untimed and their time stays in their shallow parent's row, so the
 *    always-on breakdown costs a clock read per subsystem, not per NPC.
 *    server/tests/perf/deepTimingOverhead.js is the measurement behind that.
 *    Phases (now()/add()) push no frame, so a section or phase opened inside an
 *    mv.* phase still counts as shallow and is timed. Outside a runtime tick
 *    (after takeTickBreakdown, before the next tickBoundary) nothing is timed.
 *
 * 2. EVEJS_TICK_PROFILE=1: the [TickProfile] log every EVEJS_TICK_PROFILE_EVERY
 *    runtime ticks (default 100, about 10 s), with every section timed. LU's
 *    format: inclusive times, nested rows marked, the denominator is the whole
 *    runtime tick (recordTickTotal), and after-tick housekeeping
 *    (sectionOutsideTick) shown on its own rows. Gridcheck's perf tool parses it.
 *
 * Usage:
 *   tickProfiler.section("npc", () => npcService.tickScene(scene, now));   // per subsystem
 *   const t = tickProfiler.now(); ...; tickProfiler.add("mv.entityLoop", t); // inline phase
 *   tickProfiler.beginScene(scene); ...; tickProfiler.endScene(scene, ms);    // around a scene tick
 *   tickProfiler.tickBoundary(); ...; tickProfiler.takeTickBreakdown(ms);     // once per runtime tick
 */

const log = require("../utils/logger");
const tickStallWatch = require("./tickStallWatch");

// performance.now() only stamps the tick span for CPU-profile cutting; timing uses
// hrtime (the clock LU's profiler tests drive).
const perfHooks = require("node:perf_hooks");
const perfNow = perfHooks && perfHooks.performance
  ? () => perfHooks.performance.now()
  : () => null;

const LOG_ENABLED = process.env.EVEJS_TICK_PROFILE === "1";
const LOG_EVERY_TICKS = Math.max(1, Number(process.env.EVEJS_TICK_PROFILE_EVERY) || 100);

// Breakdown labels for the time no section covers.
const SCENE_OTHER_LABEL = "scene.other";
const OUTSIDE_SCENES_LABEL = "runtime.outsideScenes";

// [TickProfile] log window (inclusive times).
const logTotals = new Map(); // label → { totalMs, calls }
const outsideTickTotals = new Map();
let logTickCount = 0;
let logSceneTotalMs = 0; // sum of full per-scene tick cost across the window
let logTickTotalMs = 0; // sum of full runtime tick() duration across the window

// Current runtime tick (self times).
let tickSelfMs = new Map(); // label → ms, summed across scenes
let tickSceneTotalMs = 0;
let worstScene = null;
let tickPerfStartMs = null; // performance.now() at tickBoundary, for the CPU close watch
// Nesting frames: each holds the time its child sections took. The bottom
// frame is the runtime tick; beginScene pushes one per scene.
let frames = [{ childMs: 0 }];
let sceneFrame = null;
let sceneSelfMs = null; // label → ms for the scene being ticked
let clock = () => Number(process.hrtime.bigint()) / 1e6;
let inTick = false; // between tickBoundary and takeTickBreakdown

function isEnabled() {
  return LOG_ENABLED;
}

function topFrame() {
  return frames[frames.length - 1];
}

// LU: a section or phase opened directly in the runtime tick or in a scene,
// while a runtime tick is open (tickBoundary .. takeTickBreakdown). Off-tick work
// (tickControllersByEntityID from npcRuntime, dormancy, anchor relevance) would
// otherwise see only frames[0] and time every per-NPC lane, and the next
// tickBoundary discards it anyway. Everything is timed when the log is on.
function isTimedHere() {
  if (LOG_ENABLED) return true;
  if (!inTick) return false;
  const top = topFrame();
  return top === frames[0] || top === sceneFrame;
}

function recordSelf(label, selfMs) {
  const ms = selfMs > 0 ? selfMs : 0;
  tickSelfMs.set(label, (tickSelfMs.get(label) || 0) + ms);
  if (sceneSelfMs) sceneSelfMs.set(label, (sceneSelfMs.get(label) || 0) + ms);
}

function recordLog(label, elapsedMs) {
  if (!LOG_ENABLED) return;
  let entry = logTotals.get(label);
  if (!entry) {
    entry = { totalMs: 0, calls: 0 };
    logTotals.set(label, entry);
  }
  entry.totalMs += elapsedMs;
  entry.calls += 1;
}

// The full cost of one runtime tick, which is a larger thing than the scene work
// inside it: the Living Universe pass, the structure timers and the per-scene
// prepare/cleanup steps all live in tick() and none of them is in any scene's
// _lastTickWorkMs. Using the scene sum as the denominator made those rows read as
// a share of a total they were not part of -- livingUniverse routinely reported
// "13.1%" of a number that excluded it.
function recordTickTotal(ms) {
  if (!LOG_ENABLED) {
    return;
  }
  logTickTotalMs += Math.max(0, Number(ms) || 0);
}

// Housekeeping runs after the simulation's measured end. Keep its cost visible
// without subtracting it from a tick total that never included it. Log only: the
// tick's breakdown was already taken.
function sectionOutsideTick(label, fn) {
  if (!LOG_ENABLED) return fn();
  const start = clock();
  try { return fn(); } finally {
    let entry = outsideTickTotals.get(label);
    if (!entry) {
      entry = { totalMs: 0, calls: 0 };
      outsideTickTotals.set(label, entry);
    }
    entry.totalMs += clock() - start;
    entry.calls += 1;
  }
}

// Time fn() under `label`.
//
// The stall watch shares these call sites rather than adding its own, because
// the sections are already where the tick's costs are named. It only times
// TOP-LEVEL frames, so the per-NPC lanes underneath cost it a ++ and a -- and
// no clock read; see space/tickStallWatch.js.
function section(label, fn) {
  const timed = isTimedHere();
  if (!timed && !tickStallWatch.isEnabled()) {
    return fn();
  }
  const frameStartedAtPerfMs = tickStallWatch.enterFrame();
  if (!timed) {
    try {
      return fn();
    } finally {
      tickStallWatch.exitFrame(label, frameStartedAtPerfMs);
    }
  }
  const frame = { childMs: 0 };
  frames.push(frame);
  const start = clock();
  try {
    return fn();
  } finally {
    const elapsedMs = clock() - start;
    if (topFrame() === frame) frames.pop();
    topFrame().childMs += elapsedMs;
    recordSelf(label, elapsedMs - frame.childMs);
    recordLog(label, elapsedMs);
    tickStallWatch.exitFrame(label, frameStartedAtPerfMs);
  }
}

// Inline phase timing for large blocks that cannot be wrapped in a section()
// closure without rewriting control flow (the multi-hundred-line per-entity
// movement/destiny loop). If the block throws before add(), nothing is
// recorded and its time falls into scene.other. A deep phase with the log off
// gets null and add() ignores it (see isTimedHere).
function now() {
  if (!isTimedHere()) return null;
  const frame = topFrame();
  return { startMs: clock(), frame, childMarkMs: frame.childMs };
}

function add(label, token) {
  if (!token || typeof token.startMs !== "number") return;
  const elapsedMs = clock() - token.startMs;
  const nestedMs = token.frame.childMs - token.childMarkMs;
  const selfMs = elapsedMs - nestedMs;
  // Sections inside the phase already added their time to this frame.
  token.frame.childMs += Math.max(0, selfMs);
  recordSelf(label, selfMs);
  recordLog(label, elapsedMs);
  // Let the flight harness reuse this inclusive sample without reading the
  // clock again or depending on the internal shape of a phase token.
  return elapsedMs;
}

function beginScene(_scene) {
  sceneFrame = { childMs: 0 };
  frames.push(sceneFrame);
  sceneSelfMs = new Map();
}

// Closes the scene opened by beginScene. workMs is the scene's full measured
// tick cost (scene._lastTickWorkMs).
function endScene(scene, workMs) {
  const ms = Math.max(0, Number(workMs) || 0);
  if (sceneFrame) {
    const index = frames.lastIndexOf(sceneFrame);
    if (index > 0) frames.length = index;
    recordSelf(SCENE_OTHER_LABEL, ms - sceneFrame.childMs);
  }
  tickSceneTotalMs += ms;
  if (LOG_ENABLED) logSceneTotalMs += ms;
  if (!worstScene || ms > worstScene.workMs) {
    let topLabel = null;
    let topMs = 0;
    if (sceneSelfMs) {
      for (const [label, labelMs] of sceneSelfMs) {
        if (labelMs > topMs) {
          topLabel = label;
          topMs = labelMs;
        }
      }
    }
    worstScene = {
      systemID: Number(scene && scene.systemID) || 0,
      workMs: ms,
      topLabel,
      topMs,
    };
  }
  sceneFrame = null;
  sceneSelfMs = null;
}

// Older call site: the runtime measures a scene total without beginScene.
function recordSceneTotal(ms) {
  endScene(null, ms);
}

function resetTick() {
  tickSelfMs = new Map();
  tickSceneTotalMs = 0;
  worstScene = null;
  frames = [{ childMs: 0 }];
  sceneFrame = null;
  sceneSelfMs = null;
}

// Call once at the start of each runtime tick. Every LOG_EVERY_TICKS ticks,
// with EVEJS_TICK_PROFILE=1, it logs the accumulated breakdown and resets.
function tickBoundary() {
  resetTick();
  inTick = true;
  tickPerfStartMs = perfNow();
  if (!LOG_ENABLED) return;
  logTickCount += 1;
  if (logTickCount < LOG_EVERY_TICKS) return;
  logBreakdown();
  logTotals.clear();
  outsideTickTotals.clear();
  logTickCount = 0;
  logSceneTotalMs = 0;
  logTickTotalMs = 0;
}

// The finished runtime tick's breakdown, for its tick summary. tickDurationMs
// is the whole runtime tick; what no scene covered becomes runtime.outsideScenes.
function takeTickBreakdown(tickDurationMs) {
  const subsystemMs = {};
  for (const [label, ms] of tickSelfMs) {
    if (ms > 0) subsystemMs[label] = ms;
  }
  // Sections run outside any scene are already counted under their own label.
  const outsideMs = Math.max(
    0,
    (Number(tickDurationMs) || 0) - tickSceneTotalMs - frames[0].childMs,
  );
  if (outsideMs > 0) subsystemMs[OUTSIDE_SCENES_LABEL] = outsideMs;
  const result = {
    subsystemMs,
    worstScene: worstScene ? { ...worstScene } : null,
    // performance.now() span of the tick, so a CPU profile can be cut to it.
    perfStartMs: tickPerfStartMs,
    perfEndMs: perfNow(),
  };
  tickPerfStartMs = null;
  inTick = false;
  resetTick();
  return result;
}

// A label is nested when another RECORDED label is a strict prefix of it at a
// dot boundary — "npc.think.combat" is inside "npc" because a bare "npc"
// section exists, while "mv.entityLoop" is top-level because no bare "mv" one
// does. Only recorded ancestors count: inventing them from the dots alone would
// silently demote every mv.* row and take the whole movement lane out of the
// total.
function isNestedLabel(label, recordedLabels) {
  let cut = String(label).lastIndexOf(".");
  while (cut > 0) {
    if (recordedLabels.has(String(label).slice(0, cut))) {
      return true;
    }
    cut = String(label).lastIndexOf(".", cut - 1);
  }
  return false;
}

function logBreakdown() {
  const rows = [...logTotals.entries()]
    .map(([label, entry]) => ({ label, totalMs: entry.totalMs, calls: entry.calls }))
    .sort((left, right) => right.totalMs - left.totalMs);
  if (rows.length === 0 && outsideTickTotals.size === 0 && logSceneTotalMs <= 0 && logTickTotalMs <= 0) {
    return;
  }
  // Sections nest: npc.think.combat.modules.weapons is inside
  // npc.think.combat.modules is inside npc.behavior is inside npc, and each
  // records the SAME milliseconds again. Summing every row therefore
  // double-counts, which used to drive the "other" bucket to a flat 0.000 and
  // hide the largest unnamed cost in the tick behind a Math.max floor.
  //
  // A row is nested when another recorded label is a strict prefix of it at a
  // dot boundary. That is self-maintaining — it needs no list to keep current,
  // and it correctly leaves mv.entityLoop top-level because no bare "mv"
  // section exists. Only unnested rows count toward the instrumented total.
  const recordedLabels = new Set(rows.map((row) => row.label));
  for (const row of rows) {
    row.nested = isNestedLabel(row.label, recordedLabels);
  }
  const instrumentedTotal = rows.reduce(
    (sum, row) => (row.nested ? sum : sum + row.totalMs),
    0,
  );
  // "other" = whatever the tick spent outside any section() — chiefly the inline
  // movement/combat/destiny/visibility work in the scene tick. The denominator is
  // the whole tick when we have it, because sections like livingUniverse and
  // structures are not scene work and were being reported as a share of a total
  // that excluded them.
  const haveTickTotal = logTickTotalMs > 0;
  const haveSceneTotal = logSceneTotalMs > 0;
  const grandTotal = haveTickTotal
    ? logTickTotalMs
    : (haveSceneTotal ? logSceneTotalMs : instrumentedTotal);
  if (haveTickTotal || haveSceneTotal) {
    rows.push({
      label: "other(uninstrumented)",
      totalMs: grandTotal - instrumentedTotal,
      calls: 0,
      nested: false,
    });
    // Scene work is a sum of the sections plus the uninstrumented inline work, so
    // it double-counts against them. Marked nested for the same reason the ↳ rows
    // are: it is context, not an addend.
    if (haveTickTotal && haveSceneTotal) {
      rows.push({
        label: "(memo) scene work total",
        totalMs: logSceneTotalMs,
        calls: 0,
        nested: true,
      });
    }
    rows.sort((left, right) => right.totalMs - left.totalMs);
  }
  for (const [label, entry] of outsideTickTotals) {
    rows.push({ label: `${label} (after tick)`, ...entry, outsideTick: true });
  }
  const lines = rows.map((row) => {
    const msPerTick = (row.totalMs / logTickCount).toFixed(3);
    const pct = row.outsideTick ? "--" :
      `${grandTotal > 0 ? ((row.totalMs / grandTotal) * 100).toFixed(1) : "0.0"}%`;
    // Nested rows are already counted inside their parent. Marking them keeps
    // the column readable as "these do not add up with the others".
    const marker = row.nested ? "↳" : " ";
    const perCall = row.calls > 0
      ? ` ${((row.totalMs / row.calls)).toFixed(3)} ms/call`
      : "";
    const callNote = row.calls > 0 ? `${row.calls} calls / ${logTickCount} ticks` : `${logTickCount} ticks`;
    return `  ${marker} ${row.label.padEnd(42)} ${String(msPerTick).padStart(8)} ms/tick ${pct.padStart(6)}  (${callNote}${perCall})`;
  });
  const totalLabel = haveTickTotal
    ? "total tick work"
    : (haveSceneTotal ? "total scene work" : "instrumented subsystems");
  log.info(
    `[TickProfile] last ${logTickCount} ticks — ${(grandTotal / logTickCount).toFixed(3)} ms/tick ${totalLabel} (sum across loaded scenes):\n${lines.join("\n")}`,
  );
}


module.exports = {
  OUTSIDE_SCENES_LABEL,
  SCENE_OTHER_LABEL,
  add,
  beginScene,
  endScene,
  isEnabled,
  now,
  recordSceneTotal,
  recordTickTotal,
  section,
  sectionOutsideTick,
  takeTickBreakdown,
  tickBoundary,
  // Exported for tests: the rule that decides which rows sum to the tick total.
  isNestedLabel,
};
module.exports._testing = {
  setClock(fn) {
    clock = typeof fn === "function" ? fn : () => Number(process.hrtime.bigint()) / 1e6;
    resetTick();
  },
};
