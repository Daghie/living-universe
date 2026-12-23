"use strict";
const assert = require("node:assert/strict");
const { createFactionResources } = require("../../src/space/npc/ambientTraffic/livingFactionResources");
const { createMissionJourneys } = require("../../src/space/npc/ambientTraffic/livingMissionJourney");
const { createResearchCollection } = require("../../src/_secondary/manufacturerTransport/collection");
const { EMPLOYERS } = require("../../src/space/npc/ambientTraffic/factionProductionOwners");

function collectionFixture() {
  const employer = EMPLOYERS.find(row => row.factionID === 500001);
  let state = { createdAtMs: 1, actors: { m: { actorID: "m", flightID: "f", role: "manufacturer",
    corporationID: employer.corporationID, factionID: employer.factionID,
    shipTypeID: 605, stockReservationID: "issued-heron", currentSystemID: 1 },
    companion: { actorID: "companion", flightID: "f", currentSystemID: 1 } },
    flights: { f: { flightID: "f", actorIDs: ["m", "companion"], routeID: "ordinary",
      phase: "docked", currentSystemID: 1, currentNodeIndex: 0, direction: 1, entityIDs: [] } } };
  const stored = new Map(), pool = createFactionResources({
    read: (id, fallback) => stored.get(id) || fallback,
    write: (id, row) => { stored.set(id, structuredClone(row)); return true; },
    remove: id => stored.delete(id), flush() {}, authorize: () => true });
  const plan = { actorID: "m", factionID: employer.factionID, corporationID: employer.corporationID,
    productTypeID: 700, sourceStationID: 200, sourceSystemID: 2, destinationStationID: 100,
    destinationSystemID: 1, systemIDs: [1, 2], datacores: [{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }] };
  const materials = [{ typeID: 10, lane: "datacore" }, { typeID: 11, lane: "datacore" },
    { typeID: 12, lane: "datacore" }, { typeID: 20, lane: "decryptor" }, { typeID: 30, lane: "relic" }];
  let check = () => true, durable = structuredClone(state), plans = [plan], ready = true,
    project = () => true, clear = () => true, returnOK = true, trips = [], scheduled = [], journeys, service;
  const volume = id => id === 30 ? 5 : 1;
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, kind: "station", systemID,
    position: { x: systemID * 1000000, y: 0, z: 0 } });
  function create() {
    journeys = createMissionJourneys({ getFlight: id => state.flights[id],
      getRoute: () => ({ routeID: "ordinary", systemIDs: [1, 2] }), getSpaceRuntime: () => ({}),
      getPath: (a, b) => a === b ? [a] : [a, b], validatePath: () => true,
      getHomeAnchor: () => anchor(1), getAnchor: anchor, getGate: (a, b) => anchor(a, a * 10 + b),
      getOrigin: f => anchor(f.currentSystemID), liveOrigin: f => anchor(f.currentSystemID),
      mark() {}, schedule: (flight, now) => scheduled.push({ flightID: flight.flightID, now }), detachRoaming() {}, capture() {}, estimate: () => 10_000, transitMs: () => 5_000,
      sync: flight => { for (const id of flight.missionJourney?.actorIDs || flight.actorIDs) state.actors[id].currentSystemID = flight.currentSystemID; },
      observed: () => false, pinned: () => false, landed: () => true,
      cleanup: flight => { flight.materialized = false; flight.entityIDs = []; }, resume() {}, recordLosses() {},
      returnPending: flight => Boolean(flight.missionJourney && service.blocked(flight)) });
    service = createResearchCollection({ state: () => state, actor: id => state.actors[id], flight: id => state.flights[id],
      pool: () => pool, journeys: { assign: (...args) => journeys.assign(...args),
        returnHome: (...args) => returnOK ? journeys.returnHome(...args) : { success: false } },
      plans: () => structuredClone(plans), volume, materials: () => materials,
      capacity: () => ({ capacityM3: 12, usedM3: 1 }), ready: () => ready,
      projectCargo: (...args) => project(...args), clearCargo: (...args) => clear(...args),
      checkpoint(now) { if (!check(state, now)) return false; durable = structuredClone(state); return true; },
      mark() {}, markActor() {}, onTrip: row => trips.push(row) });
  }
  create();
  function credit(items, token = "source", stationID = 200) {
    assert.equal(pool.credit({ corporationID: employer.corporationID, stationID, token, items }).success, true);
  }
  return { employer, plan, materials, pool, credit, stored, volume,
    get state() { return state; }, get flight() { return state.flights.f; }, get actor() { return state.actors.m; },
    get service() { return service; }, get journeys() { return journeys; }, get trips() { return trips; }, get scheduled() { return scheduled; },
    balance: (typeID, station = 200) => pool.available(employer.factionID, typeID, station),
    checkpoint: fn => { check = fn; }, ready: value => { ready = value; },
    project: fn => { project = fn; }, clear: fn => { clear = fn; }, returnOK: value => { returnOK = value; },
    plans: value => { plans = value; },
    persist() { durable = structuredClone(state); },
    restart(now) { state = structuredClone(durable); create(); journeys.recover(state.flights.f, now); },
    advance(now) { service.tick(now); journeys.tick({}, state.flights.f, now); },
    until(predicate, start = 0) {
      let now = start;
      for (let n = 0; n < 30 && !predicate(); n++) {
        service.tick(now); journeys.tick({}, state.flights.f, now);
        now = Math.max(now + 1000, Number(state.flights.f.nextTransitionAtMs) || now);
      }
      assert.ok(predicate(), JSON.stringify(state.flights.f));
      return now;
    } };
}
module.exports = { collectionFixture };
