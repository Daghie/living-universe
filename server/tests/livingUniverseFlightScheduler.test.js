"use strict";

// The two halves of `runScheduledFlights`, and the two silent failures that made
// NPCs at a busy undock look asleep.
//
// Neither defect threw, logged, or moved a counter anybody was reading. The
// flights still flew; they just took minutes to notice they had arrived. Both
// are cheap to assert and neither needs a world, so they live in the fast lane.
//
// ## What broke
//
//   1. `listObservedFlightIDs` read the *key* of `runtime.scenes` as a system ID.
//      `SceneRegistry` files scenes under "solar-system:30000142" and normalizes
//      only in get/has/set, so iteration handed back the string, `toPositiveInt`
//      made it 0, and the player-observed lane matched nothing. Live telemetry
//      after 1,608 passes: 125 ships materialized in Jita,
//      `observedFlightsProcessed` exactly 0.
//
//   2. The due-flight budget was measured from `openPass`, so the economy,
//      roaming and conflict passes spent it before the flight loop ran. On any
//      pass where the economy woke, the whole 8 ms was gone and the loop
//      processed exactly one flight -- the guaranteed-progress iteration. The
//      queue never drained: `deferredDuePasses` equalled `passes`, and the oldest
//      due flight was 255 seconds overdue.
//
// Both tests drive their own runtime instance, so neither can see the singleton
// or the other's population.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");
const tickProfiler = require(path.join(repoRoot, "server/src/space/tickProfiler"));
const { after } = require("node:test");

const SYSTEM_ID = 30_000_142;

// #18 gave the observed lane its own time budget. Every row in this file is
// about WHICH flights the lane reaches, not how much time it may spend, so the
// lane runs unbounded here exactly as it behaved before the budget. The budget's
// own rows (stops at the budget, carries the rest, order) live in
// livingUniverseObservedFlightBudget.test.js.
const config = require("../src/config");
const savedObservedFlightBudgetMs = config.livingUniverseObservedFlightBudgetMs;
config.livingUniverseObservedFlightBudgetMs = 0;
after(() => {
  config.livingUniverseObservedFlightBudgetMs = savedObservedFlightBudgetMs;
});

// The key format `SceneRegistry.normalizeKey` produces, from
// `buildSolarSystemSceneKey` in space/runtime.js. Spelled out rather than
// imported, because importing it means requiring the 56,000-line tick authority.
// If that format ever changes, this constant is the thing that should be updated
// -- and the first test is what will fail if it is not.
const sceneKey = (systemID) => `solar-system:${systemID}`;

// A stand-in for the scene registry: a plain Map with the real key format and a
// scene that knows its own system ID, which is what the fix reads.
function buildScenes({ systemID = SYSTEM_ID, sessions = 1 } = {}) {
  const scene = {
    systemID,
    sceneKey: sceneKey(systemID),
    sessions: new Map(),
  };
  for (let index = 0; index < sessions; index += 1) {
    scene.sessions.set(index + 1, { sessionID: index + 1 });
  }
  return new Map([[scene.sceneKey, scene]]);
}

// Flights with no `routeID` take the ROUTE_NOT_FOUND branch of
// `processScheduledFlight`: counted as processed, cheap, and it touches no route
// index. What is under test here is which flights the scheduler *reaches*, not
// what a phase machine does once it has one.
function buildPopulation(count, { systemID = SYSTEM_ID, flightOverrides = {} } = {}) {
  const actors = [];
  const flights = [];
  for (let index = 0; index < count; index += 1) {
    const actor = world.actor(`living_actor_${index}`, { currentSystemID: systemID });
    actors.push(actor);
    flights.push(world.flight(`flight_${index}`, [actor], {
      currentSystemID: systemID,
      phase: "docked",
      nextTransitionAtMs: 0,
      ...flightOverrides,
    }));
  }
  return { actors, flights };
}

function installRuntime(count, options = {}) {
  const runtime = createLivingUniverseRuntime();
  const { actors, flights } = buildPopulation(count, options);
  world.installUniverse({ actors, flights, runtime });
  return runtime;
}

test("a player's system is ticked even though its scenes are keyed by descriptor", () => {
  const universe = installRuntime(6);
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.observedFlightsProcessed,
    6,
    "every flight in the occupied system should have been ticked on the observed lane",
  );
});

test("a scene with nobody in it is not on the observed lane", () => {
  const universe = installRuntime(6);
  const spaceRuntime = { scenes: buildScenes({ sessions: 0 }) };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  assert.equal(universe.getSchedulerStatus(10_000).metrics.observedFlightsProcessed, 0);
});

test("observed flights are not charged to the due-flight budget", () => {
  // Two scenes' worth of flights, one occupied and one not, so the observed lane
  // has more work in it than the budget would ever allow if it were counted.
  const universe = installRuntime(40);
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.observedFlightsProcessed,
    40,
    "the budget is declared to exempt observed flights; all 40 should be through",
  );
});

test("time spent before the flight loop does not eat the flight loop's budget", (t) => {
  // The regression, driven through the seam production uses. `runPopulation` is
  // handed the pass clock stamped by `openPass`, upstream of the economy, roaming
  // and conflict passes -- and the flight loop used to budget against it. So by
  // the time the loop ran, a pass that had done any real work had already
  // overspent and stopped after its one guaranteed flight.
  //
  // Advance a controlled clock for those three passes, then hold it still
  // during flight work. A real clock also charges this process for time the OS
  // spends running other tests, which can exhaust a correct loop's budget.
  // Going through
  // `runScheduledFlights` directly would not reproduce it: the parameter is gone
  // now, so the old code would receive `undefined`, compare against NaN, and
  // never break out at all.
  const universe = installRuntime(40);
  const spaceRuntime = { scenes: new Map() };
  const budgetMs = universe.getSchedulerStatus(10_000).budgetMs;

  let virtualNowMs = 1_000;
  t.mock.method(performance, "now", () => virtualNowMs);
  const passStartedAtMs = performance.now();
  virtualNowMs += budgetMs * 3;

  universe.pass.runPopulation(spaceRuntime, 10_000, passStartedAtMs, false);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.lastDueFlightsProcessed,
    40,
    `only ${metrics.lastDueFlightsProcessed} of 40 due flights were processed, ` +
    "which is the signature of the budget being spent before the loop was reached",
  );
});

test("unrelated hosting permissions cannot spend the due-flight budget", t => {
  const universe = createLivingUniverseRuntime();
  const { actors, flights } = buildPopulation(40, { flightOverrides: { homeCorporationID: 1 } });
  const { state } = world.installUniverse({ runtime: universe, actors, flights,
    corporateTerritories: { rules: { empireTerritoryRevision: "test" },
      corporations: [{ corporationID: 1, bases: [] }] } });
  let clock = 1000, reads = 0;
  // The saved world has 10,970 permissions. Charge deterministic time for each
  // unnecessary permission read, rather than failing when another test uses CPU.
  state.corporateTerritories.rules.hosting = Array.from({ length: 11000 }, (_, i) => ({
    corporationID: 100 + i, stationID: i, ownerCorporationID: i,
    get reason() { reads++; clock += 0.001; return "authorized"; },
  }));
  t.mock.method(performance, "now", () => clock);
  universe.machines.runScheduledFlights({ scenes: new Map() }, 10_000);
  assert.equal(universe.getSchedulerStatus(10_000).metrics.lastDueFlightsProcessed, 40,
    "a non-empire flight must not build empire hosting permissions before moving");
  assert.equal(reads, 0);
});

// ---- what the observed lane declines to do ----
//
// The lane is uncapped, so what it *skips* is as load-bearing as what it ticks.
// At the Jita undock, 197 flights were indexed to the system and 55 were in space:
// ticking the other 142 every pass bought nothing, because a flight two minutes
// from its next transition is already on the due queue at that deadline.

test("a flight nowhere near a transition is left to the due queue", () => {
  const universe = installRuntime(20, {
    flightOverrides: { nextTransitionAtMs: 500_000 },
  });
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(metrics.observedFlightsProcessed, 0, "none of them are due or in space");
  assert.equal(metrics.observedFlightsSkipped, 20);
});

test("a flight that is in space is ticked however far off its next transition is", () => {
  const universe = installRuntime(20, {
    flightOverrides: { nextTransitionAtMs: 500_000, materialized: true },
  });
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.observedFlightsProcessed,
    20,
    "a materialized flight is exactly what the observed lane exists for",
  );
  assert.equal(metrics.observedFlightsSkipped, 0);
});

test("an accelerated off-grid leg is ticked so it can be rebased", () => {
  // The one virtual case that cannot wait for its own deadline: the deadline is
  // itself the thing that is wrong, because it was set while nobody was watching.
  const universe = installRuntime(5, {
    flightOverrides: {
      nextTransitionAtMs: 500_000,
      virtualTravel: { appliedTimeMultiplier: 20, durationMs: 5_000, startedAtMs: 9_000 },
    },
  });
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(metrics.observedFlightsProcessed, 5);
  assert.equal(metrics.observedFlightsSkipped, 0);
});

test("a wing working a belt off grid is ticked so it can stand up in front of a player", () => {
  // The lane's skip rule read "not due and not in space" and a mining wing on
  // duty is both: its deadline is the end of a duty that runs for minutes, and
  // the tick that puts hulls on the belt only runs before that deadline. So
  // teleporting to a wing at work landed you on an empty belt, and the wing
  // materialized -- if at all -- once the duty it was watched for was over.
  const universe = installRuntime(5, {
    flightOverrides: { phase: "duty", nextTransitionAtMs: 500_000 },
  });
  const spaceRuntime = { scenes: buildScenes() };

  universe.machines.runScheduledFlights(spaceRuntime, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(metrics.observedFlightsProcessed, 5);
  assert.equal(metrics.observedFlightsSkipped, 0);
});

test("every off-grid phase that materializes for an observer gets the observed tick", () => {
  // Duty is the one somebody reported, but it is not special: each of these
  // phases has a branch in tickNativeVirtual that spawns hulls mid-leg when the
  // system is occupied, and each of them was being skipped.
  for (const phase of [
    "virtual_departure",
    "virtual_transit",
    "virtual_crossing",
    "virtual_station_approach",
    "virtual_duty_departure",
    "virtual_duty_return",
    "duty",
  ]) {
    const universe = installRuntime(1, {
      flightOverrides: { phase, nextTransitionAtMs: 500_000 },
    });
    universe.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);
    assert.equal(
      universe.getSchedulerStatus(10_000).metrics.observedFlightsProcessed,
      1,
      `a flight in ${phase} must be ticked while a player is in the system`,
    );
  }
});

test("the due-flight budget still stops a loop that overruns on its own", (t) => {
  const universe = createLivingUniverseRuntime();
  const { actors, flights } = buildPopulation(40);
  world.installUniverse({ actors, flights, runtime: universe });

  // Each clock read consumes a full budget. The first flight must still make
  // progress, then the elapsed-time check must leave the other 39 queued.
  const budgetMs = universe.getSchedulerStatus(10_000).budgetMs;
  let virtualNowMs = 1_000;
  t.mock.method(performance, "now", () => {
    virtualNowMs += budgetMs;
    return virtualNowMs;
  });
  universe.machines.runScheduledFlights({ scenes: new Map() }, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.lastDueFlightsProcessed,
    1,
    "an exhausted budget must allow one flight for progress, then stop",
  );
});

// The stall watch reported `livingUniverse` as a single 2-4 second row fifteen
// times in one live run, and its deep-timing window had nothing to print
// underneath because this pass wrapped none of its own phases. Sections are
// therefore load-bearing diagnostics here, not decoration: without them the
// next multi-second freeze is again a number with no cause attached.
test("the flight pass names its two lanes to the tick profiler", () => {
  const universe = installRuntime(4);
  const seen = [];
  const originalSection = tickProfiler.section;
  tickProfiler.section = (label, fn) => {
    seen.push(label);
    return originalSection.call(tickProfiler, label, fn);
  };
  try {
    universe.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);
  } finally {
    tickProfiler.section = originalSection;
  }

  assert.ok(
    seen.includes("livingUniverse.flights.observed"),
    "the observed lane must be separable from the due loop",
  );
  assert.ok(seen.includes("livingUniverse.flights.due"), "the due loop must be named");
  // Naming the lane only narrows a multi-second freeze to "a flight". These
  // say which stage of that flight, which is the question a stall report that
  // reads `flights.observed 16.9 ms/tick` leaves unanswered. The physical and
  // virtual stages are not asserted here: these flights carry no routeID and so
  // stop at the ROUTE_NOT_FOUND branch above, never reaching either.
  assert.ok(seen.includes("livingUniverse.flight.hunt"), "the hunt stage must be named");
  assert.ok(seen.includes("livingUniverse.flight.journey"), "the mission journey stage must be named");
});

test("the population pass times hostility sync, which had no clock of its own", () => {
  // It sat in the gap between the flight clock and the pilot clock, so a pass
  // could spend seconds in it with every recorded metric looking normal.
  const universe = installRuntime(4);
  const universeSection = [];
  const originalSection = tickProfiler.section;
  tickProfiler.section = (label, fn) => {
    universeSection.push(label);
    return originalSection.call(tickProfiler, label, fn);
  };
  try {
    universe.pass.runPopulation({ scenes: buildScenes() }, 10_000, performance.now(), false);
  } finally {
    tickProfiler.section = originalSection;
  }

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    typeof metrics.lastHostilitySyncMs,
    "number",
    "hostility sync must report a duration like every other phase of the pass",
  );
  assert.ok(
    universeSection.includes("livingUniverse.hostility"),
    "and it must be named to the profiler, so a stall report can blame it",
  );
  assert.ok(universeSection.includes("livingUniverse.pilotPresence"));
});

// The observed lane's median pass is ~9 ms across ~8 processed flights, and the
// same lane was measured at 3,588 ms in one pass on 2026-09-03. A 400x spread is
// one flight doing something the others are not, and no per-pass number can say
// which -- so the lane keeps the worst single flight tick, whole.
test("the observed lane remembers which flight was the expensive one", () => {
  const universe = installRuntime(4);
  universe.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.ok(metrics.slowestObservedFlight, "a processed lane must name its worst flight");
  assert.ok(
    metrics.slowestObservedFlight.flightID,
    "the record is useless without the flight's identity",
  );
  for (const field of ["family", "phase", "routeID", "currentSystemID"]) {
    assert.ok(
      field in metrics.slowestObservedFlight,
      `${field} is what turns the id into a lead`,
    );
  }
  assert.equal(
    metrics.slowestObservedFlightMs,
    metrics.slowestObservedFlight.durationMs,
    "the scalar and the record must describe the same tick",
  );
});

test("every slow observed flight is reported, not only a new record", () => {
  // The instrument's own defect, found live: the first version logged and
  // recorded on the high-water mark alone, so a 1,263 ms flight arriving after
  // a 2,598 ms one passed in silence. A high-water mark is a summary; the
  // question is which flights are slow, and that needs one line each.
  const universe = installRuntime(1);
  const warnings = [];
  const { recordObservedFlightCost } = universe._testing;
  assert.equal(
    typeof recordObservedFlightCost,
    "function",
    "the recorder must be reachable to be pinned",
  );
  const flight = { flightID: "f1", family: "police", phase: "gate_arrival", routeID: "r" };
  recordObservedFlightCost(flight, 2598, 10_000, "warping_to_gate", (line) => warnings.push(line));
  recordObservedFlightCost(flight, 1263, 10_000, "warping_to_gate", (line) => warnings.push(line));
  assert.equal(warnings.length, 2, "both slow flights must speak, record or not");
  assert.match(warnings[1], /1263\.0 ms/);

  const { metrics } = universe.getSchedulerStatus(10_000);
  assert.equal(
    metrics.slowestObservedFlightMs,
    2598,
    "the high-water mark still keeps the worst, it just no longer gates the log",
  );
  assert.match(
    warnings[0],
    /phase=warping_to_gate->gate_arrival/,
    "both ends of the transition, because the phase it ended in is not the cause",
  );
});
