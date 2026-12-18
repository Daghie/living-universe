"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const specialties = require("../src/space/npc/ambientTraffic/livingSpecialtyProtection");
const population = require("../src/space/npc/ambientTraffic/livingEmpirePopulation");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");

function fixture() {
  const owner = owners.EMPLOYERS.find(row => row.pirate);
  const state = { flights: {}, corporateTerritories: { corporations: [{
    corporationID: owner.corporationID, bases: [{ stationID: 101, systemID: 1, operatingSystemIDs: [1, 2, 3] }],
  }] } };
  const add = (id, role, systemID) => (state.flights[id] = { flightID: id, homeCorporationID: owner.corporationID,
    family: role === "escort" ? "convoy" : "hauler", roleSequence: [role, role, role],
    actors: [1, 2, 3].map(i => ({ actorID: `${id}:${i}`, role, corporationID: owner.corporationID,
      factionID: owner.factionID, homeStationID: 101 })), actorIDs: [1, 2, 3].map(i => `${id}:${i}`),
    currentSystemID: systemID, homeSystemID: 1, operationalBaseStationID: 101,
    phase: "docked", routeID: "haul", ...(role === "hauler" ? { freightJobID: "cargo" } : {}) });
  const claims = [], returns = [], prepared = [];
  const d = { state: () => state, actors: f => f.actors, power: () => 20, mark() {},
    available: f => !f.grounded, hasFreightWork: f => Boolean(f.freightJobID),
    prepare: f => { prepared.push(f.flightID); return !f.unprepared; },
    freightRisk: f => f.freightJobID ? { valueISK: 100, riskBand: "lowsec" } : null,
    destination: f => ({ systemID: f.currentSystemID, anchorID: 1000 }),
    system: () => ({ security: 0.3 }), journeys: {
      pathTo: (a, b) => a === b ? [a] : [a, b],
      assign(id, spec) { claims.push(id); state.flights[id].missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
      divert(id, ownerID, destination) { state.flights[id].missionJourney.destination = destination; return { success: true }; },
      returnHome(id) { returns.push(id); state.flights[id].missionJourney.status = "returning"; return { success: true }; },
    } };
  return { owner, state, add, d, claims, returns, prepared, protection: createProtection(d) };
}

test("pirate escort reserves answer their own loaded haulers with preparation and journey custody", () => {
  const { add, protection, claims, prepared, returns } = fixture();
  const hauler = add("hauler", "hauler", 2), escort = add("escort", "escort", 1);
  protection.tick(1000);
  assert.deepEqual(claims, [escort.flightID]);
  assert.deepEqual(prepared, [escort.flightID]);
  assert.deepEqual(hauler.securityAssignment.flightIDs, [escort.flightID]);
  assert.equal(protection.hold(hauler, 1001), true);
  Object.assign(escort.missionJourney, { status: "arrived" }); escort.currentSystemID = 2;
  assert.equal(protection.hold(hauler, 1002), false);
  protection.release(hauler, 1003, "operation-docked");
  assert.deepEqual(returns, [], "delivery docking still owes the shipment's return");
  protection.release(hauler, 1003, "protection-disabled");
  assert.deepEqual(returns, [escort.flightID]);
  protection.tick(1004);
  assert.equal(claims.length, 1, "returning journey retains exclusive custody");
});

test("pirate escort readiness observes preparation, losses, employment and faction identity", () => {
  const { add, protection, claims, owner } = fixture();
  const hauler = add("hauler", "hauler", 2), escort = add("escort", "escort", 1);
  escort.unprepared = true; protection.tick(1000); assert.equal(claims.length, 0);
  escort.unprepared = false; escort.grounded = true; protection.tick(2000); assert.equal(claims.length, 0);
  escort.grounded = false;
  hauler.actors[0].factionID = owner.factionID + 1;
  protection.tick(3000); assert.equal(claims.length, 0);
  hauler.actors[0].factionID = owner.factionID;
  escort.actors[0].corporationID = 42; protection.tick(4000); assert.equal(claims.length, 0);
  escort.actors[0].corporationID = owner.corporationID;
  escort.actors[0].role = "hauler"; protection.tick(5000); assert.equal(claims.length, 0);
  escort.actors[0].role = "escort"; hauler.freightJobID = null;
  protection.tick(6000); assert.equal(claims.length, 0, "empty pirate freight is not working cargo");
});

test("pirate convoy reserves get the existing escort label before the freight watchdog", () => {
  const { add, state } = fixture();
  const escort = add("escort", "escort", 1);
  escort.homeNodeIndex = 0; state.actors = Object.fromEntries(escort.actors.map(actor => [actor.actorID, actor]));
  population.placeReserve(state, escort, 1000);
  assert.equal(escort.phase, "docked"); assert.equal(escort.lastTransitionReason, "escort-reserve-ready");
  let marks = 0;
  assert.equal(population.holdReserve(escort, 2000, () => marks++), true); assert.equal(marks, 1);
  assert.equal(escort.lastTransitionReason, "escort-reserve-ready");
  escort.missionJourney = { ownerID: "mining" };
  assert.equal(population.holdReserve(escort, 3000, () => marks++), false);
  escort.missionJourney = null; escort.phase = "virtual_transit";
  assert.equal(population.holdReserve(escort, 4000, () => marks++), false, "an old travelling reserve must reach its dock");
  escort.phase = "docked"; escort.currentSystemID = 2;
  assert.equal(population.holdReserve(escort, 5000, () => marks++), false, "a reserve at the far berth must return home");
});

test("pirate police and mining reservations keep their separate rules", () => {
  const { add, owner } = fixture();
  const police = { family: "police", homeCorporationID: owner.corporationID };
  assert.equal(specialties.employer(police), null);
  assert.equal(specialties.guards(police, "security_response"), true);
  const escort = add("escort", "escort", 1);
  assert.equal(specialties.guards(escort, "security_response"), false);
  const miner = { ...escort, pirateMining: { resource: "ore" } };
  assert.equal(specialties.work(miner, () => [{ role: "miner" }]), false);
});
