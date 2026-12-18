"use strict";
// B1 item k: the small read/travel facade the pilot-logic agents call (no behaviour of its own):
// listFlightsInSystem, warpFlightTo, dockFlight, jumpFlightThroughGate, and the 'livingFlightArrived'
// event that fires where [LivingArrival] is logged.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

function physicalAt(t, position, extra = {}) {
  const f = P.createPresenceWorld(t, extra);
  const flight = f.makeFlight("pilots", { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  const hulls = P.placePhysical(f, flight, { phase: "gate_dwell", position, nextTransitionAtMs: P.NOW + 60_000 });
  return { f, flight, hulls };
}

test("listFlightsInSystem answers from the system index, virtual and physical alike", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const a = f.makeFlight("a", { currentSystemID: P.B }), b = f.makeFlight("b", { currentSystemID: P.A });
  f.install();
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  assert.deepEqual(f.runtime.pilots.listFlightsInSystem(P.B).map((flight) => flight.flightID), ["a"]);
  assert.deepEqual(f.runtime.pilots.listFlightsInSystem(P.A).map((flight) => flight.flightID), ["b"]);
  assert.deepEqual(f.runtime.pilots.listFlightsInSystem(P.C), []);
  assert.ok(a && b);
});

test("warpFlightTo plans a real align + warp to a point, landing the asked range off it", { skip }, (t) => {
  const { f, flight } = physicalAt(t, { x: 0, y: 0, z: 0 });
  const target = { itemID: 0, position: { x: 0, y: 5 * P.AU, z: 0 }, radius: 0 };
  const result = f.runtime.pilots.warpFlightTo(f.space, flight, target, 50_000, P.NOW);
  assert.equal(result.success, true);
  assert.equal(flight.phase, "aligning");
  assert.equal(flight.warpPlan.orders.length, 2);
  for (const order of flight.warpPlan.orders) {
    const off = P.distance(order.destinationPoint, target.position);
    assert.ok(off >= 30_000 && off <= 80_000, `lands ~50 km off the target (${off})`);
  }
});

test("warpFlightTo refuses a range outside 0..100 km and a flight that is not on a grid", { skip }, (t) => {
  const { f, flight } = physicalAt(t, { x: 0, y: 0, z: 0 });
  const target = { position: { x: 0, y: 5 * P.AU, z: 0 }, radius: 0 };
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, flight, target, 150_000, P.NOW).success, false);
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, flight, target, -1, P.NOW).success, false);
  const virtual = f.makeFlight("virtual", { phase: "virtual_crossing" });
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, virtual, target, 0, P.NOW).success, false);
});

test("dockFlight docks a flight that is at the station and refuses one that is far from it", { skip }, (t) => {
  const near = physicalAt(t, { x: 0, y: 1.5 * P.AU, z: 0 }, { atStation: true });
  const route = near.f.route;
  assert.equal(near.f.runtime.pilots.dockFlight(near.f.space, route, near.flight, P.STATION_C, P.NOW).success, true);
  assert.equal(near.flight.materialized, false);
  assert.equal(near.flight.phase, "docked");
  const far = physicalAt(t, { x: 0, y: 0, z: 0 }, { atStation: true });
  assert.equal(far.f.runtime.pilots.dockFlight(far.f.space, far.f.route, far.flight, P.STATION_C, P.NOW).success, false);
  assert.equal(far.flight.materialized, true);
});

test("jumpFlightThroughGate is on the facade", { skip }, (t) => {
  const { f, flight } = physicalAt(t, P.GATES[P.GATE_B_TO_C].position);
  assert.equal(f.runtime.pilots.jumpFlightThroughGate(f.space, f.route, flight, P.GATE_B_TO_C, "facade", P.NOW), true);
  assert.equal(flight.currentSystemID, P.C);
});

test("'livingFlightArrived' fires with the flight, system and where, once per [LivingArrival] line", { skip }, (t) => {
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const seen = [];
  const off = f.runtime.pilots.events.on("livingFlightArrived", (event) => seen.push(event));
  const flight = f.makeFlight("jumper", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].flight, flight);
  assert.equal(seen[0].systemID, P.B);
  assert.equal(seen[0].at, "gate");
  assert.equal(seen[0].reason, "jump-in");
  assert.equal(logs.filter((line) => line.includes("[LivingArrival]")).length, 1);
  off();
  const other = f.makeFlight("later", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.runtime._testing.resetMaterializationBudget();
  f.runtime.machines.tickVirtual(f.space, f.route, other, P.NOW);
  assert.equal(seen.length, 1, "unsubscribed");
});

test("a listener that throws cannot break the arrival", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.runtime.pilots.events.on("livingFlightArrived", () => { throw new Error("boom"); });
  const flight = f.makeFlight("jumper", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true);
});
