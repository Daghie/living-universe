"use strict";
// B1 real presence, owner example 1 (29 Oct 2026): a Wreathe jumps, the player jumps 1 s later and
// finds it ~12 km off the gate on the other side. Here: a flight that jumps INTO a system with a
// player is put on the grid at once, off the incoming gate, cloaked for ~3 s, and then carries
// on with its route (align + warp) from there.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

function liveHulls(f, flight) {
  return flight.entityIDs.map((id) => f.entities.get(id)).filter(Boolean);
}

test("a flight that jumps into an observed system is on the grid 12 km off the incoming gate on the next pass", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("wreathes", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.currentSystemID, P.B, "it jumped");
  assert.equal(flight.materialized, true, `hulls are real at once: ${flight.lastError}`);
  assert.equal(flight.phase, "gate_arrival");
  const gate = P.GATES[P.GATE_B_FROM_A];
  for (const hull of liveHulls(f, flight)) {
    const off = P.distance(hull.position, gate.position);
    assert.ok(off >= 11_000 && off <= 40_000, `off the incoming gate by ${off} m`);
  }
  assert.equal(f.ingresses.length, 0, "jump-in is not a 2-3 AU warp ingress");
});

test("the jump-in holds ~3 s under the cloak, then aligns toward the outgoing gate from there", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("wreathes", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  const hulls = liveHulls(f, flight);
  const cloaked = hulls.every((hull) => Number(hull.jumpCloakUntilMs || hull.cloakedUntilMs || 0) >= P.NOW + 2_000);
  assert.equal(cloaked, true, "every hull carries the jump cloak");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 2_500 && flight.nextTransitionAtMs <= P.NOW + 5_000,
    `the cloak holds it ${flight.nextTransitionAtMs - P.NOW} ms`);
  for (const hull of hulls) { hull.mode = "STOP"; delete hull.sessionlessWarpIngress; }
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 1_000);
  assert.equal(flight.phase, "gate_arrival", "still cloaked at +1 s");
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 5_000);
  assert.equal(flight.phase, "aligning", "after the cloak it plans its warp");
  assert.equal(flight.warpPlan.targetEntityID, P.GATE_B_TO_C, "toward the outgoing gate");
  assert.equal(flight.warpPlan.finalPhase, "warping_across_system");
});

test("a flight jumping into a system with no player stays virtual", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.scene.sessions.clear();
  const flight = f.makeFlight("wreathes", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.currentSystemID, P.B);
  assert.equal(flight.materialized, false);
  assert.equal(f.spawns.length, 0);
});

// Item j: the jump-in is readable while it lasts (memory only), and a flight can leave through any
// gate of its grid -- including the one it arrived by, which sends it back where it came from.
test("a jumped-in flight carries a readable, memory-only gateArrival until it plans its warp", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("wreathes", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.gateArrival.gateID, P.GATE_B_FROM_A);
  assert.equal(flight.gateArrival.fromSystemID, P.A);
  assert.equal(flight.gateArrival.arrivedAtMs, P.NOW);
  assert.ok(flight.gateArrival.cloakUntilMs >= P.NOW + 2_000);
  assert.equal(JSON.stringify(flight).includes("gateArrival"), false, "never written to the saved row");
  for (const hull of liveHulls(f, flight)) { hull.mode = "STOP"; delete hull.sessionlessWarpIngress; }
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 5_000);
  assert.equal(flight.phase, "aligning");
  assert.equal(flight.gateArrival, undefined, "gone once the cloak is over and the flight acts");
});

function seatedAtGate(t, gateID) {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("jumpers", { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  P.placePhysical(f, flight, { phase: "gate_dwell", position: P.GATES[gateID].position, nextTransitionAtMs: P.NOW + 60_000 });
  return { f, flight };
}

test("jumpFlightThroughGate through the outgoing gate carries on along the route", { skip }, (t) => {
  const { f, flight } = seatedAtGate(t, P.GATE_B_TO_C);
  assert.equal(f.runtime.machines.jumpFlightThroughGate(f.space, f.route, flight, P.GATE_B_TO_C, "test", P.NOW), true);
  assert.equal(flight.currentSystemID, P.C);
  assert.equal(flight.direction, 1);
  assert.equal(flight.materialized, false);
  assert.deepEqual(flight.entityIDs, [], "the hulls have left the grid");
});

test("jumpFlightThroughGate through the arrival gate sends the flight back to the system it came from", { skip }, (t) => {
  const { f, flight } = seatedAtGate(t, P.GATE_B_FROM_A);
  assert.equal(f.runtime.machines.jumpFlightThroughGate(f.space, f.route, flight, P.GATE_B_FROM_A, "test", P.NOW), true);
  assert.equal(flight.currentSystemID, P.A);
  assert.equal(flight.currentNodeIndex, 0);
  assert.equal(flight.direction, -1, "it now travels the route the other way");
  assert.equal(flight.materialized, false);
});

test("jumpFlightThroughGate refuses a gate that is neither of its neighbours", { skip }, (t) => {
  const { f, flight } = seatedAtGate(t, P.GATE_B_TO_C);
  f.scene.staticEntities.push({ itemID: 777, kind: "stargate", destinationSolarSystemID: 30009999, radius: 15_000, position: { x: 0, y: 0, z: 0 } });
  assert.equal(f.runtime.machines.jumpFlightThroughGate(f.space, f.route, flight, 777, "test", P.NOW), false);
  assert.equal(flight.currentSystemID, P.B);
  assert.equal(flight.materialized, true);
});

test("gateArrival is a side map: setting and clearing it writes no LU row and changes no saved field", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("wreathes", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  const state = f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.ok(flight.gateArrival);
  assert.equal(Object.keys(flight).includes("gateArrival"), false);
  const policy = f.runtime.presence.policy;
  f.runtime.persistence.checkpoint(P.NOW + 10);
  const writesBefore = f.stateWrites.length;
  assert.ok(writesBefore > 0, "the checkpoint does write the dirty jump-in rows");
  const snapshot = JSON.stringify(state.flights);
  policy.setGateArrival(flight.flightID, { gateID: 1, fromSystemID: 2, arrivedAtMs: 3, cloakUntilMs: 4 });
  assert.equal(flight.gateArrival.gateID, 1);
  policy.clearGateArrival(flight.flightID);
  assert.equal(flight.gateArrival, undefined);
  assert.equal(JSON.stringify(state.flights), snapshot, "the saved rows are byte-identical");
  f.runtime.persistence.checkpoint(P.NOW + 20);
  assert.equal(f.stateWrites.length, writesBefore, "setting and clearing it writes 0 LU rows");
  assert.equal(policy.sizes().gateArrivals, 0);
});

test("a retired flight's runtime-only presence state is dropped with it", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("gone", { phase: "virtual_departure", nextTransitionAtMs: P.NOW - 1 });
  const state = f.install();
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  const policy = f.runtime.presence.policy;
  assert.equal(policy.sizes().gateArrivals, 1);
  assert.ok(policy.sizes().jumpedIn >= 1);
  f.runtime.machines.cleanupPhysicalFlight(flight);
  delete state.flights.gone;
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 1_000);
  const sizes = policy.sizes();
  assert.deepEqual([sizes.gateArrivals, sizes.jumpedIn, sizes.holds, sizes.retryAt], [0, 0, 0, 0]);
});
