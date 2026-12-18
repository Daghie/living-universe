"use strict";

// L5 (b29 perf): the runtime side of a pass spread over ticks.
//
//   1. The checkpoint budget is the pass's, but between two slices the rest of
//      the server runs "outside a pass" and must never be refused.
//   2. A spread close measures the status warm-up rule ("no slice in a tick
//      already half used") on THIS tick, not on the ~1 s since the pass opened --
//      measured from the open, the warm-up would never run again.
//   3. The flight budget is sized by flight count, and a sized pass keeps
//      calling the flight stage until nothing is due, where the fixed pass stops
//      at livingUniverseMaxDueFlightsPerTick: pilots on time.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const { createCheckpointBudget } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");

const root = "../src/space/npc/ambientTraffic/";
const START_MS = 1_700_000_000_000;

test("checkpoint budget: a slice gap is outside the pass", () => {
  const persisted = [];
  const budget = createCheckpointBudget({ persist: (now) => { persisted.push(now); return true; }, log: null });
  budget.beginTick(1_000);
  budget.note("portA", "flightA");
  assert.equal(budget.checkpoint("portA", 1_000), true, "the first key takes the token");
  budget.note("portB", "flightB");
  assert.equal(budget.checkpoint("portB", 1_000), false, "a second key in the same pass is refused");
  budget.suspend();
  budget.note("portC", "flightC");
  assert.equal(budget.checkpoint("portC", 1_050), true, "between slices: outside a pass, never refused");
  assert.equal(budget.isBudgetRefusal("portC"), false);
  budget.resume();
  budget.note("portA", "flightA");
  assert.equal(budget.checkpoint("portA", 1_100), true, "the token holder keeps its token across the gap");
  budget.note("portD", "flightD");
  assert.equal(budget.checkpoint("portD", 1_100), false, "and the pass's budget still binds after it");
  budget.endTick();
  budget.resume();
  budget.note("portE", "flightE");
  budget.note("portF", "flightF");
  assert.equal(budget.checkpoint("portE", 1_200), true);
  assert.equal(budget.checkpoint("portF", 1_200), true, "resume after the pass closed does not reopen it");
});

function world() {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, START_MS);
  universe._testing.setRuntimeStateForTest(population, START_MS);
  return universe;
}

test("a spread close still gives the status warm-up its slice; an unspread close after ~1 s does not", { skip, timeout: 120_000 }, (t) => {
  const ledger = require("../src/utils/mainThreadBlockLedger");
  const universe = world();
  // A status read marks the status as wanted, which is what lets the warm-up run.
  universe.getStatus(START_MS, { roleWork: false });
  let perfNow = 1_000;
  t.mock.method(performance, "now", () => perfNow);
  const warmed = [];
  const original = ledger.measure;
  t.mock.method(ledger, "measure", function (kind, detail, fn) {
    if (kind === "luMonitor.statusSlice" && detail === "work") warmed.push(perfNow);
    return original.call(this, kind, detail, fn);
  });

  const first = universe.pass.open(START_MS);
  perfNow += 900; // the rest of the second ran in other ticks
  universe.pass.close(START_MS, first.passStartedAtMs, { passWorkMs: 30, tickElapsedMs: 2 });
  assert.equal(warmed.length, 1, "spread: this tick used 2 ms, so the warm-up runs");
  assert.equal(universe.getSchedulerStatus(START_MS).metrics.lastPassDurationMs, 30,
    "the pass duration is the pass's work, not its span");
  assert.equal(universe.getSchedulerStatus(START_MS).metrics.lastPassSpanMs, 900);

  const second = universe.pass.open(START_MS + 1_000);
  perfNow += 900;
  universe.pass.close(START_MS + 1_000, second.passStartedAtMs);
  assert.equal(warmed.length, 1, "unspread: 900 ms in one tick is over half of it, no warm-up (unchanged rule)");
});

function runOnePass(universe, now) {
  const space = { scenes: new Map() };
  universe.pass.open(now);
  universe.pass.runCapsuleersStage(space, now);
  let calls = 0;
  while (universe.pass.runFlightSlice(space, now, false, Infinity) === true) calls += 1;
  return calls + 1;
}

test("the flight budget follows the flight count; a sized pass works until nothing is due", { skip, timeout: 120_000 }, (t) => {
  const config = require("../src/config");
  const saved = {
    perThousand: config.livingUniverseFlightBudgetPerThousandMs,
    budget: config.livingUniverseSchedulerBudgetMs,
    due: config.livingUniverseMaxDueFlightsPerTick,
  };
  t.after(() => {
    config.livingUniverseFlightBudgetPerThousandMs = saved.perThousand;
    config.livingUniverseSchedulerBudgetMs = saved.budget;
    config.livingUniverseMaxDueFlightsPerTick = saved.due;
  });
  // Count-bound, never time-bound: a crawling clock.
  let crawl = 0;
  t.mock.method(performance, "now", () => { crawl += 0.000001; return crawl; });
  config.livingUniverseSchedulerBudgetMs = 8;
  config.livingUniverseMaxDueFlightsPerTick = 4;

  // Fixed (the old budget): one call, at most 4 flights, the rest wait.
  config.livingUniverseFlightBudgetPerThousandMs = 0;
  const fixed = world();
  for (const flight of Object.values(fixed._testing.getRuntimeStateForTest().flights)) {
    flight.nextTransitionAtMs = START_MS - 1_000;
  }
  fixed.machines.rebuildFlightSchedule(START_MS, "l5-test");
  assert.equal(runOnePass(fixed, START_MS), 1);
  const fixedStatus = fixed.getSchedulerStatus(START_MS);
  assert.ok(fixedStatus.metrics.lastDueFlightsProcessed <= 4);
  assert.ok(fixedStatus.oldestDueFlightOverdueMs > 0, "flights left overdue");
  assert.equal(fixedStatus.metrics.deferredDuePasses, 1);

  // Sized: 200 ms per 1,000 flights.
  config.livingUniverseFlightBudgetPerThousandMs = 200;
  const sized = world();
  const flights = Object.values(sized._testing.getRuntimeStateForTest().flights);
  for (const flight of flights) flight.nextTransitionAtMs = START_MS - 1_000;
  sized.machines.rebuildFlightSchedule(START_MS, "l5-test");
  const indexed = sized._testing.soloSplitIndexesForTest().indexedSystemByFlightID.size;
  const calls = runOnePass(sized, START_MS);
  const sizedStatus = sized.getSchedulerStatus(START_MS);
  assert.equal(sizedStatus.metrics.lastPassFlightBudgetMs, Math.max(8, 200 * indexed / 1_000));
  assert.ok(calls > 1, `the stage was called again (${calls} calls)`);
  assert.equal(sizedStatus.metrics.lastFlightCalls, calls);
  assert.ok(sizedStatus.metrics.lastDueFlightsProcessed >= 4 * (calls - 1),
    `${sizedStatus.metrics.lastDueFlightsProcessed} flights in ${calls} calls`);
  assert.equal(sizedStatus.metrics.deferredDuePasses, 0, "nothing left due at the end of the pass");
});
