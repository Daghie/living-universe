"use strict";
// B1 item h: a roaming group inside an observed system. CAMPING groups were always put on the grid
// at their gate; DWELLING (a system, no place in it) and TRANSIT (clearing and aligning at the
// departure gate) were virtualized. TRANSIT has a gate, so it is placed there; DWELLING has no
// position and stays virtual.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");
const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");

function roamingFixture(t, phase, gateID) {
  const f = P.createPresenceWorld(t, { config: { livingConflictEnabled: true, livingConflictRoamingEnabled: true } });
  const flight = f.makeFlight("roamers", { family: "pirate", currentSystemID: P.B, currentNodeIndex: 1,
    phase: "docked", roamingGroupID: "g1", nextTransitionAtMs: P.NOW });
  const roaming = kernel.createState({ seed: 7 });
  const { group } = kernel.upsertTaskGroup(roaming, { groupID: "g1", systemIDs: [P.B, P.C],
    memberFlightIDs: [flight.flightID], timing: { transit: 60_000 } }, P.NOW - 60_000);
  Object.assign(group, { phase, currentSystemID: P.B, currentGateID: gateID, routeCursor: 0, direction: 1,
    nextActionAtMs: P.NOW + 60_000 });
  const world = require("./helpers/livingWorld");
  world.installUniverse({ runtime: f.runtime, actors: f.actors, flights: f.flights, roamingConflict: roaming, nowMs: P.NOW });
  f.runtime._testing.setRouteDefinitionsForTest([f.route]);
  return { f, flight, group };
}

test("a roaming group clearing at its departure gate is on the grid there", { skip }, (t) => {
  const { f, flight } = roamingFixture(t, kernel.PHASE.TRANSIT, P.GATE_B_TO_C);
  f.runtime.machines.runScheduledFlights(f.space, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  const hull = f.entities.get(flight.entityIDs[0]);
  assert.ok(P.distance(hull.position, P.GATES[P.GATE_B_TO_C].position) < 30_000, "at the departure gate");
});

test("a roaming group that only dwells in the system has no place in it and stays virtual", { skip }, (t) => {
  const { f, flight } = roamingFixture(t, kernel.PHASE.DWELLING, "");
  f.runtime.machines.runScheduledFlights(f.space, P.NOW);
  assert.equal(flight.materialized, false);
  assert.equal(f.spawns.length, 0);
});
