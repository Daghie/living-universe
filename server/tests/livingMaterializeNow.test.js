"use strict";
// machines.materializeFlightNow (upstream 6a44022f, for the Gridcheck /trigger materialize): pin a
// flight so it passes the per-tick batch limit, and make a mission journey due now. Pinned flights
// stay inside the presence time budget and the physical caps.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

test("an unknown flight is refused", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.install();
  assert.deepEqual(f.runtime.machines.materializeFlightNow("nope", P.NOW), { success: false, errorMsg: "FLIGHT_NOT_FOUND" });
});

test("a mission journey that is not on the grid is made due now and pinned; another flight only gets the pin", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const mission = f.makeFlight("mission", { currentSystemID: P.B, missionJourney: { stage: "holding", status: "arrived" },
    nextTransitionAtMs: P.NOW + 60_000 });
  const plain = f.makeFlight("plain", { currentSystemID: P.B, nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const a = f.runtime.machines.materializeFlightNow("mission", P.NOW);
  assert.deepEqual([a.success, a.madeDue, a.flight], [true, true, mission]);
  assert.equal(mission.nextTransitionAtMs, P.NOW);
  assert.equal(f.runtime.machines.isFlightMaterializationPinned(mission, P.NOW), true);
  const b = f.runtime.machines.materializeFlightNow("plain", P.NOW);
  assert.deepEqual([b.success, b.madeDue], [true, false]);
  assert.equal(plain.nextTransitionAtMs, P.NOW + 60_000, "its own schedule is not moved");
  assert.equal(f.runtime.machines.isFlightMaterializationPinned(plain, P.NOW), true);
});

test("a pinned flight passes a spent per-tick batch limit; an unpinned one does not", { skip }, (t) => {
  const f = P.createPresenceWorld(t, { config: { livingUniverseMaterializationsPerTick: 1 } });
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  const make = (id) => {
    const flight = f.makeFlight(id, { phase: "docked", currentSystemID: P.B, currentNodeIndex: 1, ships: 1,
      nextTransitionAtMs: P.NOW + 1e9 });
    return flight;
  };
  const [a1, a2, pinned] = ["a1", "a2", "p"].map(make);
  f.install();
  // A first pass with nothing to place lets the player-entered sweep come and go.
  f.runtime.machines.runScheduledFlights(f.space, P.NOW);
  const later = P.NOW + 30_000;
  for (const flight of [a1, a2, pinned]) {
    flight.phase = "virtual_crossing";
    flight.virtualTravel = P.crossingTravel(f, flight, 33_000);
    flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
  }
  f.runtime._testing.resetMaterializationBudget();
  assert.equal(f.runtime.machines.materializeFlightNow("p", later).success, true);
  f.runtime.machines.runScheduledFlights(f.space, later);
  assert.equal(a1.materialized, true, "the first ordinary flight takes the batch");
  assert.equal(a2.materialized, false, "the second is over the batch limit");
  assert.equal(pinned.materialized, true, "the pinned flight passes it");
});

test("a pinned flight is still bound by the physical caps", { skip }, (t) => {
  const budget = require("../src/space/npc/npcPhysicalBudget");
  budget._testing.resetForTests({ limits: { global: 1, perSystem: 1 } });
  t.after(() => budget._testing.resetForTests());
  const f = P.createPresenceWorld(t);
  const full = f.makeFlight("full", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 1 });
  full.virtualTravel = P.crossingTravel(f, full, 3_000);
  const pinned = f.makeFlight("p", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1, ships: 2 });
  pinned.virtualTravel = P.crossingTravel(f, pinned, 3_000);
  f.install();
  budget.reserve({ reservationID: "x", ownerKind: "t", ownerID: "x", systemID: P.B, shipCount: 1, priority: 10 });
  f.runtime.machines.materializeFlightNow("p", P.NOW);
  assert.equal(f.runtime.machines.canMaterialize(pinned), false);
});
