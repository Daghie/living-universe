"use strict";

// A 100 ms space tick that takes four seconds is the most visible performance
// fault a player can hit, and until the stall watch it left no trace: the only
// record was `runtimeTick.workMs.maximum` in a telemetry snapshot, which says a
// freeze happened and nothing about what froze.
//
// The four things a stall report has to get right, and what each one costs if
// it does not:
//
//   1. Sections must not double-count. The per-NPC lanes run thousands of times
//      a tick inside the scene frame; adding them beside it would make the
//      attributed total exceed the tick and the leftover bucket read zero --
//      the exact failure the profiler's own nesting rule was written to fix.
//   2. Blocking must be attributed to the tick it happened in, by overlap. A
//      drain that began before the tick contributes only the part inside it.
//   3. A drain nested inside a flush is one block, not two, or the ledger
//      claims more blocked milliseconds than the clock has.
//   4. Under the threshold, nothing is reported at all -- a normal tick must
//      cost a comparison.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const tickStallWatch = require(path.join(repoRoot, "server/src/space/tickStallWatch"));
const tickProfiler = require(path.join(repoRoot, "server/src/space/tickProfiler"));
const mainThreadBlockLedger = require(
  path.join(repoRoot, "server/src/utils/mainThreadBlockLedger"),
);

function resetAll() {
  tickStallWatch._testing.reset();
  mainThreadBlockLedger._testing.reset();
}

test("the watch is on without a flag, because a stall has no repro to run under one", () => {
  assert.equal(tickStallWatch.isEnabled(), true);
  assert.equal(tickStallWatch.getThresholdMs(), tickStallWatch.DEFAULT_THRESHOLD_MS);
});

test("only top-level frames are timed, so nested sections cannot be counted twice", () => {
  resetAll();
  tickStallWatch.beginTick(0);
  tickProfiler.section("scene:30000142", () => {
    tickProfiler.section("npc", () => {
      tickProfiler.section("npc.think.combat", () => {});
    });
    tickProfiler.section("mv.entityLoop", () => {});
  });
  tickProfiler.section("structures", () => {});

  const labels = tickStallWatch._testing.getSectionTotals().map((row) => row.label).sort();
  assert.deepEqual(labels, ["scene:30000142", "structures"]);
  assert.equal(tickStallWatch._testing.getFrameDepth(), 0, "every frame closed");
});

test("a frame closes even when the section throws", () => {
  resetAll();
  tickStallWatch.beginTick(0);
  assert.throws(() => {
    tickProfiler.section("scene:30000142", () => {
      throw new Error("scene tick blew up");
    });
  }, /scene tick blew up/);
  assert.equal(
    tickStallWatch._testing.getFrameDepth(),
    0,
    "a leaked frame would silently stop every later section being recorded",
  );
});

test("beginTick forgets the previous tick, so a report is about one tick", () => {
  resetAll();
  tickStallWatch.beginTick(0);
  tickProfiler.section("structures", () => {});
  assert.equal(tickStallWatch._testing.getSectionTotals().length, 1);
  tickStallWatch.beginTick(100);
  assert.equal(tickStallWatch._testing.getSectionTotals().length, 0);
});

test("blocked time is attributed to a tick by overlap, not by where the call started", () => {
  resetAll();
  mainThreadBlockLedger.beginWindow(1000);
  // A 400 ms flush that began 100 ms before this tick did: 300 ms of it is ours.
  mainThreadBlockLedger._testing.record("gameStore.flushTableSync", "characters", 900, 400);
  // A 50 ms drain wholly inside the tick.
  mainThreadBlockLedger._testing.record("persistence.drain", null, 1200, 50);

  const summary = mainThreadBlockLedger.summarizeWindow();
  assert.equal(summary.calls, 2);
  assert.equal(Math.round(summary.totalMs), 350);
  assert.equal(summary.byLabel[0].label, "gameStore.flushTableSync:characters");
  assert.equal(Math.round(summary.byLabel[0].totalMs), 300);
});

test("a new window forgets the previous tick's blocking", () => {
  resetAll();
  mainThreadBlockLedger.beginWindow(1000);
  mainThreadBlockLedger._testing.record("gameStore.flushTableSync", "characters", 1000, 400);
  assert.equal(mainThreadBlockLedger.summarizeWindow().calls, 1);
  mainThreadBlockLedger.beginWindow(2000);
  assert.equal(mainThreadBlockLedger.summarizeWindow().calls, 0);
  assert.equal(mainThreadBlockLedger.summarizeWindow().totalMs, 0);
});

test("thousands of sub-millisecond blocks are counted, not floored away", () => {
  // The failure this pins is the instrument's own: the first version skipped
  // anything under a millisecond, and the first live capture was a tick that
  // spent 1.8 s across 256 separate flushes of one table. A floor here would
  // have reported that tick as blocking for nothing at all.
  resetAll();
  mainThreadBlockLedger.beginWindow(0);
  for (let index = 0; index < 3000; index += 1) {
    mainThreadBlockLedger._testing.record(
      "gameStore.flushTableSync",
      "miningRuntimeState",
      index * 0.5,
      0.4,
    );
  }
  const summary = mainThreadBlockLedger.summarizeWindow();
  assert.equal(summary.calls, 3000);
  assert.ok(Math.abs(summary.totalMs - 1200) < 1, "1200 ms of it, in 0.4 ms pieces");
  assert.equal(summary.byLabel.length, 1, "one label, not three thousand entries");
});

test("a drain nested inside a flush is one blocking entry, not two", () => {
  resetAll();
  let innerRan = false;
  mainThreadBlockLedger.measure("gameStore.flushTableSync", "characters", () => {
    mainThreadBlockLedger.measure("persistence.drain", null, () => {
      innerRan = true;
      const until = Date.now() + 3;
      while (Date.now() < until) {
        // Long enough to clear the ledger's minimum, short enough not to matter.
      }
    });
  });
  assert.equal(innerRan, true, "nesting must not skip the inner work");
  const summary = mainThreadBlockLedger.summarize();
  assert.equal(summary.cumulativeCalls, 1);
  assert.equal(summary.byLabel[0].label, "gameStore.flushTableSync:characters");
  assert.equal(mainThreadBlockLedger._testing.getDepth(), 0);
});

test("the ledger's depth unwinds when the measured call throws", () => {
  resetAll();
  assert.throws(() => {
    mainThreadBlockLedger.measure("persistence.drain", null, () => {
      throw new Error("drain timed out");
    });
  }, /drain timed out/);
  assert.equal(mainThreadBlockLedger._testing.getDepth(), 0);
});

test("a tick under the threshold reports nothing", () => {
  resetAll();
  tickStallWatch.beginTick(0);
  const result = tickStallWatch.finishTick({}, {
    tickDurationMs: 64,
    actualIntervalMs: 197,
    targetTickIntervalMs: 100,
    tickedSceneCount: 3,
  });
  assert.equal(result, null);
  assert.deepEqual(tickStallWatch.getRecentStalls(), []);
});

test("a stalled tick names its sections, its blocking and its leftover", () => {
  resetAll();
  tickStallWatch._testing.setTickStartForTests(1000);
  mainThreadBlockLedger.beginWindow(1000);
  mainThreadBlockLedger._testing.record("gameStore.flushTableSync", "livingUniverseActors", 1100, 3800);

  const stall = tickStallWatch._testing.buildStall(
    {
      tickDurationMs: 4329.2,
      actualIntervalMs: 4604.2,
      targetTickIntervalMs: 100,
      tickedSceneCount: 3,
    },
    [
      { label: "livingUniverse", totalMs: 4100, calls: 1 },
      { label: "scene:30000142", totalMs: 93.9, calls: 1 },
    ],
  );

  assert.equal(stall.tickDurationMs, 4329.2);
  assert.equal(stall.blocking.calls, 1);
  assert.equal(Math.round(stall.blocking.totalMs), 3800);
  assert.equal(
    stall.blocking.byLabel[0].label,
    "gameStore.flushTableSync:livingUniverseActors",
  );
  // 4329.2 − (4100 + 93.9): what no section wrapped. A large figure here is the
  // finding, not a rounding error.
  assert.ok(Math.abs(stall.unattributedMs - 135.3) < 0.01);

  const text = tickStallWatch._testing.describeStall(stall);
  assert.match(text, /\[TickStall] space tick took 4329\.2 ms/);
  assert.match(text, /livingUniverse\s+4100\.0 ms/);
  assert.match(text, /blocked synchronously for 3800\.0 ms/);
  assert.match(text, /unattributed to any section/);
});

test("a stall arms deep timing, and the next stall names what is inside its worst section", () => {
  // The gap the first live run exposed: fifteen reports all blaming
  // `livingUniverse` for seconds in one call, and not one able to say which
  // part of it. Timing every nested frame on every ordinary tick is too
  // expensive; timing them for a while after a stall is not, because a stall
  // has already told us one is coming.
  resetAll();
  tickStallWatch.beginTick(0);
  tickProfiler.section("livingUniverse", () => {
    tickProfiler.section("livingUniverse.population", () => {});
    tickProfiler.section("livingUniverse.flights", () => {});
  });
  assert.deepEqual(tickStallWatch._testing.getNestedTotals(), [], "the measured continuous cost retains the shallow default");

  tickStallWatch._testing.armDeep(900);
  tickStallWatch.beginTick(0);
  tickProfiler.section("livingUniverse", () => {
    tickProfiler.section("livingUniverse.population", () => {});
    tickProfiler.section("livingUniverse.flights", () => {});
  });
  const nestedLabels = tickStallWatch._testing.getNestedTotals().map((row) => row.label).sort();
  assert.deepEqual(nestedLabels, ["livingUniverse.flights", "livingUniverse.population"]);
  assert.deepEqual(
    tickStallWatch._testing.getSectionTotals().map((row) => row.label),
    ["livingUniverse"],
    "the parent stays the only top-level row, so nothing is counted twice",
  );
});

test("a deep stall report prints the nested rows as context, not as addends", () => {
  resetAll();
  tickStallWatch._testing.setTickStartForTests(0);
  const stall = tickStallWatch._testing.buildStall(
    { tickDurationMs: 3800, actualIntervalMs: 3900, targetTickIntervalMs: 100, tickedSceneCount: 1 },
    [{ label: "livingUniverse", totalMs: 3780, calls: 1 }],
    [{ label: "livingUniverse.population", totalMs: 3700, calls: 1 }],
  );
  const text = tickStallWatch._testing.describeStall(stall);
  assert.match(text, /inside those, largest first \(already counted above\)/);
  assert.match(text, /↳ livingUniverse\.population\s+3700\.0 ms/);
  // The leftover is still measured against the top-level rows alone.
  assert.equal(Math.round(stall.unattributedMs), 20);
});

test("a stall with no blocking says so, rather than leaving the line out", () => {
  resetAll();
  tickStallWatch._testing.setTickStartForTests(0);
  mainThreadBlockLedger.beginWindow(0);
  const stall = tickStallWatch._testing.buildStall(
    { tickDurationMs: 1500, actualIntervalMs: 1600, targetTickIntervalMs: 100, tickedSceneCount: 1 },
    [{ label: "scene:30000142", totalMs: 1490, calls: 1 }],
  );
  assert.equal(stall.blocking.calls, 0);
  assert.match(
    tickStallWatch._testing.describeStall(stall),
    /blocked synchronously for 0\.0 ms — no persistence or sqlite wait/,
  );
});

test("garbage collection inside the tick window is attributed to the tick", () => {
  resetAll();
  const telemetry = require(
    path.join(repoRoot, "server/src/space/runtimePerformanceTelemetry"),
  );
  telemetry._testing.resetGcPauses();
  // performanceConstants.NODE_PERFORMANCE_GC_MAJOR is 2 in Node's table; the
  // kind only has to round-trip through the name map.
  telemetry._testing.recordGcPause(1050, 120, 2);
  telemetry._testing.recordGcPause(9000, 400, 2);

  const inside = telemetry.getGcPausesBetween(1000, 2000);
  assert.equal(inside.count, 1);
  assert.equal(inside.totalMs, 120);

  const outside = telemetry.getGcPausesBetween(3000, 4000);
  assert.equal(outside.count, 0);
  assert.equal(outside.totalMs, 0);
});

test("a timer save between quick ticks reports an event-loop gap with its save phases", () => {
  resetAll();
  tickStallWatch.beginTick(1000);
  tickStallWatch.finishTick(null, { tickDurationMs: 50, targetTickIntervalMs: 100 });
  mainThreadBlockLedger._testing.record("gameStore.flushTimer", "npcRuntimeState", 1100, 1250);
  mainThreadBlockLedger.recordPhase("COMMIT", "npcRuntimeState", 1110, 1240);
  tickStallWatch.beginTick(2400);
  const gaps = tickStallWatch.getRecentGaps();
  assert.equal(gaps.length, 1); assert.equal(gaps[0].gapMs, 1350); assert.equal(gaps[0].overrunMs, 1250);
  const report = tickStallWatch._testing.describeGap(gaps[0]);
  assert.match(report, /TickGap/); assert.match(report, /flushTimer:npcRuntimeState/); assert.match(report, /COMMIT:npcRuntimeState/);
  assert.equal(mainThreadBlockLedger.summarizeWindow().calls, 0, "the next tick excludes the timer's blocked time");
});

test("save phase context is separate from blocked totals and appears in a stall", () => {
  resetAll(); mainThreadBlockLedger.beginWindow(1000);
  mainThreadBlockLedger._testing.record("gameStore.flushTableSync", "npcRuntimeState", 1000, 1400);
  for (const [phase, ms] of [["diff", 100], ["journal INSERT", 20], ["COMMIT", 80], ["wait-for-worker", 1200]]) {
    mainThreadBlockLedger.recordPhase(phase, "npcRuntimeState", 1000, ms);
  }
  tickStallWatch._testing.setTickStartForTests(1000);
  const stall = tickStallWatch._testing.buildStall({ tickDurationMs: 1500 }, []);
  assert.equal(stall.blocking.totalMs, 1400);
  const report = tickStallWatch._testing.describeStall(stall);
  for (const phase of ["diff", "journal INSERT", "COMMIT", "wait-for-worker"]) assert.ok(report.includes(phase + ":npcRuntimeState"));
});

test("an explicit continuous deep setting times the first tick", () => {
  const { execFileSync } = require("node:child_process");
  const script = `
    const watch = require(process.argv[1]);
    const profiler = require(process.argv[2]);
    watch.beginTick(1);
    profiler.section("parent", () => profiler.section("nested", () => {}));
    process.stdout.write(JSON.stringify(watch._testing.getNestedTotals()));
  `;
  const rows = JSON.parse(execFileSync(process.execPath, ["-e", script, require.resolve("../src/space/tickStallWatch"),
    require.resolve("../src/space/tickProfiler")], { encoding: "utf8",
    env: { ...process.env, EVEJS_TICK_STALL_DEEP_TICKS: "-1" } }));
  assert.deepEqual(rows.map(row => row.label), ["nested"]);
});

test("event-loop gaps honour the configured threshold, including its exact boundary", () => {
  const { execFileSync } = require("node:child_process");
  const script = `
    const assert = require("node:assert/strict");
    const watch = require(process.argv[1]);
    assert.equal(watch.getThresholdMs(), 2000);
    watch.beginTick(1000);
    watch.finishTick(null, { tickDurationMs: 50, targetTickIntervalMs: 100 });
    watch.beginTick(2550);
    assert.equal(watch.getRecentGaps().length, 0, "1500 ms is below the configured threshold");
    watch.finishTick(null, { tickDurationMs: 50, targetTickIntervalMs: 100 });
    watch.beginTick(4600);
    assert.equal(watch.getRecentGaps().length, 1);
    assert.equal(watch.getRecentGaps()[0].gapMs, 2000);
  `;
  execFileSync(process.execPath, ["-e", script, require.resolve("../src/space/tickStallWatch")], {
    encoding: "utf8", env: { ...process.env, EVEJS_TICK_STALL_WATCH: "1", EVEJS_TICK_STALL_MS: "2000" },
  });
});

// b23 L3. A four-day run wrote about 11,500 gap lines that ended "cause unknown":
// one two-second gap in every minute, and for hours one every five seconds. A
// repeating timer was holding the thread and nothing reported to the ledger.

function holdThreadFor(ms) {
  const { performance } = require("node:perf_hooks");
  const until = performance.now() + ms;
  while (performance.now() < until) { /* a timer callback doing real work */ }
}

function gapAfter(runTimers) {
  resetAll();
  // The wrapper reads the real clock, so the two ticks sit either side of now.
  const tickEndedAt = require("node:perf_hooks").performance.now();
  tickStallWatch.beginTick(tickEndedAt - 50);
  tickStallWatch.finishTick(null, { tickDurationMs: 50, targetTickIntervalMs: 100 });
  runTimers();
  tickStallWatch.beginTick(tickEndedAt + 2100);
  const gaps = tickStallWatch.getRecentGaps();
  assert.equal(gaps.length, 1);
  return tickStallWatch._testing.describeGap(gaps[0]);
}

test("a wrapped timer that held the thread is named in the gap line", () => {
  const slow = mainThreadBlockLedger.wrapTimer("estate.projectScheduler", () => holdThreadFor(40), 25);
  const report = gapAfter(() => slow());
  assert.match(report, /^\[TickGap\] event loop between space ticks took 2100\.0 ms/);
  assert.match(report, /slow timers: estate\.projectScheduler \d+\.\d ms × 1/);
  assert.doesNotMatch(report, /cause unknown/);
  assert.equal(mainThreadBlockLedger.summarize().slowTimers[0].label, "estate.projectScheduler");
});

test("a fast wrapped timer adds no log line and no ledger row", () => {
  const log = require("../src/utils/logger");
  const written = [];
  const original = { warn: log.warn, info: log.info };
  log.warn = (line) => written.push(line);
  log.info = (line) => written.push(line);
  let report;
  try {
    const fast = mainThreadBlockLedger.wrapTimer("mining.moonClock", () => 7);
    report = gapAfter(() => { for (let run = 0; run < 1000; run += 1) assert.equal(fast(), 7); });
  } finally {
    Object.assign(log, original);
  }
  assert.deepEqual(written.filter((line) => /mining\.moonClock/.test(String(line))), []);
  assert.doesNotMatch(report, /mining\.moonClock|slow timers/);
  assert.match(report, /no recorded save or timer; cause unknown/);
  assert.deepEqual(mainThreadBlockLedger.summarize().slowTimers, []);
});

test("a slow timer is context beside a save, not a second blocked total", () => {
  const slow = mainThreadBlockLedger.wrapTimer("livingEconomy.pulse", () => {
    mainThreadBlockLedger.measure("gameStore.flushTimer", "economyState", () => holdThreadFor(30));
  }, 25);
  const report = gapAfter(() => slow());
  assert.match(report, /gameStore\.flushTimer:economyState \d+\.\d ms × 1; slow timers: livingEconomy\.pulse/);
});

test("the timer wrapper keeps the callback's arguments, receiver, result and throw", () => {
  resetAll();
  const owner = { base: 40, add: mainThreadBlockLedger.wrapTimer("t", function add(a, b) { return this.base + a + b; }) };
  assert.equal(owner.add(1, 1), 42);
  const failing = mainThreadBlockLedger.wrapTimer("t.throws", () => { holdThreadFor(30); throw new Error("timer failed"); }, 25);
  assert.throws(failing, /timer failed/);
  assert.equal(mainThreadBlockLedger.summarize().slowTimers[0].label, "t.throws", "a slow run that throws is still named");
  assert.equal(mainThreadBlockLedger.SLOW_TIMER_MS, 250);
});

test("a long garbage collection between two ticks is named in the gap line", async () => {
  resetAll();
  const telemetry = require(path.join(repoRoot, "server/src/space/runtimePerformanceTelemetry"));
  telemetry._testing.resetGcPauses();
  tickStallWatch.beginTick(1000);
  tickStallWatch.finishTick(null, { tickDurationMs: 50, targetTickIntervalMs: 100 });
  telemetry._testing.recordGcPause(1100, 1900, 2);
  telemetry._testing.recordGcPause(5000, 700, 2);
  tickStallWatch.beginTick(3150);
  // The observer delivers pauses a turn late, so the gap is described a turn late too.
  await new Promise((resolve) => setImmediate(resolve));
  const report = tickStallWatch._testing.describeGap(tickStallWatch.getRecentGaps()[0]);
  assert.match(report, /garbage collection 1900\.0 ms across 1 pause \(largest 1900\.0 ms\)/);
  assert.doesNotMatch(report, /cause unknown/);
  telemetry._testing.resetGcPauses();
});

test("work that timed itself is named only when it was slow", () => {
  const report = gapAfter(() => {
    const { performance } = require("node:perf_hooks");
    mainThreadBlockLedger.noteTimerRun("runtimePerformance.capture", performance.now(), 900);
    mainThreadBlockLedger.noteTimerRun("runtimePerformance.capture", performance.now(), 249);
  });
  assert.match(report, /slow timers: runtimePerformance\.capture 900\.0 ms × 1/);
});
