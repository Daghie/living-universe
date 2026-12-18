"use strict";

// 87 lane A v4 route row (coord C1c, lane A2 finding - BLOCKING): the REAL
// livingMissionJourney.assign asks d.getRoute(flight.routeID) with the STRING
// routeID. The corp ports must resolve it to the mover's corpRoute (then an
// injected route source); the fake travel used by the other rows cannot see this.
// RED on fab7da4a2: getRoute receives the string, finds no corpRoute and returns
// undefined, so assign fails JOURNEY_HOME_NOT_ON_ROUTE.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "combat", hullTypeID: 587 };
const HOME = 30000142;
const HOME_STATION = 60003760;
const AGENT_STATION = 60000002;

// The minimum native port set the REAL createMissionTravel needs for an assign in
// one system: static anchors, gates, a plain path, no observation, no side effects.
function ownerPorts() {
  const stations = [
    { itemID: HOME_STATION, kind: "station", position: { x: 0, y: 0, z: 0 }, radius: 0 },
    { itemID: AGENT_STATION, kind: "station", position: { x: 1, y: 0, z: 0 }, radius: 0 },
    { itemID: 60000099, kind: "station", position: { x: 3, y: 0, z: 0 }, radius: 0 },   // P5 A1: the away system's station
  ];
  return {
    worldData: {
      getStaticSceneForSystem: () => stations,
      getStationByID: () => ({}),
      getStargatesForSystem: () => [],
    },
    getSceneAnchor: () => null,
    getSpaceRuntime: () => ({ scenes: new Map() }),
    getGate: (source, target) => (source === target ? null
      : { itemID: 90000000 + Number(target), kind: "stargate", position: { x: 2, y: 0, z: 0 }, radius: 0 }),
    getJourneyPath: (source, target) => [source, target],
    validateJourneyPath: () => true,
    marketTopology: { getShortestPath: (source, target) => [source, target] },
    dangerMap: () => ({ blockedCount: () => 0, isBlocked: () => false }),
    observed: () => false,
    pinned: () => false,
    getLiveEntities: () => [],
    getFlightActors: () => [],
    capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {},
    cleanup() {}, cleanupEntity() {},
  };
}

test("v4: assign on the REAL livingMissionJourney resolves a string routeID to the mover's corpRoute", () => {
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const flights = createCorpFlights({
    ownerPorts: ownerPorts(),
    createTravel: createMissionTravel,
    getMember: id => (Number(id) === MEMBER.characterID ? MEMBER : null),
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), row); return { success: true }; },
    // The corp route comes from the mover itself; this source is the fallback.
    getRoute: () => null,
    identity: { actorOf: () => ({ actorID: MEMBER.characterID, pilot: { characterID: MEMBER.characterID } }) },
    now: () => 1000,
  });
  const mover = flights.ensure(MEMBER, 1000);
  mover.routeID = `corp:${MEMBER.characterID}`;
  mover.corpRoute = { routeID: `corp:${MEMBER.characterID}`, kind: "duty", stationID: HOME_STATION,
    systemID: HOME, systemIDs: [HOME], dutyAnchorID: HOME_STATION, endpointStationIDs: [HOME_STATION, HOME_STATION] };
  const result = flights.assign(MEMBER.characterID, { kind: "corp_work",
    destination: { systemID: HOME, anchorID: AGENT_STATION } }, 1000);
  assert.equal(result.success, true, `assign must resolve the string routeID (got ${result.errorMsg})`);
  assert.equal(mover.missionJourney.ownerID, `corp_work:${MEMBER.characterID}`);
  assert.deepEqual(mover.missionJourney.systemIDs, [HOME], "the journey planned over the corp route");
  assert.equal(rows.get(MEMBER.characterID).flight.missionJourney.status, "outbound", "the journey is saved on the sim row");
  flights.stop();
});

// Item 87 perf round, Task 0: the REAL journey calls recordLosses on every tick of a drawn flight. The corp
// override used to report EVERY actor lost on every tick (a drawn, unharmed member's window then settled as a
// loss). Now: live hull -> 0 calls; the hull gone from the scene -> exactly ONE call, and no repeat.
test("task0: a drawn hull nobody kills is never reported lost; a destroyed one is reported once", () => {
  const lost = [];
  const live = new Map([[910001, { itemID: 910001 }]]);
  const ports = ownerPorts();
  ports.getLiveEntities = (_runtime, flight) => (flight.entityIDs || []).map(id => live.get(id)).filter(Boolean);
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const flights = createCorpFlights({
    ownerPorts: ports,
    createTravel: createMissionTravel,
    getMember: id => (Number(id) === MEMBER.characterID ? MEMBER : null),
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), row); return { success: true }; },
    getRoute: () => null,
    identity: { actorOf: () => ({ actorID: MEMBER.characterID, pilot: { characterID: MEMBER.characterID } }) },
    onHullLost: (flight, actorID, at) => lost.push([flight.flightID, actorID, at]),
    now: () => 1000,
  });
  const mover = flights.ensure(MEMBER, 1000);
  mover.routeID = `corp:${MEMBER.characterID}`;
  mover.corpRoute = { routeID: `corp:${MEMBER.characterID}`, kind: "duty", stationID: HOME_STATION,
    systemID: HOME, systemIDs: [HOME], dutyAnchorID: HOME_STATION, endpointStationIDs: [HOME_STATION, HOME_STATION] };
  const assigned = flights.assign(MEMBER.characterID, { kind: "corp_work",
    destination: { systemID: HOME, anchorID: AGENT_STATION } }, 1000);
  assert.equal(assigned.success, true);
  // The hull is drawn (what hullState.adopt leaves on the mover).
  mover.materialized = true;
  mover.entityIDs = [910001];
  mover.entityActorIDs = [MEMBER.characterID];
  mover.leadEntityID = 910001;
  mover.currentSystemID = HOME;
  for (let tick = 0; tick < 5; tick += 1) {
    mover.nextTransitionAtMs = 1000 + tick * 1000;
    flights.tickOnce(1000 + tick * 1000 + 1);
  }
  assert.deepEqual(lost, [], "5 ticks of an unharmed drawn hull report no loss (old code: one call per tick)");
  live.delete(910001);   // the hull is destroyed on grid
  for (let tick = 5; tick < 9; tick += 1) {
    mover.nextTransitionAtMs = 1000 + tick * 1000;
    flights.tickOnce(1000 + tick * 1000 + 1);
  }
  assert.equal(lost.length, 1, "the destroyed hull is reported exactly once");
  assert.equal(lost[0][1], MEMBER.characterID);
  flights.stop();
});

// P5 A1 (17 Dec): op 16's hauler sat in another system than its saved home after industry deliveries. Its corp route is
// [home] only, so the REAL journey refused every assign for good: JOURNEY_HOME_NOT_ON_ROUTE x13. RED on dfdac5fbc.
test("P5 A1: a docked flight in a system other than its home can assign (home leg / rally), and its home route is put back", () => {
  const AWAY = 30000144;
  const AWAY_STATION = 60000099;
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const flights = createCorpFlights({
    ownerPorts: ownerPorts(),
    createTravel: createMissionTravel,
    getMember: id => (Number(id) === MEMBER.characterID ? MEMBER : null),
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), row); return { success: true }; },
    getRoute: () => null,
    identity: { actorOf: () => ({ actorID: MEMBER.characterID, pilot: { characterID: MEMBER.characterID } }) },
    now: () => 1000,
  });
  const mover = flights.ensure(MEMBER, 1000);
  const homeRoute = { routeID: `corp:${MEMBER.characterID}`, kind: "duty", stationID: HOME_STATION,
    systemID: HOME, systemIDs: [HOME], dutyAnchorID: HOME_STATION, endpointStationIDs: [HOME_STATION, HOME_STATION] };
  mover.routeID = homeRoute.routeID;
  mover.corpRoute = JSON.parse(JSON.stringify(homeRoute));
  mover.currentSystemID = AWAY;     // an industry delivery left it here
  mover.stationID = AWAY_STATION;
  mover.phase = "docked";
  const result = flights.assign(MEMBER.characterID, { kind: "corp_work", destination: { systemID: HOME, anchorID: HOME_STATION } }, 1000);
  assert.equal(result.success, true, `an away flight must get its home leg (got ${result.errorMsg})`);
  assert.equal(mover.missionJourney.destination.anchorID, HOME_STATION, "the leg flies to the home station");
  assert.equal(mover.missionJourney.home.systemID, AWAY, "the journey's own home anchor is where the ship really was");
  assert.deepEqual(mover.corpRoute, homeRoute, "the saved home route is put back after the assign");
  assert.equal(mover.routeID, homeRoute.routeID);
  flights.stop();
});
