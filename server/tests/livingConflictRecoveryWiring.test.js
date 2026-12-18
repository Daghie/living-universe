"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const recovery = require("../src/space/npc/ambientTraffic/livingFlightConflictRecovery");

test("the production conflict finalizer reaches the shared recovery and returns mission ownership", async t => {
  const runtime = createLivingUniverseRuntime();
  const flight = world.flight("escort", [], {
    encounterID: "battle", missionJourney: { ownerID: "escort-job" },
    phase: "mission_arrived", materialized: true,
  });
  const encounter = { encounterID: "battle", attackerFlightID: flight.flightID, participantSnapshots: {} };
  world.installUniverse({ runtime, flights: [flight], encounters: { battle: encounter } });
  const sharedRecovery = t.mock.method(recovery, "restoreFlightAfterConflict");
  const returnHome = t.mock.method(runtime.journeys, "returnHome", () => ({ success: true }));
  // Drive the callback the real runtime hands to its conflict engine. The
  // recovery module and finalizer are real; combat scheduling is outside this
  // contract. A merge replacing the delegation with an inline copy fails here.
  t.mock.method(conflict, "tick", (state, now, adapters) => {
    adapters.finalizeEncounter(encounter, [], now);
    return { changed: true, active: 0 };
  });
  // The outcome checkpoint may queue behind the worker's in-flight batch; the
  // production tick retries it, so the fixture does too (same final result).
  await require("./helpers/finishPending").finishPending(() => {
    try { runtime.pass.dispatchConflict({ scenes: new Map() }, 1000); return true; }
    catch (error) { if (error.message === "CAPSULEER_CONFLICT_OUTCOME_CHECKPOINT_PENDING") return false; throw error; }
  }, result => result === true, "conflict outcome checkpoint");
  assert.equal(sharedRecovery.mock.callCount(), 1);
  assert.equal(sharedRecovery.mock.calls[0].arguments[1], flight);
  assert.equal(flight.encounterID, null);
  assert.equal(flight.materialized, true, "only the mission journey may despawn its surviving ships");
  assert.deepEqual(returnHome.mock.calls.map(c => c.arguments), [["escort", "escort-job", 1000]]);
});
