"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");

function fixture({ empire = false, saved = null } = {}) {
  const freightOwner = empire ? forSpecialty(500001, "industry") : owners.EMPLOYERS.find(row => row.pirate);
  const guardOwner = empire ? forSpecialty(500001, "escort") : freightOwner;
  const state = saved || { actors: {}, flights: {}, corporateTerritories: { corporations: [] } };
  const job = { jobID: "shipment", status: "in_transit", quantity: 10, sourceSystemID: 2, sourceStationID: 200 };
  const graph = new Map([[1, [2, 3]], [2, [1, 4]], [3, [1, 5]], [4, [2]], [5, [3]]]);
  const route = { routeID: "haul", kind: "network", systemIDs: [2, 4], endpointStationIDs: [200, 400] };
  function pathTo(a, b) {
    const queue = [[a]], seen = new Set([a]);
    for (const row of queue) { if (row.at(-1) === b) return row;
      for (const id of graph.get(row.at(-1)) || []) if (!seen.has(id)) { seen.add(id); queue.push([...row, id]); } }
    return null;
  }
  const anchor = id => ({ itemID: id, kind: "station", position: { x: 0, y: 0, z: 0 } });
  const journeys = createMissionJourneys({ getFlight: id => state.flights[id],
    getRoute: f => f === "haul" ? route : { systemIDs: [1, 2, 3, 4, 5] },
    getAnchor: (_s, id) => anchor(id), getHomeAnchor: f => anchor(f.homeSystemID * 100),
    getOrigin: f => anchor(f.currentSystemID * 100), getSpaceRuntime: () => ({}), getPath: pathTo,
    getGate: (a, b) => graph.get(a)?.includes(b) ? anchor(a * 10 + b) : null,
    validatePath: () => true, pinned: () => false, capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {},
    cleanup() {}, resume() {}, observed: () => false, estimate: () => 1, transitMs: () => 1 });
  function add(id, escort = true, systemID = 1, force = 20) {
    const owner = escort ? guardOwner : freightOwner;
    const role = escort ? "escort" : "hauler";
    const f = state.flights[id] = { flightID: id, family: escort ? empire ? "escort" : "convoy" : "hauler",
      roleSequence: [role], actorIDs: [id], homeCorporationID: owner.corporationID, homeFactionID: owner.factionID,
      operationalBaseStationID: systemID * 100, homeSystemID: systemID, homeNodeIndex: 0,
      currentSystemID: systemID, currentNodeIndex: 0, phase: "docked", direction: 1,
      routeID: escort ? "guard" : "haul", force, ...(escort ? {} : { freightJobID: job.jobID }) };
    state.actors[id] = { actorID: id, corporationID: owner.corporationID, factionID: owner.factionID, role };
    let corporation = state.corporateTerritories.corporations.find(c => c.corporationID === owner.corporationID);
    if (!corporation) { corporation = { corporationID: owner.corporationID, bases: [] }; state.corporateTerritories.corporations.push(corporation); }
    corporation.bases.push({ stationID: systemID * 100, systemID, operatingSystemIDs: [1, 2, 3, 4, 5] });
    return f;
  }
  const d = { state: () => state, actors: f => f.actorIDs.map(id => state.actors[id]), mark() {}, journeys,
    route: () => route, routeSystems: () => route.systemIDs,
    dockedStation: f => f.phase === "docked" ? route.endpointStationIDs[f.currentNodeIndex ? 1 : 0] : 0,
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 100 }),
    available: f => !f.grounded, power: f => f.force, prepare: f => f.phase === "docked" && !f.unprepared,
    system: () => ({ security: 0.3 }), freightJob: id => id === job.jobID ? job : null,
    hasFreightWork: f => f.freightJobID === job.jobID && job.status === "in_transit",
    freightRisk: f => f.freightJobID === job.jobID && job.status === "in_transit" ? {
      ...job, valueISK: 100, riskBand: "lowsec" } : null };
  const p = createProtection(d);
  const arrive = f => { for (let i = 0; i < 40 && f.missionJourney?.status !== "arrived"; i++) {
    journeys.tick({}, f, f.nextTransitionAtMs); } assert.equal(f.missionJourney.status, "arrived"); };
  return { state, job, add, d, p, arrive, journeys };
}

test("loaded lowsec freight waits indefinitely and uses the nearest same-faction escort", () => {
  const { add, p, state, arrive } = fixture();
  const f = add("haul", false, 2), far = add("far", true, 3), near = add("near");
  assert.equal(p.hold(f, 1000), true, "the departure holds before the first dispatch sweep");
  assert.equal(f.lastTransitionReason, "waiting-for-escort");
  p.tick(1001); assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID]);
  assert.equal(far.missionJourney, undefined);
  assert.equal(p.hold(f, 1002), true);
  arrive(near); assert.equal(p.hold(f, 1003), false);
  p.tick(1001 + POLICY.maxAssignmentMs * 4);
  assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID], "the shipment has no assignment timeout");
  assert.equal(state.actors.haul.corporationID, f.homeCorporationID);
});

test("a called escort lost on the way is replaced by the next nearest free wing", () => {
  const { add, p, arrive } = fixture();
  const f = add("haul", false, 2), near = add("near"), far = add("far", true, 3);
  p.tick(1000); near.grounded = true;
  p.tick(11000); assert.deepEqual(f.securityAssignment.flightIDs, [far.flightID]);
  assert.equal(near.missionJourney.pending.returning, true);
  assert.equal(p.hold(f, 11001), true); arrive(far); assert.equal(p.hold(f, 11002), false);
});

test("one surviving escort keeps its trip and each mid-trip loss calls just the next free reserve", () => {
  const { add, p, arrive } = fixture();
  const f = add("haul", false, 2), first = add("a", true, 1, 8), second = add("b", true, 3, 8);
  const spare = add("c", true, 5, 20);
  p.tick(1000); assert.deepEqual(f.securityAssignment.flightIDs, [first.flightID]);
  assert.equal(second.missionJourney, undefined); assert.equal(spare.missionJourney, undefined);
  arrive(first); f.phase = "virtual_transit"; p.tick(1001);
  assert.deepEqual(f.securityAssignment.flightIDs, [first.flightID], "healthy cover never calls a second wing");
  first.grounded = true; p.tick(1001);
  assert.deepEqual(f.securityAssignment.flightIDs, [second.flightID]);
  assert.equal(spare.missionJourney, undefined); arrive(second);
  assert.equal(second.missionJourney.pending, undefined);
  assert.equal(p.hold(f, 1002), false);
  f.currentSystemID = 4; second.grounded = true; p.tick(1003);
  assert.deepEqual(f.securityAssignment.flightIDs, [spare.flightID]);
  assert.equal(p.hold(f, 1004), true);
  arrive(spare); assert.equal(p.hold(f, 1005), false);
});

test("no free escort keeps one shipment waiting across restart until a wing becomes free", () => {
  const { add, p, state } = fixture();
  const f = add("haul", false, 2), guard = add("guard"); guard.grounded = true;
  p.tick(1000); assert.equal(p.hold(f, 1001), true);
  const trip = structuredClone(f.shipmentEscort);
  for (let i = 0; i < 100; i++) { p.tick(1001 + i * 60000); assert.equal(p.hold(f, 1002 + i * 60000), true); }
  assert.deepEqual(f.shipmentEscort, trip); assert.equal(f.freightJobID, "shipment");
  assert.equal(Object.keys(state.flights).length, 2);
  const restored = fixture({ saved: JSON.parse(JSON.stringify(state)) });
  const restoredHaul = restored.state.flights.haul;
  assert.equal(restored.p.hold(restoredHaul, 7_000_000), true);
  restored.state.flights.guard.grounded = false; restored.p.tick(7_000_001);
  restored.arrive(restored.state.flights.guard);
  assert.equal(restored.p.hold(restoredHaul, 7_000_002), false);
  assert.deepEqual(restoredHaul.shipmentEscort, trip);
});

test("one weak escort arriving in the hauler's system is enough and the other wings stay home", () => {
  const { add, p } = fixture();
  const f = add("haul", false, 2), first = add("a", true, 1, 0.99);
  const second = add("b", true, 3, 4), third = add("c", true, 5, 4);
  p.tick(1000); assert.deepEqual(f.securityAssignment.flightIDs, [first.flightID]);
  assert.equal(second.missionJourney, undefined); assert.equal(third.missionJourney, undefined);
  first.currentSystemID = 2;
  assert.equal(p.hold(f, 1001), false, "arrival has no cargo power target or gate-anchor wait");
  assert.equal(f.securityStatus, "protection-on-station");
  assert.equal(Object.hasOwn(f.shipmentEscort, "requiredPower"), false);
});

test("the escort survives delivery, follows the empty return and releases only at its end", () => {
  const { add, p, arrive, job } = fixture();
  const f = add("haul", false, 2), guard = add("guard");
  p.tick(1000); arrive(guard); f.phase = "virtual_transit";
  p.tick(1001); f.currentSystemID = 4; f.currentNodeIndex = 1; f.phase = "docked";
  job.status = "delivery_pending";
  p.release(f, 1002, "operation-docked");
  p.tick(1002); assert.ok(f.securityAssignment);
  job.status = "delivered"; f.freightJobID = null;
  p.tick(1003); assert.equal(f.shipmentEscort.returning, true); assert.ok(f.securityAssignment);
  assert.equal(guard.missionJourney.pending.destination.systemID, 4);
  guard.currentSystemID = 4; assert.equal(p.hold(f, 1004), false);
  f.phase = "virtual_transit"; p.tick(1005);
  f.currentSystemID = 2; f.currentNodeIndex = 0; f.phase = "docked";
  p.arrival(f, 1006);
  assert.equal(f.shipmentEscort, undefined); assert.equal(f.securityAssignment, null);
  assert.equal(guard.missionJourney.pending.returning, true);
});

test("fallback keeps its escort until an aborted trip reaches the safe dock", () => {
  const { add, p, job, arrive } = fixture();
  const f = add("haul", false, 2), guard = add("guard"); p.tick(1000); arrive(guard);
  f.phase = "virtual_transit"; p.tick(1001);
  p.release(f, 1002, "capsuleer-crew-timeout"); assert.ok(f.securityAssignment);
  job.status = "cancelled"; f.freightJobID = null; f.currentSystemID = 4;
  p.tick(1003); assert.ok(f.securityAssignment);
  f.phase = "docked"; f.currentNodeIndex = 1; p.arrival(f, 1004);
  assert.equal(f.shipmentEscort, undefined); assert.equal(f.securityAssignment, null);
});

test("empire lowsec freight waits for an empire escort with the same trip lifetime", () => {
  const { add, p, arrive } = fixture({ empire: true });
  const f = add("haul", false, 2), guard = add("guard");
  assert.equal(p.hold(f, 1000), true); p.tick(1001); arrive(guard);
  assert.equal(p.hold(f, 1002), false);
  p.tick(1001 + POLICY.maxAssignmentMs * 3); assert.ok(f.securityAssignment);
});

test("foreign faction escorts cannot free a waiting hauler", () => {
  const { add, p, state } = fixture();
  const f = add("haul", false, 2), foreign = add("foreign");
  state.actors.foreign.factionID = 500001;
  p.tick(1000); assert.equal(f.securityAssignment, undefined);
  assert.equal(foreign.missionJourney, undefined); assert.equal(p.hold(f, 1001), true);
});

test("pirate freight wholly inside the plan's home claim departs without requesting escorts", () => {
  const { add, p, state } = fixture();
  const f = add("haul", false, 2), guard = add("guard");
  const corp = state.corporateTerritories.corporations.find(c => c.corporationID === f.homeCorporationID);
  corp.pirateTerritory = { claimedSystemIDs: [2, 4], huntingSystemIDs: [1, 3, 5] };
  p.tick(1000);
  assert.equal(p.hold(f, 1001), false);
  assert.equal(f.shipmentEscort, undefined);
  assert.equal(f.securityAssignment, undefined);
  assert.equal(guard.missionJourney, undefined);
  // A claimed destination cannot exempt a route that passes through hunting ground.
  corp.pirateTerritory.claimedSystemIDs = [2, 3];
  p.tick(1002);
  assert.ok(f.shipmentEscort);
  assert.ok(f.securityAssignment);
});

test("highsec valuable cargo retains optional protection and zero-value lowsec cargo still waits", () => {
  const { add, p, d } = fixture();
  const f = add("haul", false, 2);
  d.freightRisk = () => ({ valueISK: 2_000_000_000, riskBand: "highsec" });
  p.tick(1000); assert.equal(p.hold(f, 1001), false); assert.equal(f.shipmentEscort, undefined);
  d.freightRisk = () => ({ valueISK: 0, riskBand: "lowsec" });
  p.tick(1002); assert.equal(p.hold(f, 1003), true); assert.ok(f.shipmentEscort);
});

test("shipment escort reserves can leave their base area while security responses keep that area", () => {
  const { add, p, state, arrive } = fixture();
  const f = add("haul", false, 2), guard = add("guard");
  const corporation = state.corporateTerritories.corporations.find(c => c.corporationID === guard.homeCorporationID);
  corporation.bases.find(b => b.stationID === guard.operationalBaseStationID).operatingSystemIDs = [1];
  p.tick(1000);
  assert.deepEqual(f.securityAssignment.flightIDs, [guard.flightID]);
  assert.equal(guard.missionJourney.kind, "shipment_escort");
  arrive(guard); assert.equal(p.hold(f, 1001), false);
  const target = { systemID: 2, anchorID: 200 };
  assert.equal(p.eligible(guard, f, target, [], 1001, "security_response"), false);
});

test("closing a waiting shipment also releases protection when the client has no surviving hauling crew", () => {
  const { add, p, state, job } = fixture();
  const f = add("haul", false, 2), guard = add("guard"); p.tick(1000);
  state.actors.haul.role = "capsuleer"; job.status = "lost"; f.freightJobID = null;
  p.tick(1001);
  assert.equal(f.shipmentEscort, undefined); assert.equal(f.securityAssignment, null);
  assert.equal(guard.missionJourney.pending.returning, true);
});

test("even the richest shipment with a reported threat calls one escort wing", () => {
  const { add, p, d } = fixture();
  const f = add("haul", false, 2), near = add("near", true, 1, 0.99), far = add("far", true, 5, 20);
  d.freightRisk = () => ({ valueISK: 20_000_000_000, riskBand: "lowsec" });
  p.report(f, { id: "danger", source: "distress", systemID: 2, strength: 100 }, 1000);
  p.tick(1001);
  assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID]);
  assert.equal(far.missionJourney, undefined);
  near.currentSystemID = 2; assert.equal(p.hold(f, 1002), false);
  assert.equal(f.securityStatus, "protection-on-station");
  assert.equal(Object.hasOwn(f.shipmentEscort, "requiredPower"), false);
});

for (const empire of [false, true]) test(`${empire ? "empire" : "pirate"} shipment refuses local police and calls a distant escort`, () => {
  const { add, p, state } = fixture({ empire });
  const f = add("haul", false, 2), police = add("police", true, 2), far = add("far", true, 5, 0.99);
  police.family = "police"; police.roleSequence = ["police"]; state.actors.police.role = "police";
  // Legacy corporate police have the old general-guard mandate, even in an empire.
  police.homeCorporationID = f.homeCorporationID;
  state.actors.police.corporationID = f.homeCorporationID;
  assert.equal(p.eligible(police, f, { systemID: 2, anchorID: 200 }, [], 1000), false);
  p.tick(1000);
  assert.deepEqual(f.securityAssignment.flightIDs, [far.flightID]);
  assert.equal(police.missionJourney, undefined);
  assert.equal(far.missionJourney.kind, "shipment_escort");
  assert.equal(p.hold(f, 1001), true);
  // Losing the only escort cannot turn the local police into a replacement.
  far.grounded = true; p.tick(1002);
  assert.equal(f.securityAssignment, null); assert.equal(police.missionJourney, undefined);
  assert.equal(p.hold(f, 1003), true); assert.equal(f.lastTransitionReason, "waiting-for-escort");
});

test("optional highsec cargo calls at most one weak escort and never local police", () => {
  const { add, p, d, state } = fixture();
  const f = add("haul", false, 2), police = add("police", true, 2);
  police.family = "police"; police.roleSequence = ["police"]; state.actors.police.role = "police";
  d.freightRisk = () => ({ valueISK: 20_000_000_000, riskBand: "highsec" });
  p.tick(1000);
  assert.equal(f.securityAssignment, undefined); assert.equal(police.missionJourney, undefined);
  assert.equal(p.hold(f, 1001), false, "cargo protection remains optional with only police free");
  const near = add("near", true, 1, 0.99), far = add("far", true, 5, 20);
  p.tick(1002); assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID]);
  assert.equal(far.missionJourney, undefined); assert.equal(police.missionJourney, undefined);
  near.currentSystemID = 2; near.missionJourney.status = "arrived";
  assert.equal(p.hold(f, 1003), false); p.tick(1004);
  assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID]);
  assert.equal(f.securityStatus, "protection-on-station");
});

test("a reported home threat still holds a pirate hauler and calls its existing police response", () => {
  const { add, p, state, arrive } = fixture();
  const f = add("haul", false, 2), a = add("a", true, 2, 4), b = add("b", true, 2, 4);
  for (const g of [a, b]) { g.family = "police"; g.roleSequence = ["police"]; state.actors[g.flightID].role = "police"; }
  const corp = state.corporateTerritories.corporations.find(c => c.corporationID === f.homeCorporationID);
  corp.pirateTerritory = { claimedSystemIDs: [2, 4] };
  p.report(f, { id: "home-threat", source: "distress", systemID: 2, strength: 6 }, 1000);
  assert.equal(p.hold(f, 1001), true); assert.equal(f.shipmentEscort, undefined);
  assert.equal(f.securityStatus, "waiting-for-capable-protection");
  p.tick(1002); assert.deepEqual(f.securityAssignment.flightIDs, [a.flightID, b.flightID]);
  assert.equal(f.securityAssignment.preventive, false);
  arrive(a); assert.equal(p.hold(f, 1003), true, "the reported force still requires every response wing");
  arrive(b); assert.equal(p.hold(f, 1004), false);
});

test("restoring an old multi-wing shipment returns police and extra escorts and removes its power target", () => {
  const { add, p, state, journeys } = fixture();
  const f = add("haul", false, 2), near = add("near", true, 1, 0.99), far = add("far", true, 5), police = add("police", true, 2);
  police.family = "police"; police.roleSequence = ["police"]; state.actors.police.role = "police";
  p.hold(f, 1000); f.shipmentEscort.requiredPower = 36;
  const ownerID = "protection:old";
  for (const guard of [police, near, far]) assert.equal(journeys.assign(guard.flightID,
    { ownerID, kind: "shipment_escort", destination: { systemID: 2, anchorID: 200 } }, 1000).success, true);
  f.securityAssignment = { ownerID, kind: "traffic_escort", flightIDs: [police.flightID, near.flightID, far.flightID],
    preventive: true, startedAtMs: 1000, startedSystemID: 2, coveredPower: 40.99 };
  p.tick(1001);
  assert.deepEqual(f.securityAssignment.flightIDs, [near.flightID]);
  assert.equal(police.missionJourney.pending.returning, true);
  assert.equal(far.missionJourney.pending.returning, true);
  assert.equal(Object.hasOwn(f.shipmentEscort, "requiredPower"), false);
  near.currentSystemID = 2; assert.equal(p.hold(f, 1002), false);
});

test("live distress at pirate home still uses police security_response with its original strength check", () => {
  const { add, p, state, d, arrive } = fixture();
  const f = add("haul", false, 2), guard = add("police", true, 2, 4), enemy = add("enemy", true, 2, 6);
  guard.family = "police"; guard.roleSequence = ["police"]; state.actors.police.role = "police";
  enemy.materialized = true; enemy.homeCorporationID = 2;
  // Blood Raiders: since 02 Nov 2026 an Angel guard refuses a friendly Serpentis attacker (owner rule).
  state.actors.enemy.corporationID = 2; state.actors.enemy.factionID = 500012;
  d.getCorporationAffiliation = id => ({ factionID: id === 2 ? 500012 : f.homeFactionID });
  const corp = state.corporateTerritories.corporations.find(c => c.corporationID === f.homeCorporationID);
  corp.pirateTerritory = { claimedSystemIDs: [2, 4] };
  const encounter = { encounterID: "home-live", defenderFlightID: f.flightID,
    attackerFlightID: enemy.flightID, distressBeaconActive: true };
  const target = { systemID: 2, anchorID: 200 };
  assert.equal(p.response(encounter, target, 1000), null, "an undersized response is still refused");
  assert.equal(p.hold(f, 1001), true); assert.equal(f.shipmentEscort, undefined);
  guard.force = 10;
  assert.equal(p.response(encounter, target, 1002), guard);
  assert.equal(guard.missionJourney.kind, "security_response");
  arrive(guard); assert.equal(p.canJoinResponse(encounter, guard, 1003), true);
  guard.force = 4; assert.equal(p.canJoinResponse(encounter, guard, 1004), false);
});

test("a specialist shipment reserve with non-escort crew cannot be borrowed", () => {
  const { add, p, state } = fixture({ empire: true });
  const f = add("haul", false, 2), wrongCrew = add("wrong", true, 2), escort = add("escort", true, 5);
  state.actors.wrong.role = "police";
  p.tick(1000);
  assert.deepEqual(f.securityAssignment.flightIDs, [escort.flightID]);
  assert.equal(wrongCrew.missionJourney, undefined);
});
