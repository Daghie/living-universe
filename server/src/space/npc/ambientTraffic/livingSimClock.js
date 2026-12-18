"use strict";

// THE LIVING UNIVERSE'S CLOCK: REAL TIME PLUS AN OFFSET.
// (Ported from upstream 45793f32, feat/evejs-e2e-phase5, with the rules below
// that this tree adds.)
//
// A warp only ever moves the offset forward. The one other thing that sets it is
// a world restored from a saved copy, which resumes at the time it was saved
// (see load()), so the offset can be negative.
//
// Off-grid Living Universe code reads world time here instead of Date.now(), so
// a warp can run the off-grid world faster than real time and every timer
// keeps its ratio to every other timer. With no warp the offset is 0 and now()
// is Date.now(), which is every shipped world.
//
// Only WORLD time comes from here. Three kinds of read stay where they were:
//   - a DURATION or work budget (a pass, a slice, a profiler read) stays on
//     Date.now() or performance.now(): a warp must not make a 4 ms slice look
//     like four minutes;
//   - ON-GRID scene behaviour (gate cloak, align/warp timing, module cycles, the
//     weapons timer) stays on the scene's stock time, because it must match what
//     the player sees;
//   - log rate limits and dedupe windows are real time.
//
// THE OFFSET IS WORLD STATE. Stored deadlines are in this clock's time, so a
// world that was warped must boot with the same offset or every deadline in it
// would sit in the future. The offset lives in one npcRuntimeState row, read
// once on first use and written ONLY when the offset changes (an advance, the
// end of a warp, a periodic save during one). The row also carries the e2e
// marker, which a test harness seeds in a saved world: a world without it can
// never be moved. Its offset is 0, nothing is ever written for it, and every
// way to advance it is refused. A played world is never moved.
//
// COST. now() is O(1): after the first load it is realNow() + a number held in
// memory, with no store read, no allocation and no Date object.

const path = require("path");

const ROW_TABLE = "npcRuntimeState";
const ROW_KEY = "livingSimClock";

// The refusal the first stub answered with, before the clock was ported. Kept
// exported: the Gridcheck lu plugin reads the name to recognise an old host.
const SIM_CLOCK_NOT_PORTED = "SIM_CLOCK_NOT_PORTED";

const RETRY_LOAD_EVERY_MS = 1000;

function finiteOr(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

let gameStorePath = null;
function gameStoreLoaded() {
  try {
    gameStorePath ||= require.resolve(path.join(__dirname, "../../../gameStore"));
  } catch (_error) {
    return false;
  }
  return Boolean(require.cache[gameStorePath]);
}

function defaultStore() {
  const { createTableRepository } = require(path.join(__dirname, "../../../gameStore/tableRepository"));
  return createTableRepository("in-space");
}

function createLivingSimClock(options = {}) {
  const realNow = typeof options.realNow === "function" ? options.realNow : () => Date.now();
  // Lazy, because the gameStore is not open when this module is first required.
  let store = options.store || null;
  const getStore = () => (store ||= defaultStore());
  let offsetMs = 0;
  let marker = null;
  let loaded = options.store === false;
  // A warp driver is stepping the clock itself; set only in memory by
  // livingSimWarp, never saved.
  let warpRunning = false;
  // A store that could not answer yet is asked again, but at most once a second,
  // so a store that stays unready costs a number compare per call, not a read.
  let nextLoadTryAtMs = 0;

  function load() {
    if (loaded) return;
    // The default clock reads the world only once the server has loaded the
    // gameStore, which boot does before any Living Universe code runs. Until then
    // (a unit test, a tool) it is real time and it asks again next call, so
    // reading the clock never opens a store as a side effect.
    if (!store && !gameStoreLoaded()) return;
    const tryAtMs = realNow();
    if (tryAtMs < nextLoadTryAtMs) return;
    let result;
    try {
      result = getStore().read(ROW_TABLE, `/${ROW_KEY}`);
    } catch (_error) {
      nextLoadTryAtMs = tryAtMs + RETRY_LOAD_EVERY_MS;
      return;
    }
    // A table the store cannot reach yet is asked again; an absent row is an
    // answer: a world that was never marked.
    if (!result || (!result.success && result.errorMsg !== "ENTRY_NOT_FOUND")) {
      nextLoadTryAtMs = tryAtMs + RETRY_LOAD_EVERY_MS;
      return;
    }
    loaded = true;
    if (!result.success || !result.data || typeof result.data !== "object") return;
    marker = { ...result.data };
    // A row without the e2e flag marks nothing: the world stays on real time.
    if (marker.e2eWorld !== true) return;
    offsetMs = finiteOr(marker.offsetMs, 0);
    // A world restored from a saved copy resumes at the time it was saved, not
    // at the time it was restored: otherwise every deadline in it would be as
    // overdue as the copy is old, and two runs from one saved world would start
    // from different worlds. The offset this sets can be negative.
    const resumeAt = finiteOr(marker.resumeAtSimMs, 0);
    if (resumeAt > 0) {
      offsetMs = resumeAt - realNow();
      try {
        persist({ resumeAtSimMs: null, resumedAtSimMs: resumeAt });
      } catch (_error) {
        // Not the owner of the store: the offset still holds for this process.
      }
    }
  }

  function now() {
    if (!loaded) load();
    return realNow() + offsetMs;
  }

  function getOffsetMs() {
    if (!loaded) load();
    return offsetMs;
  }

  // What the world says about itself: null for a world that was never marked.
  function getMarker() {
    if (!loaded) load();
    return marker ? { ...marker, offsetMs } : null;
  }

  function isE2eWorld() {
    if (!loaded) load();
    return Boolean(marker && marker.e2eWorld === true);
  }

  // The in-memory step, forward only; returns the offset. The warp driver steps
  // the clock with this once a pass and saves it every few seconds. An unmarked
  // world does not move: the offset stays 0.
  function advance(ms) {
    if (!isE2eWorld()) return offsetMs;
    const step = finiteOr(ms, 0);
    if (step > 0) offsetMs += step;
    return offsetMs;
  }

  // One checked jump of the world's time, for a harness that cannot wait for a
  // timer (an escalation wave after 2 minutes, a call ending after 30). Saves
  // the new offset: it changed. Answers like a service call.
  function advanceWorld(ms) {
    if (!isE2eWorld()) return { success: false, errorMsg: "NOT_E2E_WORLD" };
    if (warpRunning) return { success: false, errorMsg: "WARP_RUNNING" };
    const step = finiteOr(ms, 0);
    if (!(step > 0)) return { success: false, errorMsg: "BAD_STEP" };
    offsetMs += step;
    try {
      persist();
    } catch (error) {
      offsetMs -= step;
      return { success: false, errorMsg: error && error.message ? error.message : "SAVE_FAILED" };
    }
    return { success: true, simNowMs: realNow() + offsetMs, offsetMs };
  }

  // Writes the row. Callers do this only because the offset changed. An
  // unmarked world has nothing to save: no row is ever created for it.
  function persist(extra = {}) {
    if (!isE2eWorld()) return {};
    const next = {
      ...marker,
      ...extra,
      offsetMs,
    };
    const result = getStore().write(ROW_TABLE, `/${ROW_KEY}`, next);
    if (result && result.success === false) {
      throw new Error(`could not save the simulation clock: ${result.errorMsg || "write failed"}`);
    }
    marker = next;
    return { ...next };
  }

  function setWarpRunning(running) {
    warpRunning = Boolean(running);
  }

  // Tests and a world reset only.
  function reset(nextOffsetMs = 0) {
    loaded = true;
    marker = null;
    offsetMs = finiteOr(nextOffsetMs, 0);
  }

  return {
    now,
    realNow,
    getOffsetMs,
    getMarker,
    isE2eWorld,
    advance,
    advanceWorld,
    persist,
    setWarpRunning,
    isWarpRunning: () => warpRunning,
    reset,
  };
}

let defaultClock = null;
function getDefaultLivingSimClock() {
  return (defaultClock ||= createLivingSimClock());
}

// Tests only: swap the default clock (null drops it, the next call builds a fresh one).
function setDefaultLivingSimClock(clock) {
  defaultClock = clock || null;
}

// The one call a Living Universe module makes: `simNow()` where it used to call
// Date.now() for world time.
function simNow() {
  return getDefaultLivingSimClock().now();
}

// The sim clock hook the Gridcheck lu plugin's /clock/advance calls.
// { success: true, simNowMs, offsetMs } on an e2e world; { success: false,
// errorMsg: "NOT_E2E_WORLD" | "WARP_RUNNING" | "BAD_STEP" } otherwise.
function advance(ms) {
  return getDefaultLivingSimClock().advanceWorld(ms);
}

module.exports = {
  ROW_TABLE,
  ROW_KEY,
  SIM_CLOCK_NOT_PORTED,
  advance,
  createLivingSimClock,
  getDefaultLivingSimClock,
  setDefaultLivingSimClock,
  simNow,
};
