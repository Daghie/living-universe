"use strict";

// L5 (b29 perf): one Living Universe pass spread over the ticks of a second.
//
// The pass ORDER is load-bearing (livingUniverseRuntime: open -> economy ->
// roaming -> conflict -> population -> close), so the first test here is a
// characterization: a host that slices must do the same work, in the same
// order, with the same nowMs and the same slot values as the one-shot host,
// pass for pass -- including a stage that asks for more, a stage that throws and
// a prepare that throws. The tests after it are what slicing adds: no tick
// carries more than its budget plus one item, one pass at a time, and the
// slice hooks.
//
// Pure host: no runtime, no store, five-second lane.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const {
  createLivingModuleHost,
} = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModuleHost"));

const silentLog = { warn() {}, info() {}, error() {} };

// A fake work clock: every module call costs `cost` ms of it.
function makeClock() {
  const clock = { now: 0 };
  clock.read = () => clock.now;
  clock.spend = (ms) => { clock.now += ms; };
  return clock;
}

// The production shape in miniature: a state producer with prepare/finalize and a
// staged tick (order 40), an economy that produces a pause flag (20), a conflict
// that reads both (30), a slow gated consumer (44) and an independent 1 s module (10).
// `trace` records only the calls that do work -- a consumer without the state slot
// returns at its guard in both hosts, and the one-shot host simply calls it more
// often (every tick) to find that out.
function buildWorld({ budgetMs = 0, cost = 3, failPrepareAtMs = null, failStageAtMs = null } = {}) {
  const clock = makeClock();
  const trace = [];
  const hooks = [];
  const config = {
    stateEnabled: true, econEnabled: true, confEnabled: true, slowEnabled: true, ambientEnabled: true,
  };
  const host = createLivingModuleHost({
    config,
    log: silentLog,
    workClock: clock.read,
    sliceBudgetMs: budgetMs,
  });
  let moreLeft = 0;
  const work = (label) => { trace.push(label); clock.spend(cost); };
  host.register({
    id: "ambient", gateKey: "ambientEnabled", order: 10, tickIntervalMs: 1_000,
    tick({ nowMs }) { work(`ambient@${nowMs}`); },
  });
  host.register({
    id: "econ", gateKey: "econEnabled", order: 20,
    consumes: ["livingState"], produces: ["paused"],
    tick({ nowMs, pass }) {
      if (!pass.has("livingState")) return;
      work(`econ@${nowMs}`);
      pass.set("paused", nowMs % 3_000 === 2_000);
    },
  });
  host.register({
    id: "conf", gateKey: "confEnabled", order: 30,
    consumes: ["livingState", "paused"],
    tick({ nowMs, pass }) {
      if (!pass.has("livingState")) return;
      work(`conf@${nowMs}:paused=${pass.get("paused")}`);
    },
  });
  host.register({
    id: "state", gateKey: "stateEnabled", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"], consumes: ["paused"],
    prepare({ nowMs, pass }) {
      if (failPrepareAtMs === nowMs) throw new Error("prepare boom");
      work(`state:prepare@${nowMs}`);
      moreLeft = 2;
      pass.set("livingState", { openedAtMs: nowMs });
    },
    tick() { throw new Error("a staged module's plain tick is not called by the host"); },
    stages: [
      { id: "first", run({ nowMs, pass }) { work(`state:first@${nowMs}:${pass.get("livingState").openedAtMs}`); } },
      {
        id: "resumable",
        run({ nowMs }) {
          work(`state:resumable@${nowMs}:left=${moreLeft}`);
          if (moreLeft > 0) { moreLeft -= 1; return true; }
          return false;
        },
      },
      {
        id: "third",
        run({ nowMs, pass }) {
          if (failStageAtMs === nowMs) throw new Error("stage boom");
          work(`state:third@${nowMs}:paused=${pass.get("paused")}`);
        },
      },
    ],
    finalize({ nowMs }) { work(`state:finalize@${nowMs}`); },
    sliceStart({ nowMs }) { hooks.push(`start@${nowMs}`); },
    sliceEnd({ nowMs }) { hooks.push(`end@${nowMs}`); },
  });
  host.register({
    id: "slow", gateKey: "slowEnabled", order: 44, tickIntervalMs: 3_000,
    consumes: ["livingState"],
    tick({ nowMs, pass }) {
      if (!pass.has("livingState")) return;
      work(`slow@${nowMs}`);
    },
  });
  host.validateSlotGraph();
  return { host, clock, trace, hooks };
}

// Drives a host at the space tick's 100 ms cadence and records, per tick, the
// work-clock cost the tick carried.
function drive(world, untilMs, stepMs = 100) {
  const perTick = [];
  for (let now = 0; now <= untilMs; now += stepMs) {
    const before = world.clock.now;
    world.host.tickAll(null, now);
    perTick.push(world.clock.now - before);
  }
  return perTick;
}

test("characterization: a sliced pass does the one-shot pass's work, in its order, with its nowMs and slots", () => {
  const scenarios = [
    {},
    { failStageAtMs: 2_000 },
    { failPrepareAtMs: 3_000 },
  ];
  for (const scenario of scenarios) {
    const oneShot = buildWorld({ ...scenario, budgetMs: 0 });
    const sliced = buildWorld({ ...scenario, budgetMs: 5 });
    drive(oneShot, 6_900);
    drive(sliced, 6_900);
    assert.ok(oneShot.trace.length > 40, `the scenario does real work (${oneShot.trace.length} calls)`);
    assert.deepStrictEqual(sliced.trace, oneShot.trace, `same work, same order: ${JSON.stringify(scenario)}`);
    assert.strictEqual(sliced.host.isPassInFlight(), false);
  }
});

test("characterization: the throwing stage and prepare cost what a throwing tick and prepare always cost", () => {
  for (const budgetMs of [0, 5]) {
    // (A module's first pass is at t = 1000: at 0 its interval has not passed yet.)
    const stageFails = buildWorld({ budgetMs, failStageAtMs: 2_000 });
    drive(stageFails, 2_900);
    // The stage after `resumable` threw: no `third` line at 2000, the finalize still ran.
    assert.ok(!stageFails.trace.some((line) => line.startsWith("state:third@2000")));
    assert.ok(stageFails.trace.includes("state:finalize@2000"));
    const status = stageFails.host.getStatus(2_900).modules.find((module) => module.id === "state");
    assert.strictEqual(status.metrics.errors, 1);
    assert.strictEqual(status.metrics.passes, 1, "the failed pass is not counted as ticked");

    const prepareFails = buildWorld({ budgetMs, failPrepareAtMs: 2_000 });
    drive(prepareFails, 2_900);
    assert.ok(!prepareFails.trace.some((line) => line.startsWith("state:") && line.includes("@2000")),
      "a failed prepare withdraws its tick stages and its finalize");
  }
});

test("a sliced pass spreads over ticks: no tick carries more than its budget plus one item", () => {
  const cost = 3;
  const oneShot = buildWorld({ budgetMs: 0, cost });
  const sliced = buildWorld({ budgetMs: 5, cost });
  const oneShotTicks = drive(oneShot, 3_900);
  const slicedTicks = drive(sliced, 3_900);
  // The one-shot pass is the whole list in one tick.
  assert.ok(Math.max(...oneShotTicks) >= 8 * cost, `one-shot max ${Math.max(...oneShotTicks)}`);
  // Sliced: a slice stops once it reaches 5 ms, so at most 5 + one item.
  assert.ok(Math.max(...slicedTicks) <= 5 + cost, `sliced max ${Math.max(...slicedTicks)}`);
  assert.strictEqual(slicedTicks.reduce((a, b) => a + b, 0), oneShotTicks.reduce((a, b) => a + b, 0),
    "the same total work, only spread");
  const status = sliced.host.getStatus(3_900).slicing;
  assert.ok(status.slicedPasses >= 3 && status.maxPassSlices >= 3, JSON.stringify(status));
  assert.ok(status.maxSliceMs <= 5 + cost);
});

test("intermediate ticks report the pass's admitted modules as running", () => {
  const sliced = buildWorld({ budgetMs: 5 });
  const first = sliced.host.tickAll(null, 1_000);
  assert.strictEqual(first.state, "running");
  assert.strictEqual(sliced.host.isPassInFlight(), true);
  let outcomes = first;
  for (let now = 1_100; sliced.host.isPassInFlight(); now += 100) outcomes = sliced.host.tickAll(null, now);
  assert.strictEqual(outcomes.state, "ticked");
  assert.strictEqual(outcomes.econ, "ticked");
});

test("no pass is admitted while one is in flight, even when a module is due again", () => {
  // A 1 ms budget against 3 ms items: one item per tick, so the pass of t=0 is
  // still running when the 1 s modules fall due.
  const sliced = buildWorld({ budgetMs: 1 });
  drive(sliced, 3_900);
  const prepares = sliced.trace.map((line, index) => [line, index])
    .filter(([line]) => line.startsWith("state:prepare@"));
  const finalizes = sliced.trace.map((line, index) => [line, index])
    .filter(([line]) => line.startsWith("state:finalize@"));
  assert.ok(prepares.length >= 2);
  for (let i = 1; i < prepares.length; i += 1) {
    assert.ok(finalizes[i - 1][1] < prepares[i][1], "pass k closes before pass k+1 opens");
  }
  // Every item of a pass carries the pass's own time, not the tick's.
  assert.ok(sliced.trace.includes("state:third@1000:paused=false"));
});

test("slice hooks bracket every boundary inside a pass; a one-shot pass never calls them", () => {
  const oneShot = buildWorld({ budgetMs: 0 });
  drive(oneShot, 1_900);
  assert.deepStrictEqual(oneShot.hooks, []);

  const sliced = buildWorld({ budgetMs: 5 });
  drive(sliced, 1_900);
  assert.ok(sliced.hooks.length >= 2);
  // Alternating end/start, starting with an end (the first slice opened the pass)
  // and ending with a start (the last slice closed it).
  sliced.hooks.forEach((hook, index) => {
    assert.ok(hook.startsWith(index % 2 === 0 ? "end@" : "start@"), sliced.hooks.join(","));
  });
  assert.ok(sliced.hooks.at(-1).startsWith("start@"));
});

test("oneShot finishes a pass in flight and then runs the next one in the same call", () => {
  const sliced = buildWorld({ budgetMs: 1 });
  sliced.host.tickAll(null, 1_000);
  assert.strictEqual(sliced.host.isPassInFlight(), true);
  const outcomes = sliced.host.tickAll(null, 2_000, { oneShot: true });
  assert.strictEqual(sliced.host.isPassInFlight(), false);
  assert.strictEqual(outcomes.state, "ticked");
  assert.ok(sliced.trace.includes("state:finalize@1000"));
  assert.ok(sliced.trace.includes("state:finalize@2000"));
});

test("stage declarations are checked at registration", () => {
  const subject = createLivingModuleHost({ config: {}, log: silentLog });
  assert.throws(() => subject.register({ id: "a", gateKey: "a", tick() {}, stages: [] }),
    /stages must be a non-empty array/);
  assert.throws(() => subject.register({ id: "b", gateKey: "b", tick() {}, stages: [{ id: "x" }] }),
    /stages need a non-empty string id and a run function/);
  assert.throws(() => subject.register({
    id: "c", gateKey: "c", tick() {}, stages: [{ id: "x", run() {} }, { id: "x", run() {} }],
  }), /names stage "x" twice/);
  assert.throws(() => subject.register({ id: "d", gateKey: "d", tick() {}, sliceEnd: 5 }),
    /sliceEnd must be a function/);
});

test("a stage reads what is left of its slice", () => {
  const clock = makeClock();
  const seen = [];
  const subject = createLivingModuleHost({
    config: { aEnabled: true }, log: silentLog, workClock: clock.read, sliceBudgetMs: 10,
  });
  subject.register({
    id: "a", gateKey: "aEnabled", tickIntervalMs: 1_000, tick() {},
    stages: [
      { id: "one", run(context) { clock.spend(4); seen.push(context.sliceRemainingMs()); } },
      { id: "two", run(context) { seen.push(context.sliced, context.sliceRemainingMs()); } },
    ],
  });
  subject.tickAll(null, 1_000);
  assert.deepStrictEqual(seen, [6, true, 6]);
});

// Reviewer 2 pre-read point 1: a pass may not overlap the next, so a pass whose
// work no longer fits at the configured slice would push every later pass back.
// With last pass's work as the estimate, slices are stretched (at most 3x) so the
// pass ends inside its 1 s.
test("deadline-aware slices: a pass too big for the budget is stretched to fit its second", () => {
  const clock = makeClock();
  const subject = createLivingModuleHost({
    config: { bigEnabled: true }, log: silentLog, workClock: clock.read, sliceBudgetMs: 10,
  });
  // 50 stages of 4 ms: 200 ms of work a pass, 10 ms slices would need 17 ticks.
  subject.register({
    id: "big", gateKey: "bigEnabled", tickIntervalMs: 1_000, tick() {},
    stages: Array.from({ length: 50 }, (_unused, index) => ({ id: `s${index}`, run() { clock.spend(4); } })),
  });
  const ticksPerPass = [];
  let ticks = 0;
  for (let now = 0; now < 5_000; now += 100) {
    // The work clock is wall time here: a tick starts at its own time, so the
    // ticks left before the deadline go down as the second passes.
    clock.now = Math.max(clock.now, now);
    const before = clock.now;
    subject.tickAll(null, now);
    if (clock.now > before) ticks += 1;
    if (!subject.isPassInFlight() && ticks > 0) { ticksPerPass.push(ticks); ticks = 0; }
  }
  // The first pass has no estimate: base slices until its deadline is near, then
  // the ceiling -- it overruns its second, the later ones do not.
  assert.ok(ticksPerPass[0] > 10, `the first pass has no estimate (${ticksPerPass[0]} ticks)`);
  assert.ok(ticksPerPass.slice(1).every((count) => count <= 10),
    `later passes fit their second: ${ticksPerPass.join(",")}`);
  const status = subject.getStatus(5_000).slicing;
  assert.ok(status.stretchedSlices > 0);
  assert.ok(status.maxSliceMs <= 30 + 4, `never above 3x the budget plus one item (${status.maxSliceMs})`);
  assert.ok(status.recentPassSpanP95Ms > 0 && status.passesLastMinute > 0);
});

test("finishPassInFlight runs the rest of a pass, its finalize included, and starts nothing new", () => {
  const sliced = buildWorld({ budgetMs: 1 });
  sliced.host.tickAll(null, 1_000);
  assert.equal(sliced.host.isPassInFlight(), true);
  const outcomes = sliced.host.finishPassInFlight(null);
  assert.equal(outcomes.state, "ticked");
  assert.ok(sliced.trace.includes("state:finalize@1000"));
  assert.equal(sliced.host.isPassInFlight(), false);
  assert.equal(sliced.trace.filter((line) => line.startsWith("state:prepare@")).length, 1, "no new pass");
  assert.equal(sliced.host.finishPassInFlight(null), null, "nothing in flight: nothing to do");
});

// Reviewer 2 L5 F2: a stage that asks for more is called again while its slice
// has budget left -- a stretched deadline slice would otherwise give the flight
// stage one capped call a tick, and a big backlog would span seconds.
test("a stage asking for more is called again while the slice has budget left", () => {
  const clock = makeClock();
  let calls = 0;
  const perTick = [];
  const subject = createLivingModuleHost({
    config: { aEnabled: true }, log: silentLog, workClock: clock.read, sliceBudgetMs: 30,
  });
  subject.register({
    id: "a", gateKey: "aEnabled", tickIntervalMs: 1_000, tick() {},
    stages: [{ id: "flights", run() { calls += 1; clock.spend(4); return calls < 20; } }],
  });
  for (let now = 1_000; subject.isPassInFlight() || now === 1_000; now += 100) {
    const before = calls;
    subject.tickAll(null, now);
    perTick.push(calls - before);
  }
  assert.equal(calls, 20);
  assert.ok(perTick[0] >= 7, `the first slice made ${perTick[0]} calls of 4 ms in its 30 ms`);
  assert.ok(perTick.length <= 3, `20 calls in ${perTick.length} ticks`);
});

// Reviewer 2 L5 S1: a spread pass finished one-shot (stop, sim warp, key set to 0)
// tells its finalize it was spread, so the duration is its work, not the wall.
test("finalize sees `spread` for a spread pass finished one-shot, and not for a one-shot pass", () => {
  for (const [budgetMs, finishOneShot, expected] of [[1, true, true], [0, false, false], [1, false, true]]) {
    const clock = makeClock();
    const seen = [];
    const subject = createLivingModuleHost({
      config: { aEnabled: true }, log: silentLog, workClock: clock.read, sliceBudgetMs: budgetMs,
    });
    subject.register({
      id: "a", gateKey: "aEnabled", tickIntervalMs: 1_000, tick() {},
      prepare() { clock.spend(2); },
      stages: [{ id: "one", run() { clock.spend(2); } }, { id: "two", run() { clock.spend(2); } }],
      finalize({ spread }) { seen.push(spread); },
    });
    subject.tickAll(null, 1_000);
    if (finishOneShot) subject.finishPassInFlight(null);
    for (let now = 1_100; subject.isPassInFlight(); now += 100) subject.tickAll(null, now);
    assert.deepEqual(seen, [expected], `budget ${budgetMs}, finished one-shot ${finishOneShot}`);
  }
});

// Reviewer 2 L5 S4: the production host reads livingUniverseTickSliceMs through
// the declared clamp, per pass.
test("the default host reads livingUniverseTickSliceMs through its clamp", (t) => {
  const { getDefaultLivingModuleHost } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModuleHost"));
  const config = require(path.join(__dirname, "../src/config"));
  const saved = config.livingUniverseTickSliceMs;
  t.after(() => { config.livingUniverseTickSliceMs = saved; });
  const host = getDefaultLivingModuleHost();
  config.livingUniverseTickSliceMs = undefined;
  assert.equal(host.getSliceBudgetMs(), 10, "unset: the schema default");
  config.livingUniverseTickSliceMs = 7;
  assert.equal(host.getSliceBudgetMs(), 7);
  config.livingUniverseTickSliceMs = 0;
  assert.equal(host.getSliceBudgetMs(), 0, "0: one-shot");
  config.livingUniverseTickSliceMs = 999;
  assert.equal(host.getSliceBudgetMs(), 50, "the schema ceiling");
});
