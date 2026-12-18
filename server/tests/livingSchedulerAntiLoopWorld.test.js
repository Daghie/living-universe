"use strict";
// Anti-loop guard for the b21 starvation fix (Logistics 2bfb6f4a check 2). rescheduleChangedFlight now lets a flight that is
// still SITTING in the queue keep its overdue due. A flight that has been POPPED and processed without making progress
// must still go to now + 1 s (scheduleFlight at the end of processing), or a stuck flight would run every pass in a tight loop.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const root = "../src/space/npc/ambientTraffic/";
const START_MS = 1700000000000;

test("an overdue flight that is popped and processed with no progress is next due at least 1 s later, not on the next pass", {
  skip, timeout: 120_000 }, t => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, START_MS);
  universe._testing.setRuntimeStateForTest(population, START_MS);
  const territorial = require(root + "livingTerritorialPopulation");
  const original = territorial.runFlight;
  const target = Object.values(population.flights).find(f => !f.materialized && !f.freightJobID);
  assert.ok(target, "the population has a plain off-grid flight");
  const calls = [];
  // The flight's processing makes no progress: runFlight holds it without touching nextTransitionAtMs, so the wake stays overdue.
  t.mock.method(territorial, "runFlight", function (state, flight, route, world, nowMs, run, hold) {
    if (flight.flightID !== target.flightID) return original.apply(this, arguments);
    calls.push(nowMs);
    return hold();
  });
  target.nextTransitionAtMs = START_MS - 60_000;                        // overdue by a minute
  universe.machines.rebuildFlightSchedule(START_MS, "anti-loop-test");
  const pass = nowMs => universe.machines.runScheduledFlights({}, nowMs, 60_000);
  pass(START_MS);
  assert.deepEqual(calls, [START_MS], "the overdue flight is processed once, in the pass it is due");
  assert.equal(target.nextTransitionAtMs, START_MS - 60_000, "and made no progress (still overdue)");
  pass(START_MS + 500);
  pass(START_MS + 999);
  assert.deepEqual(calls, [START_MS], "not processed again within 1 s (its queued due is at least now + 1000 ms)");
  pass(START_MS + 1_000);
  assert.deepEqual(calls, [START_MS, START_MS + 1_000], "processed again exactly when that second has passed");
});
