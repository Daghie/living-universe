"use strict";

// #18: the player-observed flight lane is time-budgeted.
//
// Live on 2026-09-03 the lane was 55-81% of all tick work at 104-125 ms/call,
// and nothing stopped it: `livingUniverseSchedulerBudgetMs` explicitly exempted
// observed flights, and the lane ticked every flight in every system a player
// was in, every pass. The owner's order (7 Dec 2026): time-budget the lane with
// a per-tick budget and carry-over, and keep the flights nearest a player at
// full fidelity first -- with no visible cap and no hidden pilots (Q3).
//
// What the rows below pin:
//
//   1. The lane stops when its budget is spent. The first flight always runs,
//      so a pass always makes progress; the rest are deferred, not skipped.
//   2. Carried-before-fresh and oldest-carry-first: a flight a pass left behind
//      leads the next pass, and a flight carried longest goes before a later
//      one. The starvation bound it buys is stated beside the carry map in the
//      runtime: served within one pass per flight the lane can tick, unless a
//      sustained backlog of higher-class (involved/jump-in) work keeps
//      exceeding the budget -- then it waits, it is not dropped.
//   3. Class order: a flight the player is involved with goes before an
//      ordinary one even when the budget allows only a single tick.
//   4. Distance order: among ordinary flights, the one nearest a player goes
//      first (the "full fidelity first" half of the owner's order).
//   5. Budget 0 = UNCAPPED (rollback switch): every candidate ticks every pass.
//      The ORDER is not rolled back -- class/carried/distance still sort the
//      queue (base's placement order was index order for on-grid flights), and
//      nothing is carried.
//
// Every row is driven through `runScheduledFlights`, the same seam the pass
// uses, and every row's flights carry no routeID, so a tick lands on the
// ROUTE_NOT_FOUND branch of `processTerritorialFlight`: cheap, and it stamps
// `nextTransitionAtMs` on the flight's own row, which is how a row says WHICH
// flight was ticked and by which pass.
//
// The two flight shapes are chosen so a row cannot be answered by the due lane
// behind the observed lane's back:
//   - IN_SPACE (materialized): due at now + TICK_INTERVAL_MS at most, so it is
//     NOT due at the pass time and only the observed lane can tick it in that
//     pass. Fine for rows about "which flights the lane reaches" (1, 3, 4).
//   - IN_TRANSIT_VIRTUAL (accelerated virtual, far next transition): its due
//     wake is that far transition, so the due queue cannot touch it in ANY of
//     row 2's passes; only the observed lane can, which is what makes the carry
//     order observable. Do not use IN_SPACE for row 2: with the carried-first
//     comparison removed, the due lane still ticks the earliest-deadline flight
//     and the row would pass (the first-pass review's finding 1).
//
// The clock is mocked: every read jumps 50 ms, far past the 10 ms budget, so a
// pass can tick exactly one flight however much wall time the test process
// spends. This is a count, not a race -- the same technique the due-budget row
// in livingUniverseFlightScheduler.test.js uses.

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

const SYSTEM_ID = 30_000_142;
const CLOCK_STEP_MS = 50;
const sceneKey = (systemID) => `solar-system:${systemID}`;

// A materialized flight with a far-off transition: it is exactly what the
// observed lane exists for. The due queue does not claim it AT THE PASS TIME
// (getFlightWakeAtMs clamps a materialized wake to now + 100 ms), but a later
// pass must not rely on it (see row 2).
const IN_SPACE = {
  phase: "station_dwell",
  materialized: true,
  nextTransitionAtMs: 500_000,
};

// An accelerated virtual flight, far from its transition: the observed lane
// needs it (the applied time multiplier must be rebased the moment somebody can
// see the system) and its due-queue wake is the far next transition, so the due
// lane cannot tick it in any pass row 2 runs. That is the flight shape the
// carry order has to be proven with.
const IN_TRANSIT_VIRTUAL = {
  phase: "virtual_transit",
  materialized: false,
  nextTransitionAtMs: 500_000,
  virtualTravel: { appliedTimeMultiplier: 2, durationMs: 60_000, startedAtMs: 1 },
};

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

// The real SceneRegistry normalizes a numeric system ID in get(); a plain Map
// does not. Distance ordering reads the scene through that get(), so this map
// does the one thing the registry does that matters here.
class SceneMap extends Map {
  get(key) {
    return super.get(typeof key === "number" ? sceneKey(key) : key);
  }
}

// A scene with one player ship and hulls at known positions: the setting the
// distance row needs. `ships` is [{ entityID, x }].
function buildDistanceScenes(ships, playerShipID = 500, systemID = SYSTEM_ID) {
  const byID = new Map(ships.map((ship) => [ship.entityID, {
    itemID: ship.entityID,
    position: { x: ship.x, y: 0, z: 0 },
  }]));
  byID.set(playerShipID, { itemID: playerShipID, position: { x: 0, y: 0, z: 0 } });
  const scene = {
    systemID,
    sceneKey: sceneKey(systemID),
    sessions: new Map([[1, { sessionID: 1, _space: { shipID: playerShipID } }]]),
    getEntityByID: (entityID) => byID.get(entityID) || null,
  };
  return new SceneMap([[scene.sceneKey, scene]]);
}

function buildPopulation(count, { systemID = SYSTEM_ID, flightOverrides = {} } = {}) {
  const actors = [];
  const flights = [];
  for (let index = 0; index < count; index += 1) {
    const actor = world.actor(`living_actor_${index}`, { currentSystemID: systemID });
    actors.push(actor);
    flights.push(world.flight(`flight_${index}`, [actor], {
      currentSystemID: systemID,
      ...flightOverrides,
    }));
  }
  return { actors, flights };
}

function installRuntime(count, options = {}) {
  const runtime = createLivingUniverseRuntime();
  const { actors, flights } = buildPopulation(count, options);
  world.installUniverse({ actors, flights, runtime });
  return { runtime, flights };
}

// Every clock read jumps far past the budget, so one pass ticks one flight.
function crawl(t) {
  let now = 1_000;
  t.mock.method(performance, "now", () => {
    now += CLOCK_STEP_MS;
    return now;
  });
}

function withBudget(t, value) {
  const config = require("../src/config");
  const saved = config.livingUniverseObservedFlightBudgetMs;
  config.livingUniverseObservedFlightBudgetMs = value;
  t.after(() => {
    config.livingUniverseObservedFlightBudgetMs = saved;
  });
}

test("the observed lane stops at its per-tick budget and carries the rest", (t) => {
  withBudget(t, 10);
  const { runtime } = installRuntime(40, { flightOverrides: IN_SPACE });
  crawl(t);

  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);

  const status = runtime.getSchedulerStatus(10_000);
  assert.equal(
    status.metrics.lastObservedFlightsProcessed,
    1,
    "an exhausted budget must allow one flight for progress, then stop",
  );
  assert.equal(
    status.metrics.lastObservedFlightsDeferred,
    39,
    "the other 39 flights must be deferred, not silently dropped",
  );
  assert.equal(
    status.observedCarryOver,
    39,
    "every deferred flight must be remembered for the next pass",
  );
  assert.equal(
    status.observedFlightBudgetMs,
    10,
    "the status must say which budget the lane is held to",
  );
});

test("carried work leads the next pass, oldest first, and the due lane cannot hide it", (t) => {
  withBudget(t, 10);
  // Four accelerated virtual flights; the due queue cannot tick any of them in
  // these passes (their wake is 500,000 ms). One tick per pass under the mock.
  const { runtime, flights } = installRuntime(4, { flightOverrides: IN_TRANSIT_VIRTUAL });
  crawl(t);

  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);
  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 11_000);
  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 12_000);
  const status = runtime.getSchedulerStatus(12_000);

  assert.equal(status.metrics.observedFlightsProcessed, 3, "one flight per pass");
  assert.equal(
    status.metrics.dueFlightsProcessed,
    0,
    "the due lane must never touch these flights, or this row would not prove the observed order",
  );
  // The ROUTE_NOT_FOUND branch stamps nextTransitionAtMs = passNow + 10,000.
  assert.equal(
    flights[0].nextTransitionAtMs,
    20_000,
    "pass 1 ticks the fresh queue by index: flight_0",
  );
  assert.equal(
    flights[1].nextTransitionAtMs,
    21_000,
    "pass 2 ticks the carried flight_1, NOT the fresh flight_0 (carried before fresh)",
  );
  assert.equal(
    flights[2].nextTransitionAtMs,
    22_000,
    "pass 3 ticks flight_2, carried at 10,000, NOT flight_0, carried later at 11,000 (oldest first)",
  );
  assert.equal(flights[3].nextTransitionAtMs, 500_000, "the last flight still waits its turn");
  assert.equal(
    status.observedCarryOver,
    3,
    "flight_3 and flight_0 (carried) and flight_1 (a candidate again after its tick) wait for the next pass",
  );
});

test("a flight the player is involved with is ticked before ordinary ones", (t) => {
  withBudget(t, 10);
  // flight_0 is ordinary; flight_1 is involved (fleeing). Index order alone
  // would tick flight_0 first; the lane's class order must not.
  const { runtime, flights } = installRuntime(8, { flightOverrides: IN_SPACE });
  flights[1].flee = true;
  crawl(t);

  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);

  const { metrics } = runtime.getSchedulerStatus(10_000);
  assert.equal(metrics.lastObservedFlightsProcessed, 1);
  assert.equal(metrics.lastObservedFlightsDeferred, 7);
  assert.equal(
    metrics.slowestObservedFlight.flightID,
    "flight_1",
    "the player's own flight must be ticked before an ordinary neighbour at the budget edge",
  );
});

test("when the budget allows one flight, the one nearest a player is ticked", (t) => {
  withBudget(t, 10);
  // Eight flights in space. flight_3 is 10 km from the player; the rest are
  // 100,000 km out. The near one is neither first nor last by index.
  const { runtime, flights } = installRuntime(8, { flightOverrides: IN_SPACE });
  const ships = flights.map((flight, index) => ({
    entityID: 600 + index,
    x: index === 3 ? 10_000 : 100_000_000,
  }));
  flights.forEach((flight, index) => {
    flight.entityIDs = [600 + index];
  });
  crawl(t);

  runtime.machines.runScheduledFlights(
    { scenes: buildDistanceScenes(ships) },
    10_000,
  );

  const { metrics } = runtime.getSchedulerStatus(10_000);
  assert.equal(metrics.lastObservedFlightsProcessed, 1);
  assert.equal(metrics.lastObservedFlightsDeferred, 7);
  assert.equal(
    metrics.slowestObservedFlight.flightID,
    "flight_3",
    "at a one-flight budget the nearest flight to the player must win over index order",
  );
});

test("0 = uncapped: every observed flight ticks every pass (the order stays the new one)", (t) => {
  // The rollback switch restores the uncapped LANE, not the old ORDER: the
  // queue is still sorted by class/carried/distance, and nothing is carried.
  withBudget(t, 0);
  const { runtime } = installRuntime(40, { flightOverrides: IN_SPACE });
  crawl(t);

  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);

  const status = runtime.getSchedulerStatus(10_000);
  assert.equal(
    status.metrics.lastObservedFlightsProcessed,
    40,
    "0 = uncapped: every observed flight ticks every pass, whatever the clock",
  );
  assert.equal(status.metrics.lastObservedFlightsDeferred, 0);
  assert.equal(status.observedCarryOver, 0);
});

test("a pinned flight ticks past a spent budget; unpinned traffic behind it still defers", (t) => {
  // materializeFlightNow pins a flight that must be real now (a hostile wing standing up on a player, a
  // mission journey, an operator's /trigger). The pin skips the per-tick COUNT limit and, since perf18, the
  // lane budget too; ordinary traffic is still budgeted. One tick per pass under the mock, so a pinned flight
  // is ticked only because it is pinned. IN_TRANSIT_VIRTUAL, not IN_SPACE: the due lane always ticks one flight
  // (its guaranteed-progress iteration), and an IN_SPACE flight is due at the pass time, so it would tick the
  // first unpinned flight behind the lane and this row could not tell budget deferral from a due-lane tick.
  withBudget(t, 10);
  const { runtime, flights } = installRuntime(8, { flightOverrides: IN_TRANSIT_VIRTUAL });
  for (const index of [2, 4, 6]) runtime.machines.pinFlightForMaterialization(flights[index].flightID, 10_000);
  crawl(t);

  runtime.machines.runScheduledFlights({ scenes: buildScenes() }, 10_000);

  const { metrics } = runtime.getSchedulerStatus(10_000);
  // The ROUTE_NOT_FOUND branch stamps nextTransitionAtMs = passNow + 10,000 on a ticked flight.
  const ticked = flights.map((flight) => flight.nextTransitionAtMs === 20_000);
  assert.deepEqual(ticked, [true, false, true, false, true, false, true, false],
    "flight_0 is the progress tick; the three pinned flights tick behind a spent budget; the other four defer");
  assert.equal(metrics.lastDueFlightsProcessed, 0, "the due lane ticked nothing, so every tick above is the observed lane's");
  assert.equal(metrics.lastObservedFlightsProcessed, 4);
  assert.equal(metrics.lastObservedFlightsDeferred, 4, "the budget is not bypassed for normal traffic");
});
