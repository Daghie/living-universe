"use strict";
// B1 busy systems (owner, 29 Oct 2026 18:55): ships near the player, targeting him or fighting him
// are ALWAYS real; far ones may wait a few seconds. The observed lane used to place flights in
// the order they were indexed with a cap of 2 a tick: a flight that had just jumped in was last in
// the queue, and a flight whose leg ended while the cap was spent moved on unseen.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");
const budget = require("../src/space/npc/npcPhysicalBudget");

function crowd(f, count, { startMs = 1_000, stepMs = 1_000 } = {}) {
  const flights = [];
  for (let index = 0; index < count; index += 1) {
    const flight = f.makeFlight(`f${String(index).padStart(3, "0")}`, { phase: "virtual_crossing",
      currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
    flight.virtualTravel = P.crossingTravel(f, flight, startMs + index * stepMs);
    flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
    flights.push(flight);
  }
  f.install();
  return flights;
}

const materialized = (flights) => flights.filter((flight) => flight.materialized).map((flight) => flight.flightID);

test("30 candidates, a low cap: involved and just-jumped-in flights are placed first, the nearest follow, refusals are logged", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 12, perSystem: 6 } });
  t.after(() => budget._testing.resetForTests());
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  // This case is about WHICH flights the count cap lets through and in what order. The wall-clock
  // spawn budget (8 ms; livingPresenceWorkCount.test.js covers it with an explicit 0) would
  // otherwise decide it on a loaded machine: two slow spawns spend the budget and "ordinary
  // traffic still gets what room is left" fails on CPU speed, not on the priority order (#343).
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  const flights = crowd(f, 30);
  const [involved, jumpedIn] = [flights[27], flights[29]];
  involved.flee = { startedAtMs: P.NOW - 1_000 };
  f.runtime.presence.policy.noteJumpedIn(jumpedIn.flightID, P.NOW - 500);
  // The shipped observed-lane budget (10 ms) places one flight a pass, the first being the involved one: run
  // passes until the lane has nothing carried (at most one per candidate, P.runPassesUntilSettled says why).
  const run = P.runPassesUntilSettled(f, P.NOW, flights.length);
  assert.equal(run.carried, 0, `the lane settled within one pass per candidate (${run.passes} passes)`);
  const placed = materialized(flights);
  assert.ok(placed.includes(involved.flightID), "the flight the player is involved with is real");
  assert.ok(placed.includes(jumpedIn.flightID), "the flight that just jumped in is real");
  // Everyone else is placed nearest first: the leg's start is beside the player at the incoming gate.
  const others = placed.filter((id) => id !== involved.flightID && id !== jumpedIn.flightID).sort();
  assert.ok(others.length >= 1, "ordinary traffic still gets what room is left");
  assert.deepEqual(others, flights.map((flight) => flight.flightID).slice(0, others.length),
    "ordinary traffic takes the room nearest-first");
  const refusals = logs.filter((line) => line.includes("[LivingMaterialize] refused"));
  assert.ok(refusals.length > 0 && refusals.length <= 30, `refusals are logged once each: ${refusals.length}`);
  assert.match(refusals[0], /flight=f\d+ system=30001045 reason=(BATCH|SYSTEM_LIMIT|GLOBAL_LIMIT)/);
  assert.ok(!logs.some((line) => line.includes("[LivingMaterialize] refused") && line.includes(involved.flightID)),
    "the involved flight was never refused");
});

test("a second pass over the same refusals logs nothing new inside the rate limit", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 4, perSystem: 4 } });
  t.after(() => budget._testing.resetForTests());
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  // Same reason as above: the refusal log must not depend on how fast the spawns ran (#343).
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  crowd(f, 10);
  const run = P.runPassesUntilSettled(f, P.NOW, 10);
  assert.equal(run.carried, 0, `every candidate was tried inside one pass per candidate (${run.passes} passes)`);
  const first = logs.filter((line) => line.includes("refused")).length;
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 1_000);
  assert.equal(logs.filter((line) => line.includes("refused")).length, first);
});

test("a flight past its deadline that cannot be placed is held, not advanced out of the system unseen", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 1, perSystem: 1 } });
  t.after(() => budget._testing.resetForTests());
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const flight = f.makeFlight("late", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
  flight.virtualTravel = P.crossingTravel(f, flight, 60_000);
  flight.nextTransitionAtMs = P.NOW - 5_000;
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.currentSystemID, P.B, "still here");
  assert.equal(flight.phase, "virtual_crossing", "not advanced");
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW + 30_000);
  assert.equal(flight.currentSystemID, P.B, "held for as long as the hold lasts");
  assert.ok(logs.some((line) => /\[LivingMaterialize\] (refused|holding).*flight=late/.test(line)));
  // Room appears: it is placed at the outgoing gate and jumps there, in front of the player.
  budget._testing.resetForTests({ limits: { global: 12, perSystem: 12 } });
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW + 31_000);
  assert.equal(flight.materialized, true);
  assert.equal(flight.phase, "gate_dwell");
});

test("a held flight is let go after the hold runs out, and always when nobody is watching", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 1, perSystem: 1 } });
  t.after(() => budget._testing.resetForTests());
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("stuck", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
  flight.virtualTravel = P.crossingTravel(f, flight, 60_000);
  flight.nextTransitionAtMs = P.NOW - 5_000;
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.currentSystemID, P.B);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW + 91_000);
  assert.equal(flight.currentSystemID, P.C, "after the hold it moves on");
  const g = P.createPresenceWorld(t);
  g.scene.sessions.clear();
  const unseen = g.makeFlight("unseen", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
  unseen.virtualTravel = P.crossingTravel(g, unseen, 60_000);
  unseen.nextTransitionAtMs = P.NOW - 5_000;
  g.install();
  g.runtime.machines.tickVirtual(g.space, g.route, unseen, P.NOW);
  assert.equal(unseen.currentSystemID, P.C);
});
