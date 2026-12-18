"use strict";
// Cost guard for the observed lane (LU Performance review, 29 Oct 2026): a busy system with 150
// flights against a 120-hull cap must not turn into 150 spawn attempts a pass, a warp plan per
// flight per pass, or a sort of every observed flight. Counts work at the repeated caller -- spawn
// attempts, warp-plan builds, sorts -- and fails on a version that does not check the caps first.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");
const budget = require("../src/space/npc/npcPhysicalBudget");

function crowd(f, count) {
  const flights = [];
  for (let index = 0; index < count; index += 1) {
    const flight = f.makeFlight(`w${String(index).padStart(3, "0")}`, { phase: "virtual_crossing",
      currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
    flight.virtualTravel = P.crossingTravel(f, flight, 1_000 + index * 100);
    flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
    flights.push(flight);
  }
  f.install();
  return flights;
}

test("150 flights, a 120-hull cap: spawn attempts stop at the cap and later passes cost no spawns, plans or wide sorts", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 120, perSystem: 120 } });
  t.after(() => budget._testing.resetForTests());
  const f = P.createPresenceWorld(t);
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  const flights = crowd(f, 150);
  const policy = f.runtime.presence.policy;

  // Default observed-lane budget: it places a wing or so a pass and carries the rest, so the crowd fills over
  // passes. The lane promises every candidate is served within one pass per candidate (P.runPassesUntilSettled),
  // so 150 passes is the bound; the full counts must still be exactly the single-pass ones.
  const run = P.runPassesUntilSettled(f, P.NOW, flights.length);
  assert.equal(run.carried, 0, `the lane settled within one pass per candidate (${run.passes} passes)`);
  const firstPassSpawns = f.spawns.length;
  assert.equal(flights.filter((flight) => flight.materialized).length, 60, "60 wings of 2 fill the 120 cap");
  assert.equal(firstPassSpawns, 60, `a spawn is attempted only for a flight the caps can take (${firstPassSpawns})`);

  // Since perf18 the observed lane orders its queue itself (orderObservedFlights: class, carried, distance), so
  // presence.policy.order and its stats.sorted counters are no longer called and cannot count a sort. What a
  // pass costs is read at the one repeated caller the ordering shares with the placement: the flight's class.
  // Ordering reads it once per queued flight, placement once per flight it tries: never more than twice a flight.
  const spawnsBefore = f.spawns.length, warpsBefore = f.warps.length;
  let classReads = 0;
  const classOf = policy.classOf;
  policy.classOf = (...args) => { classReads += 1; return classOf(...args); };
  t.after(() => { policy.classOf = classOf; });
  f.runtime._testing.resetMaterializationBudget();
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 1_000);
  assert.equal(f.spawns.length - spawnsBefore, 0, "a full system attempts no spawn");
  assert.equal(f.warps.length - warpsBefore, 0, "and builds no warp plan for flights it could not place");
  assert.ok(classReads > 0, "the lane read the flights' classes, so the counter is live");
  assert.ok(classReads <= 2 * flights.length, `a pass orders the queue once, not per flight (${classReads} class reads)`);
  assert.equal(budget.getStatus().reservedBySystem[P.B], 120);
});

test("refused flights cost nothing per pass beyond the cheap checks: no row is dirtied by a refusal", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 2, perSystem: 2 } });
  t.after(() => budget._testing.resetForTests());
  const f = P.createPresenceWorld(t);
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  const flights = crowd(f, 20);
  f.runtime.machines.runScheduledFlights(f.space, P.NOW);
  const waiting = flights.filter((flight) => !flight.materialized);
  assert.equal(waiting.length, 19);
  const before = JSON.stringify(waiting.map((flight) => [flight.flightID, flight.phase, flight.nextTransitionAtMs, flight.virtualTravel]));
  f.runtime._testing.resetMaterializationBudget();
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 1_000);
  f.runtime._testing.resetMaterializationBudget();
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 2_000);
  const after = JSON.stringify(waiting.map((flight) => [flight.flightID, flight.phase, flight.nextTransitionAtMs, flight.virtualTravel]));
  assert.equal(after, before, "a refused flight's saved fields are untouched");
});

test("the player-entered sweep places a whole system at once, a per-tick time budget spreads it", { skip }, (t) => {
  budget._testing.resetForTests({ limits: { global: 200, perSystem: 200 } });
  t.after(() => budget._testing.resetForTests());
  const f = P.createPresenceWorld(t);
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  const flights = crowd(f, 12);
  const run = P.runPassesUntilSettled(f, P.NOW, flights.length);
  assert.equal(run.carried, 0, `the lane settled within one pass per candidate (${run.passes} passes)`);
  assert.equal(flights.filter((flight) => flight.materialized).length, 12, "all twelve within one pass per candidate of the sweep");

  // The same crowd under a time budget that is always spent: one flight per tick, the cloak window
  // hides the stagger.
  const g = P.createPresenceWorld(t);
  g.runtime._testing.setPresenceSpawnBudgetMs(0);
  const staggered = crowd(g, 12);
  g.runtime.machines.runScheduledFlights(g.space, P.NOW);
  assert.equal(staggered.filter((flight) => flight.materialized).length, 1, "one flight a tick under a spent budget");
  g.runtime._testing.resetMaterializationBudget();
  g.runtime.machines.runScheduledFlights(g.space, P.NOW + 1_000);
  assert.equal(staggered.filter((flight) => flight.materialized).length, 2);
});

test("a flight that jumps in is exempt from the count cap but not from the time budget", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.runtime._testing.setPresenceSpawnBudgetMs(0);
  const wings = Array.from({ length: 5 }, (_unused, index) => f.makeFlight(`j${index}`, {
    phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 }));
  f.install();
  for (const wing of wings) f.runtime.machines.tickVirtual(f.space, f.route, wing, P.NOW);
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  const real = wings.filter((wing) => wing.materialized);
  assert.equal(real.length, 1, "twelve guard wings must not spawn in one tick: one goes now");
  assert.ok(wings.every((wing) => wing.currentSystemID === P.B));
  f.runtime._testing.resetMaterializationBudget();
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 1_000);
  assert.equal(wings.filter((wing) => wing.materialized).length, 2, "the rest follow, one a tick inside their cloak");
});
