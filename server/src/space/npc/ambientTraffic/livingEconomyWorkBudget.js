"use strict";

const { performance } = require("perf_hooks");
// N1: the stage in progress is the stall watchdog's context label (utils/mainThreadWatchdog.js).
const stallWatchdog = require("../../../utils/mainThreadWatchdog");

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createWorkBudget(options = {}) {
  const budgetMs = Math.max(0.5, toFiniteNumber(options.budgetMs, 4));
  const onYield = typeof options.onYield === "function" ? options.onYield : null;
  // A warp (./livingSimWarp.js) waits on the pulse with nothing else to run, so a
  // forced yield there only costs a trip round the event loop.
  const honourForce = options.honourForce !== false;
  const startedAtMs = performance.now();
  let sliceStartedAtMs = startedAtMs;
  let checkpoints = 0;
  let yields = 0;
  let maximumSliceMs = 0;
  let externalWaits = 0;
  let totalExternalWaitMs = 0;
  let maximumExternalWaitMs = 0;
  const externalWaitsByLabel = {};
  const stages = {};
  // L6 (#48): the stage running now and when it started, so every unbroken
  // slice is also charged to the stage it ran in -- only the part of the slice
  // inside that stage. stages[name].maximumSliceMs is then the longest the game
  // thread was held inside that stage in one go, which is what pins a long slice
  // to a stage (the pulse-wide maximumSliceMs above cannot).
  let activeStage = null;

  // b29 T2 item D: a step timed inside a stage (runStage nested, e.g.
  // "factionFreightPlanning.targets") charges the stage around it too, so the
  // stage's own maximumSliceMs still reads the whole hold.
  function chargeStage(nowMs) {
    for (let stage = activeStage; stage; stage = stage.outer) {
      const ownMs = Math.max(0, nowMs - Math.max(sliceStartedAtMs, stage.startedAtMs));
      stage.maximumSliceMs = Math.max(stage.maximumSliceMs, ownMs);
    }
  }

  function closeActiveSlice(nowMs = performance.now()) {
    const sliceMs = Math.max(0, nowMs - sliceStartedAtMs);
    maximumSliceMs = Math.max(maximumSliceMs, sliceMs);
    chargeStage(nowMs);
    return sliceMs;
  }

  // b29 T2 item D step 2: whether the slice is spent, without a checkpoint. One
  // clock read and no promise, for a loop that may stop between any two rows but
  // should only pay for a checkpoint (and its yield) when it does.
  function due() {
    return performance.now() - sliceStartedAtMs >= budgetMs;
  }

  async function checkpoint(force = false) {
    checkpoints += 1;
    const nowMs = performance.now();
    const sliceMs = Math.max(0, nowMs - sliceStartedAtMs);
    if (!(force && honourForce) && sliceMs < budgetMs) {
      return false;
    }
    closeActiveSlice(nowMs);
    yields += 1;
    if (onYield) {
      onYield({ sliceMs, yields, checkpoints });
    }
    await yieldToEventLoop();
    sliceStartedAtMs = performance.now();
    return true;
  }

  async function waitFor(label, operation) {
    const waitLabel = String(label || "external");
    closeActiveSlice();
    const waitStartedAtMs = performance.now();
    try {
      return await (typeof operation === "function" ? operation() : operation);
    } finally {
      const resumedAtMs = performance.now();
      const waitMs = Math.max(0, resumedAtMs - waitStartedAtMs);
      externalWaits += 1;
      totalExternalWaitMs += waitMs;
      maximumExternalWaitMs = Math.max(maximumExternalWaitMs, waitMs);
      const existing = externalWaitsByLabel[waitLabel] || {
        waits: 0,
        totalWaitMs: 0,
        maximumWaitMs: 0,
      };
      existing.waits += 1;
      existing.totalWaitMs += waitMs;
      existing.maximumWaitMs = Math.max(existing.maximumWaitMs, waitMs);
      externalWaitsByLabel[waitLabel] = existing;
      // Time spent awaiting another service is wall latency, not an
      // uninterrupted JavaScript slice. Start a fresh CPU slice on resume.
      sliceStartedAtMs = resumedAtMs;
    }
  }

  async function runStage(name, operation) {
    const stageName = String(name || "unnamed");
    const stageStartedAtMs = performance.now();
    const yieldsBefore = yields;
    const waitsBefore = externalWaits;
    const waitMsBefore = totalExternalWaitMs;
    const outerStage = activeStage;
    const run = { startedAtMs: stageStartedAtMs, maximumSliceMs: 0, outer: outerStage };
    activeStage = run;
    const markedContext = stallWatchdog.enterContext(`economyPulse:${stageName}`);
    try {
      return await operation();
    } finally {
      stallWatchdog.leaveContext(markedContext);
      const endedAtMs = performance.now();
      // The slice still open when the stage ends ran inside it too.
      chargeStage(endedAtMs);
      activeStage = outerStage;
      const wallDurationMs = Math.max(0, endedAtMs - stageStartedAtMs);
      const existing = stages[stageName] || {
        calls: 0,
        totalWallDurationMs: 0,
        maximumWallDurationMs: 0,
        cooperativeYields: 0,
        externalWaits: 0,
        externalWaitMs: 0,
        maximumSliceMs: 0,
        lastMaximumSliceMs: 0,
      };
      existing.calls += 1;
      existing.lastMaximumSliceMs = run.maximumSliceMs;
      existing.maximumSliceMs = Math.max(toFiniteNumber(existing.maximumSliceMs, 0), run.maximumSliceMs);
      existing.totalWallDurationMs += wallDurationMs;
      existing.maximumWallDurationMs = Math.max(existing.maximumWallDurationMs, wallDurationMs);
      existing.cooperativeYields += yields - yieldsBefore;
      existing.externalWaits += externalWaits - waitsBefore;
      existing.externalWaitMs += totalExternalWaitMs - waitMsBefore;
      stages[stageName] = existing;
    }
  }

  function finish() {
    const nowMs = performance.now();
    closeActiveSlice(nowMs);
    return {
      budgetMs,
      checkpoints,
      yields,
      maximumSliceMs,
      externalWaits,
      totalExternalWaitMs,
      maximumExternalWaitMs,
      externalWaitsByLabel,
      stages,
      wallDurationMs: Math.max(0, nowMs - startedAtMs),
    };
  }

  return {
    budgetMs,
    due,
    checkpoint,
    waitFor,
    runStage,
    finish,
  };
}

module.exports = {
  createWorkBudget,
  yieldToEventLoop,
};
