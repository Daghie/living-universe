"use strict";

// The warp driver: passes back to back on a clock that moves one step per pass,
// never while an economy pulse runs, and never with a session in a scene.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createLivingSimClock } = require("../src/space/npc/ambientTraffic/livingSimClock");
const { createSimWarp } = require("../src/space/npc/ambientTraffic/livingSimWarp");

function e2eClock(realNow) {
  const rows = { livingSimClock: { e2eWorld: true, offsetMs: 0 } };
  return createLivingSimClock({
    realNow,
    store: {
      read: (table, pth) => ({ success: true, data: rows[pth.slice(1)] }),
      write: (table, pth, value) => { rows[pth.slice(1)] = value; return { success: true }; },
    },
  });
}

function scenes(sessionCounts) {
  return new Map(sessionCounts.map((count, index) => [
    30000000 + index,
    { systemID: 30000000 + index, sessions: new Map(Array.from({ length: count }, (_, i) => [i, {}])) },
  ]));
}

function harness({ pulses = [], sessionAtPass = null } = {}) {
  const real = { ms: 1_000_000 };
  const clock = e2eClock(() => real.ms);
  const runtime = { scenes: scenes([0, 0]) };
  const ticks = [];
  const budgets = [];
  let pending = null;
  const economy = {
    getPulsePromise: () => pending,
    setWorkBudgetOverrideMs: (ms) => budgets.push(ms),
  };
  const host = {
    tickAll(_runtime, realNowMs) {
      ticks.push(realNowMs + clock.getOffsetMs());
      real.ms += 2; // each pass costs 2 ms of real time
      if (pulses.includes(ticks.length)) {
        let resolve;
        pending = new Promise((done) => { resolve = done; });
        setImmediate(() => {
          real.ms += 500;
          pending = null;
          resolve();
        });
      }
      if (sessionAtPass === ticks.length) runtime.scenes = scenes([0, 1]);
    },
  };
  const warp = createSimWarp({
    clock,
    getHost: () => host,
    getRuntime: () => runtime,
    economy,
    realNow: () => real.ms,
    perfNow: () => real.ms,
  });
  return { warp, clock, ticks, budgets, real, runtime, economy };
}

test("a warp refuses a world with no e2e marker", () => {
  const clock = createLivingSimClock({ realNow: () => 0, store: false });
  const warp = createSimWarp({ clock, getHost: () => null, getRuntime: () => ({ scenes: new Map() }), economy: null });
  const result = warp.start({ forMs: 60_000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /no e2e marker/);
});

test("a warp refuses to start while a session is in a scene", () => {
  const { warp, runtime } = harness();
  runtime.scenes = scenes([1]);
  const result = warp.start({ forMs: 60_000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /session is in a scene/);
});

test("each pass sees the clock one step later, until the target", async () => {
  const { warp, clock, ticks, budgets } = harness();
  const startedAt = clock.now();
  const started = warp.start({ forMs: 10_000, stepMs: 1_000 });
  assert.equal(started.ok, true);
  const final = await started.done;
  assert.equal(final.stopReason, "reached");
  assert.ok(clock.now() >= startedAt + 10_000);
  // Real time moves too (2 ms a pass), so the last step is a little short.
  assert.ok(ticks.length >= 10 && ticks.length <= 11, `${ticks.length} passes`);
  for (let index = 1; index < ticks.length - 1; index += 1) {
    const gap = ticks[index] - ticks[index - 1];
    assert.ok(gap >= 1_000 && gap <= 1_002, `pass ${index} moved ${gap} ms`);
  }
  assert.deepEqual(budgets, [250, null], "the economy slice is raised for the warp and restored after");
  assert.equal(warp.isRunning(), false);
});

test("the clock does not move while an economy pulse is running", async () => {
  const { warp, clock, ticks, economy } = harness({ pulses: [3] });
  const advancedDuringPulse = [];
  const originalAdvance = clock.advance;
  clock.advance = (ms) => {
    if (economy.getPulsePromise()) advancedDuringPulse.push(ticks.length);
    return originalAdvance(ms);
  };
  const final = await warp.start({ forMs: 6_000, stepMs: 1_000 }).done;
  assert.equal(final.pulseWaits, 1);
  assert.ok(final.pulseWaitMs >= 500, `waited ${final.pulseWaitMs} ms`);
  assert.deepEqual(advancedDuringPulse, [], "no step was taken while the pulse ran");
  assert.ok(ticks.length >= 6, `${ticks.length} passes`);
});

test("a session entering a scene stops the warp at the next slice", async () => {
  const { warp } = harness({ sessionAtPass: 4 });
  const final = await warp.start({ forMs: 3_600_000, stepMs: 1_000, sliceMs: 5 }).done;
  assert.match(final.stopReason, /^session-in-scene:30000001$/);
  assert.ok(final.passes >= 4 && final.passes < 100, `${final.passes} passes`);
});

test("stop ends a running warp and a second warp cannot start beside it", async () => {
  const { warp } = harness();
  const first = warp.start({ forMs: 3_600_000, stepMs: 1_000, sliceMs: 5 });
  assert.equal(warp.start({ forMs: 1_000 }).ok, false);
  assert.equal(warp.stop(), true);
  const final = await first.done;
  assert.equal(final.stopReason, "stopped");
  assert.equal(warp.status().lastWarp.stopReason, "stopped");
});

test("while a warp runs the clock's advance hook is refused, and it works again afterwards", async () => {
  const { warp, clock } = harness();
  const started = warp.start({ forMs: 3_600_000, stepMs: 1_000, sliceMs: 5 });
  assert.equal(started.ok, true);
  assert.equal(warp.status().running, true);
  assert.equal(clock.isWarpRunning(), true);
  assert.deepEqual(clock.advanceWorld(5_000), { success: false, errorMsg: "WARP_RUNNING" });
  warp.stop();
  await started.done;
  assert.equal(warp.status().running, false);
  assert.equal(clock.isWarpRunning(), false);
  assert.equal(clock.advanceWorld(5_000).success, true);
});

test("a warp that ends on an error still releases the clock", async () => {
  const { clock, runtime, economy } = harness();
  const warp = createSimWarp({
    clock,
    getHost: () => ({ tickAll() { throw new Error("pass blew up"); } }),
    getRuntime: () => runtime,
    economy,
    realNow: () => 1_000_000,
    perfNow: () => 1_000_000,
    log: { info() {}, warn() {} },
  });
  const final = await warp.start({ forMs: 5_000, stepMs: 1_000 }).done;
  assert.equal(final.stopReason, "error");
  assert.equal(clock.isWarpRunning(), false);
});

test("a warp never starts on a world that was not marked, and writes nothing", () => {
  const writes = [];
  const clock = createLivingSimClock({
    realNow: () => 0,
    store: {
      read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }),
      write: (...args) => { writes.push(args); return { success: true }; },
    },
  });
  const warp = createSimWarp({ clock, getHost: () => null, getRuntime: () => ({ scenes: new Map() }), economy: null });
  assert.equal(warp.start({ forMs: 60_000 }).ok, false);
  assert.equal(clock.isWarpRunning(), false);
  assert.equal(writes.length, 0);
});
