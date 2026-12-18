"use strict";
// b22 B1 #285 T3 / R6 (unit half): the distress of a raid on an empire hauler that is on a tracked trip is answered
// by the EXISTING protection.response: a capable empire police wing in reach is reserved and sent; none in reach ->
// the raid proceeds and nothing is spawned. (The on-grid arrival / resolution half needs a played scene: world lane.)
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const employers = require("../src/services/corporation/empireEmployers");

const EMPIRE = 500001;     // Caldari: a police wing and an industry hauler of the same empire
const BLOOD_RAIDERS_CORP = 1000134;

function fixture({ police = true, trip = true } = {}) {
  const policeCorp = employers.forSpecialty(EMPIRE, "patrol").corporationID;
  const haulerCorp = employers.forSpecialty(EMPIRE, "industry").corporationID;
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: EMPIRE, security: 0.3 }, 2: { factionID: EMPIRE, security: 0.3 } };
  const add = (id, corporationID, family, role, extra = {}) => {
    state.flights[id] = { flightID: id, homeCorporationID: corporationID, homeFactionID: EMPIRE,
      operationalBaseStationID: corporationID * 10, currentSystemID: 1, family, routeID: id, actorIDs: [id],
      roleSequence: [role], actors: [{ role, corporationID, factionID: EMPIRE, homeStationID: corporationID * 10 }],
      phase: "virtual_transit", nextTransitionAtMs: 31_000, force: 10, ...extra };
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === corporationID)) {
      state.corporateTerritories.corporations.push({ corporationID,
        bases: [{ stationID: corporationID * 10, systemID: 1, operatingSystemIDs: [1, 2] }] });
    }
  };
  if (police) add("guard", policeCorp, "police", "police");
  add("client", haulerCorp, "hauler", "hauler", trip ? { missionJourney: { ownerID: "trip-1", kind: "freight", status: "outbound" } } : {});
  add("attacker", BLOOD_RAIDERS_CORP, "pirate", "pirate", { materialized: true, force: 4 });
  state.flights.attacker.homeFactionID = 500012;
  state.flights.attacker.actors[0].factionID = 500012;
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) { state.flights[id].missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    returnHome() { return { success: true }; },
  };
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force, available: () => true,
    system: id => systems[id], journeys, routeSystems: () => [1, 2],
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }), log: { info() {} } };
  const protection = createProtection(d);
  const encounter = { encounterID: "raid", defenderFlightID: "client", attackerFlightID: "attacker",
    attackerFlightIDs: ["attacker"], distressBeaconActive: true };
  return { state, protection, encounter,
    respond: () => protection.response(encounter, { systemID: 1, anchorID: 1000 }, 1001) };
}

test("R6: the raid on a tracked-trip empire hauler is answered by an empire police wing in reach", () => {
  const f = fixture();
  const sent = f.respond();
  assert.equal(sent, f.state.flights.guard, "the police wing is the response");
  assert.equal(sent.missionJourney.kind, "security_response");
  assert.equal(sent.missionJourney.ownerID, "raid");
  assert.equal(f.state.flights.client.missionJourney.ownerID, "trip-1", "the hauler's custody is untouched");
});

test("R6 control: no police in reach -> the raid proceeds, and no wing is spawned", () => {
  const f = fixture({ police: false });
  const before = Object.keys(f.state.flights).sort();
  assert.equal(f.respond(), null);
  assert.deepEqual(Object.keys(f.state.flights).sort(), before, "nothing was created");
});

test("R6: an untracked hauler is answered the same way (no new rule for trips)", () => {
  const f = fixture({ trip: false });
  assert.equal(f.respond(), f.state.flights.guard);
});
