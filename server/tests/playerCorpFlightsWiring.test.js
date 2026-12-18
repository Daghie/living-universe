"use strict";

// 87 lane A P1 wiring rows: the corp flight runtime is built from the corp member
// store and the LU runtime's own travel ports, behind the playerCorpFlightsEnabled
// switch (default OFF). RED on 6b133e1a9 / before this file: the wiring module and
// the setting do not exist.
//
// Rows:
//  - the switch: settingsFromConfig is OFF unless playerCorpFlightsEnabled is true;
//  - the builder hands the owner object (corp getState, plain path, no-op mark) to
//    the LU port factory and the merged ports to createMissionTravel;
//  - a due saved flight ticks through the store writer (one whole-row save) and its
//    member is a C2 actor with the member's own hull (BC6), never a faction stamp;
//  - start/stop own the one scheduler timer.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlightRuntime, memberFittedShip } = require("../src/_secondary/playerCorporations/playerCorpFlightsWiring");
const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "hauler",
  activeHullID: "h-1", hangar: [{ hullID: "h-1", typeID: 648, name: "Iteron Mark V" }] };

function fixture() {
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, serial: 2, flight: null }]]);
  const saves = [];
  const store = {
    getMember: id => (Number(id) === MEMBER.characterID ? MEMBER : null),
    getSimulation: id => rows.get(Number(id)) || null,
    saveSimulation: row => { saves.push(row.characterID); rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const seen = { owner: null, ports: null };
  const cleaned = [];
  const cleanedEntities = [];
  const journeys = {
    assigned: [],
    assign(flightID, spec, at) { this.assigned.push({ flightID, spec, at }); return { success: true }; },
    tick(runtime, mover, at) { mover.phase = "mission_waiting"; mover.nextTransitionAtMs = 0; return true; },
    timing() { return { etaMs: 4000, jumps: 1, stepMs: 2000 }; },
  };
  const externalPorts = (owner) => {
    seen.owner = owner;
    return { fromExternal: true, cleanup: (flight) => cleaned.push(flight.flightID),
      cleanupEntity: (entityID) => cleanedEntities.push(entityID), getStoredHull: () => null, getSpaceRuntime: () => null };
  };
  const createTravel = (ports) => { seen.ports = ports; return { journeys }; };
  const runtime = createCorpFlightRuntime({
    store, externalPorts, createTravel, pathOf: (from, to) => [from, to],
    log: { warn() {}, info() {} }, now: () => 1765000000000,
  });
  return { runtime, store, rows, saves, seen, journeys, cleaned, cleanedEntities };
}

test("switch: settingsFromConfig is OFF unless playerCorpFlightsEnabled is true (the shipped DEFAULT is ON: see playerCorpFlightsDefaultOn.test.js)", () => {
  assert.equal(settingsFromConfig({}).flights, false);
  assert.equal(settingsFromConfig({ playerCorpFlightsEnabled: false }).flights, false);
  assert.equal(settingsFromConfig({ playerCorpFlightsEnabled: true }).flights, true);
});

test("builder: the owner object reaches the LU port factory; the CORP ports win in the travel", () => {
  const { runtime, seen } = fixture();
  // The travel is built lazily on first use.
  runtime.flights.ensure(MEMBER, 1000);
  assert.deepEqual(runtime.flights.timing(MEMBER.characterID), { etaMs: 4000, jumps: 1, stepMs: 2000 });
  assert.equal(typeof seen.owner.getState, "function", "corp getState for the ETA (BC6)");
  assert.equal(typeof seen.owner.getJourneyPath, "function", "plain topology path");
  assert.deepEqual(seen.owner.getJourneyPath(1, 2), [1, 2]);
  assert.equal(seen.owner.validateJourneyPath(), true);
  for (const key of ["mark", "schedule", "sync"]) {
    assert.equal(typeof seen.owner[key], "function");
    assert.equal(seen.owner[key](), undefined, `${key} is a no-op (C1)`);
  }
  // createMissionTravel receives the external ports plus the corp overrides.
  assert.equal(seen.ports.fromExternal, true);
  assert.equal(typeof seen.ports.mark, "function");
  assert.equal(typeof seen.ports.getFlightActors, "function");
  assert.equal(typeof seen.ports.operatorID, "function");
  assert.equal(typeof seen.ports.canMaterialize, "function");
  // RV-87 finding 2: the REAL hull state's getCargo calls
  // getEconomy().actorCarriesFreight (livingMissionTravel.js:56); the corp answer
  // is always false (a corp flight carries no LU economy freight).
  const economy = seen.ports.getEconomy();
  assert.deepEqual(Object.keys(economy), ["actorCarriesFreight"], "no-op economy object minus the one read");
  assert.equal(economy.actorCarriesFreight({}), false, "no LU freight on a corp flight");
  assert.deepEqual(seen.ports.getMiningCargo(), []);
});

test("a due saved flight ticks through the store writer; the member is a C2 actor with its own hull", () => {
  const { runtime, rows, saves, journeys } = fixture();
  rows.get(MEMBER.characterID).flight = { nextTransitionAtMs: 2000 };
  const mover = runtime.flights.ensure(MEMBER, 1000);
  assert.equal(mover.family, "corp_work");
  assert.equal(runtime.flights.assign(MEMBER.characterID,
    { ownerID: "corp_op:9", kind: "corp_work", destination: { systemID: 30000144, anchorID: 60003760 } }, 1500).success, true);
  assert.equal(journeys.assigned[0].spec.ownerID, "corp_work:140000005", "the journey owner is the work owner");
  rows.get(MEMBER.characterID).flight.nextTransitionAtMs = 2000;
  const stats = runtime.flights.tickOnce(2000);
  assert.equal(stats.due, 1);
  assert.equal(stats.ticked, 1);
  assert.equal(stats.saved, 1);
  assert.ok(saves.length >= 1, "the flight is written through store.saveSimulation");
  assert.equal(rows.get(MEMBER.characterID).flight.phase, "mission_waiting");
  const actor = runtime.flights.getState().actors[MEMBER.characterID];
  assert.equal(actor.actorID, MEMBER.characterID);
  assert.equal(actor.factionID, 0, "no faction stamp");
  assert.equal(actor.corporationID, MEMBER.corporationID);
  assert.equal(actor.shipTypeID, 648, "the member's own hull (BC6), not a fallback");
  runtime.stop();
});

test("fitted ship fields come from the member's active hull", () => {
  assert.deepEqual(memberFittedShip(MEMBER), { shipTypeID: 648, modules: [], skills: null });
  assert.equal(memberFittedShip({ ...MEMBER, activeHullID: null }), null);
});

test("start/stop own the one scheduler timer", () => {
  const { runtime } = fixture();
  assert.equal(runtime.start(), true);
  assert.equal(runtime.status().armed, false, "no due flight: nothing armed");
  runtime.stop();
  assert.equal(runtime.status().armed, false);
});

test("builder: dockAt cleans the live hulls through the runtime cleanupEntity(itemID)", () => {
  const { runtime, rows, cleaned, cleanedEntities } = fixture();
  const mover = runtime.flights.ensure(MEMBER, 1000);
  mover.materialized = true;
  mover.entityIDs = [9001, 9002];
  mover.nextTransitionAtMs = 2000;
  assert.equal(runtime.flights.dockAt(MEMBER.characterID, 60003760, 3000).success, true);
  // RV-87 finding 2: the corp cleanup(flight) port destroys its entityIDs through the
  // runtime cleanupEntity(itemID) and NEVER calls the LU cleanup(flight).
  assert.deepEqual(cleanedEntities, [9001, 9002], "dockAt destroyed the hulls through cleanupEntity(itemID)");
  assert.deepEqual(cleaned, [], "the LU cleanup(flight) is never called for a corp hull");
  assert.equal(rows.get(MEMBER.characterID).flight.materialized, false);
  runtime.stop();
});
