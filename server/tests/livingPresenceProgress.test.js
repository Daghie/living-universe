"use strict";
// B1 real presence, owner example 2 (29 Oct 2026): "you enter a system while a mining fleet is
// mid-warp to a belt: it is NOT at your gate; it lands at the belt seconds later". The same for
// every leg of a trip: a flight first seen by a player is placed where its leg's timing says it is.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

function crossingFlight(f, elapsedMs) {
  const flight = f.makeFlight("crossers", { phase: "virtual_crossing", currentSystemID: P.B, currentNodeIndex: 1 });
  flight.virtualTravel = P.crossingTravel(f, flight, elapsedMs);
  flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
  f.install();
  return flight;
}

test("a player enters mid-crossing: the hulls are in warp toward the OUTGOING gate, none at the incoming gate", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = crossingFlight(f, 11_500 + 8_000 + 4_000); // ingress and align done, 4 s into the warp
  const incoming = P.GATES[P.GATE_B_FROM_A], outgoing = P.GATES[P.GATE_B_TO_C];
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "warping_across_system");
  assert.equal(f.ingresses.length, 2, "one warp per hull");
  for (const ingress of f.ingresses) {
    assert.equal(ingress.options.targetEntityID, P.GATE_B_TO_C, "warping to the outgoing gate");
    assert.ok(P.distance(ingress.from, incoming.position) > 0.2 * P.AU, "not at the incoming gate");
    assert.ok(P.distance(ingress.from, outgoing.position) > 0.2 * P.AU, "not at the outgoing gate yet");
  }
  assert.equal(f.jumpIns.length, 0, "no jump-in: it jumped minutes ago");
});

test("the warp it is placed in takes as long as the leg had left", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = crossingFlight(f, 11_500 + 8_000 + 4_000);
  const fitted = require("../src/space/npc/governance/fittedShipProfile");
  const npcData = require("../src/space/npc/npcData");
  const profile = fitted.resolveActorFittedProfile(f.actors[0], { npcData });
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  const left = P.distance(f.ingresses[0].from, P.GATES[P.GATE_B_TO_C].position);
  const wantMs = P.crossingTravel(f, flight, 0).warpMs - 4_000;
  assert.ok(Math.abs(fitted.estimateWarpDurationMs(left, profile) - wantMs) < 1_000,
    `warp model for the remaining ${left} m = ${fitted.estimateWarpDurationMs(left, profile)} ms, wanted ${wantMs}`);
});

test("a flight still at the incoming gate (ingress) is placed there, jump-in style, not in warp", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = crossingFlight(f, 4_000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(f.jumpIns.length, 1);
  assert.equal(f.jumpIns[0].gateID, P.GATE_B_FROM_A);
  assert.equal(f.ingresses.length, 0);
});

test("a flight whose warp is over is landed at the outgoing gate, waiting to jump", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const tr = P.crossingTravel(f, { }, 0);
  const flight = crossingFlight(f, tr.totalMs - 5_000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "gate_dwell");
  const hull = f.entities.get(flight.entityIDs[0]);
  assert.ok(P.distance(hull.position, P.GATES[P.GATE_B_TO_C].position) < 100_000, "at the outgoing gate");
  assert.ok(P.distance(hull.position, P.GATES[P.GATE_B_FROM_A].position) > 0.2 * P.AU);
});

test("each materialization logs one [LivingArrival] line with where and why", { skip }, (t) => {
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const flight = crossingFlight(f, 11_500 + 8_000 + 4_000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  const lines = logs.filter((line) => line.includes("[LivingArrival]"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /flight=crossers system=30001045 at=warp reason=observed/);
});

const STATION_B = 60009002, BELT = 40009001;

function dutyFixture(t, phase, elapsedMs, extra = {}) {
  const f = P.createPresenceWorld(t);
  const station = { itemID: STATION_B, kind: "station", radius: 20_000, position: { x: 0, y: 3 * P.AU, z: 0 }, direction: { x: 0, y: 1, z: 0 } };
  const belt = { itemID: BELT, kind: "asteroidBelt", radius: 50_000, position: { x: 0, y: 0, z: 40 * P.AU }, direction: { x: 0, y: 0, z: 1 } };
  f.scene.staticEntities.push(station, belt);
  f.route.kind = "duty"; f.route.systemID = P.B; f.route.systemIDs = [P.B]; f.route.endpointStationIDs = [STATION_B, STATION_B];
  f.route.station = station; f.route.dutyAnchorID = BELT; delete f.route.edges;
  const flight = f.makeFlight("miners", { family: "miner", phase, currentSystemID: P.B, currentNodeIndex: 0,
    homeStationID: STATION_B, homeSystemID: P.B, miningManifest: { beltID: BELT, startedAtMs: 1, ore: [] }, ...extra });
  const fitted = require("../src/space/npc/governance/fittedShipProfile");
  const profile = fitted.resolveActorFittedProfile(f.actors[0], { npcData: require("../src/space/npc/npcData") });
  const distanceMeters = P.distance(belt.position, station.position);
  const warpMs = Math.ceil(fitted.estimateWarpDurationMs(distanceMeters, profile));
  const alignMs = 8_000, destinationDwellMs = 8_000;
  const totalMs = alignMs + warpMs + destinationDwellMs;
  flight.virtualTravel = { phase, startedAtMs: P.NOW - elapsedMs, arrivesAtMs: P.NOW - elapsedMs + totalMs,
    durationMs: totalMs, baseDurationMs: totalMs, totalMs, poweredUndockMs: 0, ingressMs: 0, alignMs, warpMs,
    destinationDwellMs, distanceMeters };
  flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
  f.install();
  return { f, flight, station, belt, warpMs };
}

test("a mining wing heading home from its belt is first seen mid-warp: it is on the line, warping to its station", { skip }, (t) => {
  const { f, flight, belt, station } = dutyFixture(t, "virtual_duty_return", 8_000 + 5_000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "returning_to_station");
  assert.equal(f.ingresses.length, 2);
  for (const ingress of f.ingresses) {
    assert.equal(ingress.options.targetEntityID, STATION_B);
    assert.ok(P.distance(ingress.from, belt.position) > 0.5 * P.AU, "left the belt behind");
    assert.ok(P.distance(ingress.from, station.position) > 0.5 * P.AU, "not home yet");
  }
});

test("a mining wing still at its belt (align) is put there and warps home from there", { skip }, (t) => {
  const { f, flight, belt } = dutyFixture(t, "virtual_duty_return", 3_000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  const hull = f.entities.get(flight.entityIDs[0]);
  assert.ok(P.distance(hull.position, belt.position) < 100_000, "at the belt");
});

test("a flight on its way to the station of the system it just entered is in warp toward the station, not at the gate", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const station = { itemID: STATION_B, kind: "station", radius: 20_000, position: { x: 0, y: 30 * P.AU, z: 0 }, direction: { x: 0, y: 1, z: 0 } };
  f.scene.staticEntities.push(station);
  f.route.systemIDs = [P.A, P.B]; f.route.endpointStationIDs = [P.STATION_A, STATION_B];
  f.route.edges = [f.route.edges[0]];
  const flight = f.makeFlight("arrivers", { phase: "virtual_station_approach", currentSystemID: P.B, currentNodeIndex: 1 });
  const fitted = require("../src/space/npc/governance/fittedShipProfile");
  const profile = fitted.resolveActorFittedProfile(f.actors[0], { npcData: require("../src/space/npc/npcData") });
  const distanceMeters = P.distance(P.GATES[P.GATE_B_FROM_A].position, station.position);
  const warpMs = Math.ceil(fitted.estimateWarpDurationMs(distanceMeters, profile));
  const ingressMs = 11_500, alignMs = 8_000, destinationDwellMs = 8_000;
  const totalMs = ingressMs + alignMs + warpMs + destinationDwellMs;
  flight.virtualTravel = { phase: flight.phase, startedAtMs: P.NOW - (ingressMs + alignMs + 4_000), arrivesAtMs: P.NOW + totalMs - (ingressMs + alignMs + 4_000),
    durationMs: totalMs, baseDurationMs: totalMs, totalMs, poweredUndockMs: 0, ingressMs, alignMs, warpMs, destinationDwellMs, distanceMeters };
  flight.nextTransitionAtMs = flight.virtualTravel.arrivesAtMs;
  f.install();
  const tickRoute = f.route;
  f.runtime.machines.tickVirtual(f.space, tickRoute, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "warping_to_station");
  for (const ingress of f.ingresses) {
    assert.equal(ingress.options.targetEntityID, STATION_B);
    assert.ok(P.distance(ingress.from, P.GATES[P.GATE_B_FROM_A].position) > 0.2 * P.AU, "not at the incoming gate");
  }
});

test("a mission leg's spawn origin follows the leg clock: start while aligning, on the line mid-warp, the start again once the leg is overdue", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("mission", { currentSystemID: P.B, currentNodeIndex: 1 });
  const state = f.install();
  const ports = f.runtime.createExternalTravelPorts({ getState: () => state, mark() {} });
  const origin = { itemID: P.GATE_B_FROM_A, kind: "stargate", position: P.GATES[P.GATE_B_FROM_A].position, radius: 15_000 };
  const target = { itemID: P.GATE_B_TO_C, kind: "stargate", position: P.GATES[P.GATE_B_TO_C].position, radius: 15_000 };
  const total = ports.estimate(flight, origin, target);
  const at = (elapsedMs) => ports.progressOrigin({}, flight, origin, target, P.NOW - elapsedMs, total, P.NOW);
  assert.equal(at(3_000), origin, "still aligning at the start");
  const mid = at(11_500 + 8_000 + 4_000);
  assert.equal(mid.midWarp, true);
  assert.ok(P.distance(mid.position, origin.position) > 0.2 * P.AU && P.distance(mid.position, target.position) > 0.2 * P.AU);
  assert.equal(at(total + 5_000), origin, "an overdue leg is flown from its start, as before");
});

test("a player who arrives late (cloak already over) breaks the cloak with reason arrived-late, not gateTravel", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = crossingFlight(f, 4_500);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(f.jumpIns.length, 1);
  assert.equal(f.jumpIns[0].cloakMs, 0, "the cloak was already over");
  assert.ok(f.breaks.length >= 1, "the cloak is broken at once");
  for (const b of f.breaks) assert.equal(b.reason, "arrived-late");
});
