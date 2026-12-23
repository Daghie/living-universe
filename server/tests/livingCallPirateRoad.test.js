"use strict";

// 1.0.2 last row a: C24 help calls x C32 pirate rule. The REAL call engine, call manager, guard reserve, journey engine and
// pirate rule on a small map with a virtual wing: the first attacker leaves and the pirate wing turns to the second one over
// the legal road; with a legal road of more than 5 gates it goes home instead. A high-sec short cut lies beside both roads.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const AT = path.join(__dirname, "..", "src/space/npc/ambientTraffic");
const CP = path.join(__dirname, "..", "src/_secondary/livingCombatPilots");
const { createMissionJourneys } = require(path.join(AT, "livingMissionJourney"));
const pirateSpace = require(path.join(AT, "livingPirateSpace"));
const { createProtection } = require(path.join(AT, "livingProtection"));
const { createCallEngine } = require(path.join(CP, "callEngine"));
const { createGuardIndex } = require(path.join(CP, "guardIndex"));

const NOW = 1.8e12, CORP = 1000127, HIGH = 9, A = 41, B = 42;
// Low/null line 20-1-2-3-4-5-6. 9 is high-sec: short cuts 1-9-4 and 20-9-6.
const LINKS = [[20, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [1, 9], [9, 4], [20, 9], [9, 6]];
const IDS = [1, 2, 3, 4, 5, 6, 9, 20];
const SYSTEMS = IDS.map(id => ({ solarSystemID: id, solarSystemName: `S${id}`, regionID: 10000001, security: id === HIGH ? 0.7 : -0.3 }));
const adj = id => LINKS.filter(e => e.includes(id)).map(e => e.find(n => n !== id));
const world = {
  getSolarSystems: () => SYSTEMS, getSolarSystemByID: id => SYSTEMS.find(s => s.solarSystemID === Number(id)),
  getStations: () => [], getStationByID: () => null,
  getStargatesForSystem: id => adj(id).map(n => ({ destinationSolarSystemID: n })),
};
function shortest(a, b) {
  const parent = new Map([[a, null]]), queue = [a];
  for (let i = 0; i < queue.length && !parent.has(b); i++) for (const n of adj(queue[i])) if (!parent.has(n)) { parent.set(n, queue[i]); queue.push(n); }
  if (!parent.has(b)) return null;
  const road = [];
  for (let id = b; id != null; id = parent.get(id)) road.push(id);
  return road.reverse();
}
const anchor = (systemID, itemID = systemID * 100) => ({ itemID, systemID, kind: "station", position: { x: systemID, y: 0, z: 0 } });

// The journey engine with the pirate adapters the universe runtime gives it.
function journeysFor(state) {
  return createMissionJourneys({
    getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [1, 2, 3, 4], endpointStationIDs: [100, 400] }), getSpaceRuntime: () => ({}),
    getPath: (a, b, f) => pirateSpace.isPirateFlight(f) ? pirateSpace.piratePath(world, a, b) : shortest(a, b),
    getGate: (s, t) => LINKS.some(e => e.includes(s) && e.includes(t)) ? anchor(s, s * 1e6 + t) : null,
    getAnchor: (s, id) => id === s * 100 ? anchor(s) : null,
    getHomeAnchor: f => anchor(f.currentSystemID), getOrigin: f => anchor(f.currentSystemID), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, estimate: () => 10000, transitMs: () => 5000, capture() {}, departure() {},
    cleanup: f => { f.materialized = false; f.entityIDs = []; }, observed: () => false, spawn: () => false, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, warp: () => true, tickWarp: () => true, recordLosses() {}, resume() {},
    pirateGuard: (f, s) => pirateSpace.refusesPath(f, s, world), pirateFlight: pirateSpace.isPirateFlight,
    pirateRoute: (a, b) => pirateSpace.piratePath(world, a, b), pirateNote() {},
  });
}

// Attacker A at system 1 is answered by the wing from system 2; attacker B at bAt joins the same call; the wing is put in
// wingNow; A leaves. Then the wing's journey is flown.
function aLeaves({ wingNow, bAt }) {
  let clock = NOW;
  const area = IDS.filter(id => id !== HIGH), sessions = new Map(), answers = [];
  const faction = require(path.join(AT, "factionProductionOwners")).getEmployer(CORP).factionID;
  const state = { flights: {}, corporateTerritories: { corporations: [{ corporationID: CORP, pirateTerritory: { claimedSystemIDs: area }, bases: [{ stationID: 200, systemID: 5, operatingSystemIDs: area }] }] } };
  const add = (id, family, role, at, extra) => (state.flights[id] = {
    flightID: id, family, routeID: `r-${id}`, currentSystemID: at, homeSystemID: 5, homeCorporationID: CORP, homeFactionID: faction, factionID: faction,
    operationalBaseStationID: 200, actorIDs: [id], entityIDs: [], currentNodeIndex: 0, direction: 1,
    actors: [{ role, corporationID: CORP, factionID: faction, homeStationID: 200 }], phase: "docked", nextTransitionAtMs: NOW + 30_000, ...extra });
  const journeys = journeysFor(state);
  const protection = createProtection({ state: () => state, actors: f => f.actors, mark() {}, power: f => f.force, hullClass: () => ({ rank: 0, effective: 0 }),
    available: () => true, system: () => ({ security: -0.3, factionID: faction }), journeys, freightRisk: () => null,
    hasFreightWork: f => Boolean(f.freightJobID), routeSystems: () => area, destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 100 }),
    attackersPresent: (s, i) => i, engageAttackers() {}, meets: () => [], callOwnerIDs: () => [] });
  add("w", "police", "police", 2, { force: 3 });
  add("va", "hauler", "hauler", 1, { freightJobID: "c" });
  add("vb", "hauler", "hauler", bAt, { freightJobID: "c" });
  assert.ok(pirateSpace.isPirateFlight(state.flights.w), "precondition: the wing is a pirate-faction wing");
  const index = createGuardIndex();
  index.bind(state.flights);
  const engine = createCallEngine({ state: () => state, journeys, protection, combat: { attackersPresent: () => [], clear() {}, engageAttackers() {} },
    itemType: () => ({ mass: 4e6 }), hullClass: () => ({ rank: 0, effective: 0 }), highestClass: l => l.filter(Boolean)[0] || null,
    live: () => [], scene: () => null, entity: () => null, guardsOf: id => index.forFaction(id), fleetOf: () => 0, flightsInSystem: () => [], neighbors: adj,
    staticAnchors: s => [{ itemID: s * 100, stationID: s * 100, position: { x: s, y: 0, z: 0 } }], now: () => clock, log: { info() {} },
    sessions: { findSessionByCharacterID: id => sessions.get(id) || null }, securityBands: { isLawfulSpace: id => id === HIGH },
    weaponsTimer: { weaponsTimerUntil: () => 0 }, transitMs: () => 5000, crossingMs: () => 5000 });
  const returnHome = journeys.returnHome;
  journeys.returnHome = (...args) => { const result = returnHome(...args); answers.push(result.success ? "ok" : result.errorMsg); return result; };
  const manager = engine.manager;
  const shoot = (characterID, victim, at) => {
    sessions.set(characterID, { _space: { shipID: 700 + characterID, systemID: at } });
    manager.report({ factionID: faction, victimFlightID: victim, victimRole: "hauler", attackerCharacterID: characterID, attackerShipTypeID: 587, systemID: at, attackerEntityID: 5000 + characterID });
  };
  shoot(A, "va", 1);
  const wing = state.flights.w;
  assert.ok(wing.missionJourney, "precondition: the wing was sent to the first attacker");
  shoot(B, "vb", bAt);
  const live = () => manager.list().filter(call => call.state === "live");
  assert.equal(live().length, 1, "precondition: both attackers are one call");
  wing.currentSystemID = wingNow;
  Object.assign(wing.missionJourney, { systemIDs: [wingNow], cursor: 0, destination: { systemID: wingNow, anchorID: wingNow * 100 } });
  sessions.set(A, { _space: { shipID: 700 + A, systemID: 777 } });
  clock += 60_000;
  manager.onEntered(A, 700 + A, 777, 0, 0);
  manager.tick(clock);
  const onCall = live().flatMap(call => [...call.wings.keys()]);
  const visited = [wing.currentSystemID];
  for (let i = 0, at = clock + 1000; i < 80; i++) {
    at += 30_000;
    journeys.tick({}, wing, at);
    if (visited.at(-1) !== wing.currentSystemID) visited.push(wing.currentSystemID);
  }
  return { wing, onCall, answers, visited };
}

test("the first attacker leaves: the pirate wing turns to the second over the legal road, and goes home past 5 gates", () => {
  const near = aLeaves({ wingNow: 1, bAt: 4 });
  assert.deepEqual(near.visited, [1, 2, 3, 4], "3 legal gates: flies to the second attacker, never through the high-sec short cut");
  assert.deepEqual(near.onCall, ["w"], "and stays on the call");
  assert.deepEqual(near.answers, [], "it was not sent home");

  const far = aLeaves({ wingNow: 20, bAt: 6 });
  assert.deepEqual(far.onCall, [], "6 legal gates (2 through high-sec): its place in the call is free");
  assert.deepEqual(far.answers, ["ok"], "it was sent home");
  assert.deepEqual(far.visited, [20, 1, 2], "home over the legal road");
  assert.equal(far.wing.missionJourney, null, "the trip home ended");
  assert.equal(far.wing.phase, "docked");
});
