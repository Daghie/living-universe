"use strict";
// #594 (b29) R6 RED row: an empire escorted low-sec pick-up whose route crosses ANOTHER empire's high-sec is refused
// at the escorted route test with TRADING_ESCORT_ROUTE (design marketEscortedRoutes.js:6-7). Before,
// livingStationCollection.publicRouteAllowed (:35) called escorted.systemsAllowed without ownHighsec, so such a route
// passed every escort check and only routeFlyable refused it later (TRADING_ROUTE_UNAVAILABLE). RED on the code
// before: with routeFlyable stubbed true the pick-up is reserved through the other empire's high-sec.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const escorted = require("../src/_secondary/marketEscortedRoutes");
const { createStationCollection, publicRouteAllowed } = require("../src/space/npc/ambientTraffic/livingStationCollection");

const owner = EMPLOYERS.find(row => row.specialty === "industry" && row.factionID === 500001);
const escortCorp = EMPLOYERS.find(row => row.specialty === "escort" && row.factionID === 500001);
const HOME = 60000001, LOW = 60000002;
// System 1 = own high-sec (home), 5 = Gallente high-sec, 2 = low-sec (seller). Planner routes via `via`.
const SECURITY = { 1: 1.0, 5: 0.9, 2: 0.3, 6: 0.8 };
const OWN = new Set([1, 6]);

function fixture(via) {
  const state = { jobs: {}, stationTrades: {} };
  const living = { actors: { carrier: { role: "hauler" }, guard: { role: "escort" } }, flights: {
    hauler: { flightID: "hauler", family: "hauler", actorIDs: ["carrier"], phase: "docked", stationID: HOME,
      currentSystemID: 1, currentNodeIndex: 0, homeCorporationID: owner.corporationID },
    wing: { flightID: "wing", family: "escort", actorIDs: ["guard"], phase: "docked", stationID: HOME,
      currentSystemID: 1, homeCorporationID: escortCorp.corporationID } } };
  const world = { getStationByID: id => ({ [HOME]: 1, [LOW]: 2 })[id] ? { stationID: id, solarSystemID: id === HOME ? 1 : 2,
    corporationID: id === HOME ? owner.corporationID : 1000045 } : null,
    getSolarSystemByID: id => SECURITY[id] === undefined ? null : { solarSystemID: Number(id), security: SECURITY[id] } };
  const routePlanner = { routeSupportsProfile: () => true, buildRouteSpec: (from, to) => {
    const path = from.systemID === 1 ? [1, via, 2] : [2, via, 1];
    return { systemIDs: path, endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] };
  } };
  const service = createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === HOME } },
    getDockedStationID: f => f.phase === "docked" ? f.stationID : 0,
    getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }), assignRoute: () => true,
    markFlight: () => {}, checkpoint: () => {}, completeJob: () => {}, exchange: () => null,
    routeFlyable: () => true, escortedRoutes: () => ({ giveUpMs: 30 * 60_000, perFaction: 2 }), dangerRed: () => false,
    ownHighsec: (factionID, systemID) => factionID === owner.factionID && OWN.has(Number(systemID)), log: () => {} });
  const input = { corporationID: owner.corporationID, stationID: LOW, destinationStationID: HOME, quantity: 10, typeID: 34,
    typeName: "Tritanium", volume: 2, price: 3, orderID: "offer", priceLimit: 10 };
  return { state, living, service, world, input };
}

test("an escorted empire pick-up through ANOTHER empire's high-sec is refused with the escort route reason", () => {
  const f = fixture(5);
  const notes = {};
  assert.equal(f.service.reserve(f.input, f.living, 1_000, notes), null, "no pick-up through Gallente high-sec");
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_ROUTE");
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.living.flights.hauler.freightJobID, undefined);
});

test("the same pick-up through its OWN high-sec is reserved as an escorted low-sec pick-up", () => {
  const f = fixture(6);
  const notes = {};
  const reserved = f.service.reserve(f.input, f.living, 1_000, notes);
  assert.ok(reserved, JSON.stringify(notes));
  assert.equal(reserved.escorted.lowsecSystems, 1);
  assert.ok(escorted.isEscortedJobID(reserved.jobID));
});

test("publicRouteAllowed: ownHighsec refuses another empire's high-sec; omitted, the old public test applies", () => {
  const f = fixture(5);
  const jobID = `${escorted.JOB_PREFIX}x`;
  const flight = { ...f.living.flights.hauler, freightJobID: jobID };
  const route = { collectionJobID: jobID, systemIDs: [1, 5, 2], endpointStationIDs: [HOME, LOW] };
  const own = id => OWN.has(Number(id));
  assert.equal(publicRouteAllowed({ world: f.world, flight, route, ownHighsec: own, atWar: () => false }), false);
  assert.equal(publicRouteAllowed({ world: f.world, flight, route: { ...route, systemIDs: [1, 6, 2] }, ownHighsec: own,
    atWar: () => false }), true);
  assert.equal(publicRouteAllowed({ world: f.world, flight, route, atWar: () => false }), true, "no predicate: as before");
});
