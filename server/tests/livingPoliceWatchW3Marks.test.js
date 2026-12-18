"use strict";
// C5 watch with combat-w3: the marks W3's call manager keeps (markedShips: the attacker who escaped a help call, 15 min) reach
// protection.meetings through deps.callMarks. A free patrol of that faction that meets the marked ship on its grid engages him and
// reports it to the tour (tourEngage -> hold->watch->engage reason=marked); a patrol that does not meet him, or of another
// faction, does nothing.
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");

const GUARD_CORP = 1000127, OTHER_CORP = 1000041, SHIP = 990001;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;

function fixture() {
  const corp = id => ({ corporationID: id, pirateTerritory: { claimedSystemIDs: [1, 2] },
    bases: [{ stationID: id * 10, systemID: 1, operatingSystemIDs: [1, 2] }] });
  const state = { flights: {}, corporateTerritories: { corporations: [corp(GUARD_CORP), corp(OTHER_CORP)] } };
  const engaged = [], tourEngaged = [], grid = new Map();
  const journeys = { pathTo: (a, b) => a === b ? [a] : [a, b], returnHome() { return { success: true }; },
    assign(id, spec) { state.flights[id].missionJourney = { ...spec, status: "arrived" }; return { success: true }; },
    divert() { return { success: true }; } };
  const add = (id, corpID) => (state.flights[id] = { flightID: id, family: "police", routeID: `route-${id}`, currentSystemID: 2,
    homeCorporationID: corpID, operationalBaseStationID: corpID * 10, actorIDs: [id], materialized: true,
    actors: [{ role: "police", corporationID: corpID, factionID: factionOf(corpID), homeStationID: corpID * 10 }],
    force: 20, phase: "gate_dwell" });
  let marks = new Map();
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force, available: f => !f.grounded,
    system: () => ({ security: -0.3, factionID: 1 }), journeys, freightRisk: () => null, hasFreightWork: () => false,
    routeSystems: () => [1, 2], destination: f => ({ systemID: f.currentSystemID, anchorID: 2001 }),
    attackersPresent: (_s, ids) => ids, engageAttackers: (guards, _o, targetIDs) => engaged.push({ guards: guards.map(g => g.flightID), targetIDs }),
    meets: (guard, ids) => ids.filter(id => grid.get(guard.flightID)?.has(id)),
    callMarks: () => marks, tourEngage: flight => tourEngaged.push(flight.flightID) };
  return { p: createProtection(d), add, engaged, tourEngaged, grid, setMarks: m => { marks = m; } };
}

test("a patrol that meets an attacker marked by W3's call manager engages him and tells the tour", () => {
  const f = fixture();
  const patrol = f.add("g1", GUARD_CORP);
  f.setMarks(new Map([[factionOf(GUARD_CORP), new Map([[SHIP, 10_000_000]])]]));
  f.p.tick(1000);
  assert.equal(patrol.securityAssignment, undefined, "he is not on its grid: nothing");
  f.grid.set("g1", new Set([SHIP]));
  f.p.tick(2000);
  assert.deepEqual(patrol.securityAssignment?.engage?.attackerEntityIDs, [SHIP]);
  assert.equal(patrol.securityAssignment.engage.marked, true);
  assert.deepEqual(f.tourEngaged, ["g1"]);
});

test("another faction's patrol, and a lapsed mark, do nothing", () => {
  const f = fixture();
  const other = f.add("g2", OTHER_CORP);
  f.grid.set("g2", new Set([SHIP]));
  f.setMarks(new Map([[factionOf(GUARD_CORP), new Map([[SHIP, 10_000_000]])]]));
  f.p.tick(1000);
  assert.equal(other.securityAssignment, undefined);
  assert.deepEqual(f.tourEngaged, []);
  f.setMarks(new Map());
  const mine = f.add("g1", GUARD_CORP); f.grid.set("g1", new Set([SHIP]));
  f.p.tick(2000);
  assert.equal(mine.securityAssignment, undefined, "no mark: no meeting");
});
