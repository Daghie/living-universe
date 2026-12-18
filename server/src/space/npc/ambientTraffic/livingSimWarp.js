"use strict";

// THE WARP DRIVER: OFF-GRID LIVING UNIVERSE PASSES BACK TO BACK.
//
// While no session is in any scene, a warp runs Living Universe passes one after
// another instead of one a second. Each pass moves the simulation clock
// (./livingSimClock.js) forward by a fixed step first, so every module sees the
// time it would have seen at real time, one step later. The ratios between
// timers are therefore the real ones; only the wall time between passes shrinks.
//
// Three rules keep a warped hour the same hour a real one would be:
//
//   1. The clock never moves while an economy pulse runs. A pulse reads its
//      time once when it starts and then awaits the market daemon for seconds.
//      At real time the world moves about 3 s during one; letting it move 150 s
//      at 50x would give the economy a tenth of its pulses.
//   2. The per-pass limits stay as they are (64 due flights, the scheduler
//      budget), so a warped pass faces the limits a real one does. What falls
//      behind is reported as backlog rather than hidden by raising a limit.
//   3. A session entering a scene stops the warp. Grids run at real time; the
//      clock then runs at real time from its new offset.
//
// The driver yields to the event loop after each slice, so the market daemon's
// replies, the gameStore flush and HTTP still get the thread.
//
// Ported from upstream 45793f32 (feat/evejs-e2e-phase5). Differences here:
//   - a running warp tells the clock (setWarpRunning), so the clock's own
//     advance(ms) hook answers WARP_RUNNING instead of moving time under it;
//   - status() also carries a flat `running` for the Gridcheck lu plugin;
//   - it only ever runs on an e2e-marked world; a played world is refused.
//
// REAL-TIME READS here are all durations of the warp itself (slice length, pulse
// wait, speed, autosave and progress cadence), never world time.

const { performance } = require("perf_hooks");

function finiteOr(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

const LIMITS = Object.freeze({
  minStepMs: 100,
  maxStepMs: 10_000,
  defaultStepMs: 1_000,
  defaultSliceMs: 50,
  maxForMs: 7 * 24 * 60 * 60 * 1000,
  // The economy's own slice while warping. The pulse does the same work at any
  // slice size; a bigger one only yields less often.
  warpEconomyBudgetMs: 250,
  persistEveryRealMs: 5_000,
  progressEveryRealMs: 2_000,
});

function sceneHasSession(scene) {
  return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
}

function createSimWarp(deps) {
  const {
    clock,
    getHost,
    getRuntime,
    economy,
    getBacklog = () => null,
    log = { info() {}, warn() {} },
    yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve)),
    realNow = () => Date.now(),
    perfNow = () => performance.now(),
  } = deps;

  let active = null;
  let last = null;

  function observedSystemIDs(runtime) {
    const observed = [];
    const scenes = runtime && runtime.scenes;
    if (!scenes || typeof scenes.values !== "function") return observed;
    for (const scene of scenes.values()) {
      if (sceneHasSession(scene)) observed.push(Number(scene.systemID) || 0);
    }
    return observed;
  }

  function snapshot(state) {
    const realMs = Math.max(0, realNow() - state.startedAtRealMs);
    const simMs = Math.max(0, clock.getOffsetMs() - state.startedOffsetMs + realMs);
    return {
      running: state.running,
      stopReason: state.stopReason,
      targetSimMs: state.forMs,
      simulatedMs: simMs,
      warpedMs: clock.getOffsetMs() - state.startedOffsetMs,
      realMs,
      speed: realMs > 0 ? simMs / realMs : 0,
      stepMs: state.stepMs,
      passes: state.passes,
      pulseWaits: state.pulseWaits,
      pulseWaitMs: state.pulseWaitMs,
      maxPulseWaitMs: state.maxPulseWaitMs,
      passWorkMs: state.passWorkMs,
      maxPassMs: state.maxPassMs,
      yields: state.yields,
      offsetMs: clock.getOffsetMs(),
      simNowMs: clock.now(),
      startedAtSimMs: state.startedAtSimMs,
      backlog: getBacklog(),
      error: state.error,
    };
  }

  function persist(state, extra = {}) {
    try {
      clock.persist(extra);
      state.lastPersistAtRealMs = realNow();
    } catch (error) {
      log.warn(`[LivingSimWarp] could not save the clock offset: ${error.message}`);
    }
  }

  async function waitForPulse(state) {
    const pending = economy && typeof economy.getPulsePromise === "function"
      ? economy.getPulsePromise()
      : null;
    if (!pending) return false;
    const startedAt = perfNow();
    try {
      await pending;
    } catch (_error) {
      // The economy records its own failure; the warp only waits it out.
    }
    const waited = Math.max(0, perfNow() - startedAt);
    state.pulseWaits += 1;
    state.pulseWaitMs += waited;
    state.maxPulseWaitMs = Math.max(state.maxPulseWaitMs, waited);
    return true;
  }

  async function drive(state, onProgress) {
    const runtime = getRuntime();
    let lastProgressAt = realNow();
    try {
      while (!state.stopRequested) {
        // Real time keeps passing during a warp too, so the target is measured on
        // the Living Universe clock, not by counting steps.
        if (clock.now() >= state.targetSimNowMs) {
          state.stopReason = "reached";
          break;
        }
        const observed = observedSystemIDs(runtime);
        if (observed.length > 0) {
          state.stopReason = `session-in-scene:${observed[0]}`;
          break;
        }
        const sliceStartedAt = perfNow();
        while (perfNow() - sliceStartedAt < state.sliceMs) {
          if (economy && economy.getPulsePromise && economy.getPulsePromise()) break;
          const remaining = state.targetSimNowMs - clock.now();
          if (remaining <= 0) break;
          clock.advance(Math.min(state.stepMs, remaining));
          const passStartedAt = perfNow();
          // One-shot: the warp steps the clock per call, so each call is one whole
          // pass (and finishes a spread pass the live ticks left in flight).
          getHost().tickAll(runtime, realNow(), { oneShot: true });
          const passMs = Math.max(0, perfNow() - passStartedAt);
          state.passes += 1;
          state.passWorkMs += passMs;
          state.maxPassMs = Math.max(state.maxPassMs, passMs);
        }
        if (!(await waitForPulse(state))) {
          state.yields += 1;
          await yieldToEventLoop();
        }
        const nowReal = realNow();
        if (nowReal - state.lastPersistAtRealMs >= LIMITS.persistEveryRealMs) persist(state);
        if (onProgress && nowReal - lastProgressAt >= LIMITS.progressEveryRealMs) {
          lastProgressAt = nowReal;
          try { onProgress(snapshot(state)); } catch (_error) { /* a gone listener */ }
        }
      }
      if (state.stopRequested && !state.stopReason) state.stopReason = "stopped";
    } catch (error) {
      state.error = error && error.message ? error.message : String(error);
      state.stopReason = "error";
      log.warn(`[LivingSimWarp] warp stopped on an error: ${state.error}`);
    } finally {
      state.running = false;
      if (economy && typeof economy.setWorkBudgetOverrideMs === "function") {
        economy.setWorkBudgetOverrideMs(null);
      }
      persist(state);
      last = snapshot(state);
      active = null;
      if (typeof clock.setWarpRunning === "function") clock.setWarpRunning(false);
      log.info(`[LivingSimWarp] ${state.stopReason}: ${(last.simulatedMs / 1000).toFixed(0)} s simulated ` +
        `in ${(last.realMs / 1000).toFixed(1)} s (${last.speed.toFixed(1)}x), ${last.passes} passes, ` +
        `${last.pulseWaits} pulse waits ${(last.pulseWaitMs / 1000).toFixed(1)} s`);
    }
    return last;
  }

  // Resolves with the final snapshot when the warp ends. Refuses a world that
  // is not an e2e world, and a warp while one runs.
  function start(options = {}, onProgress = null) {
    if (active) {
      return { ok: false, error: "A warp is already running." };
    }
    if (!clock.isE2eWorld()) {
      return {
        ok: false,
        error: "This world has no e2e marker, so it may not be warped. Restore a saved world with " +
          "`e2e up --world <name>`.",
      };
    }
    const forMs = finiteOr(options.forMs, 0);
    if (!(forMs > 0 && forMs <= LIMITS.maxForMs)) {
      return { ok: false, error: `forMs must be 1-${LIMITS.maxForMs}.` };
    }
    const stepMs = finiteOr(options.stepMs, LIMITS.defaultStepMs);
    if (!(stepMs >= LIMITS.minStepMs && stepMs <= LIMITS.maxStepMs)) {
      return { ok: false, error: `stepMs must be ${LIMITS.minStepMs}-${LIMITS.maxStepMs}.` };
    }
    const sliceMs = Math.max(5, Math.min(500, finiteOr(options.sliceMs, LIMITS.defaultSliceMs)));
    const observed = observedSystemIDs(getRuntime());
    if (observed.length > 0) {
      return {
        ok: false,
        error: `A session is in a scene (system ${observed[0]}). Dock or log out first: grids run at real time.`,
      };
    }
    const startedAtSimMs = clock.now();
    const state = {
      running: true,
      stopRequested: false,
      stopReason: null,
      error: null,
      forMs,
      stepMs,
      sliceMs,
      startedAtRealMs: realNow(),
      startedOffsetMs: clock.getOffsetMs(),
      startedAtSimMs,
      targetSimNowMs: startedAtSimMs + forMs,
      passes: 0,
      pulseWaits: 0,
      pulseWaitMs: 0,
      maxPulseWaitMs: 0,
      passWorkMs: 0,
      maxPassMs: 0,
      yields: 0,
      lastPersistAtRealMs: realNow(),
    };
    if (economy && typeof economy.setWorkBudgetOverrideMs === "function") {
      economy.setWorkBudgetOverrideMs(finiteOr(options.economyBudgetMs, LIMITS.warpEconomyBudgetMs));
    }
    active = state;
    if (typeof clock.setWarpRunning === "function") clock.setWarpRunning(true);
    persist(state, { lastWarp: { startedAtSimMs, forMs, stepMs, startedAtRealMs: state.startedAtRealMs } });
    log.info(`[LivingSimWarp] warping ${(forMs / 1000).toFixed(0)} s of simulation time in ${stepMs} ms steps`);
    const done = drive(state, onProgress);
    return { ok: true, done, status: () => snapshot(state) };
  }

  function stop() {
    if (!active) return false;
    active.stopRequested = true;
    return true;
  }

  function status() {
    return {
      running: Boolean(active),
      simNowMs: clock.now(),
      realNowMs: realNow(),
      offsetMs: clock.getOffsetMs(),
      marker: clock.getMarker(),
      warp: active ? snapshot(active) : null,
      lastWarp: last,
    };
  }

  return { start, stop, status, isRunning: () => Boolean(active) };
}

module.exports = {
  LIMITS,
  createSimWarp,
};
