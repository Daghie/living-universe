"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
const { createExpeditions } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
const custody = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
const meeting = require("../src/_secondary/empireMiningRendezvous");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");

// Actual allocation, protection preparation, expedition and journey owners share
// one state. Only the finite map, stock readiness and clock are fixture inputs.
function fixture() {
  let state = { actors: {}, flights: {}, corporateTerritories: { corporations: [] } };
  const owners = Object.fromEntries(["mining", "escort", "industry"].map(s => [s, forSpecialty(500001, s)]));
  const graph = new Map(Array.from({ length: 8 }, (_, i) => [i + 1, [i, i + 2].filter(id => id > 0 && id <= 8)]));
  const anchor = (system, item = system * 100) => ({ itemID: item, kind: "station", position: { x: system * 10000, y: 1, z: 1 } });
  const gate = (a, b) => graph.get(a)?.includes(b) ? { ...anchor(a, 100000 + a * 100 + b), kind: "stargate" } : null;
  const pathTo = (a, b) => Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => a + i * Math.sign(b - a));
  function add(id, family, system) {
    const role = family === "miner" ? "miner" : family === "hauler" ? "hauler" : "escort";
    const owner = owners[role === "miner" ? "mining" : role === "hauler" ? "industry" : "escort"];
    const actorID = id + ":pilot";
    state.actors[actorID] = { actorID, flightID: id, role, corporationID: owner.corporationID,
      factionID: owner.factionID, shipTypeID: 1, currentSystemID: system };
    let corporation = state.corporateTerritories.corporations.find(c => c.corporationID === owner.corporationID);
    if (!corporation) { corporation = { ...owner, bases: [] }; state.corporateTerritories.corporations.push(corporation); }
    corporation.bases.push({ stationID: system * 100, systemID: system, operatingSystemIDs: [...graph.keys()] });
    return state.flights[id] = { flightID: id, family, homeCorporationID: owner.corporationID, homeFactionID: owner.factionID,
      actorIDs: [actorID], roleSequence: [role], rung: 3, tier: "experienced", phase: "docked", homeSystemID: system,
      currentSystemID: system, operationalBaseStationID: system * 100, routeID: id,
      homeNodeIndex: 0, currentNodeIndex: 0, direction: 1, materialized: false };
  }
  add("miner", "miner", 1); add("escort", "convoy", 6);
  const route = id => id === "haul" ? { routeID: id, kind: "network", systemIDs: [2, 3, 4], endpointStationIDs: [200, 400] }
    : { routeID: id, kind: "duty", systemIDs: [state.flights[id].homeSystemID], dutyAnchorID: state.flights[id].homeSystemID * 100 };
  const journeys = createMissionJourneys({ getFlight: id => state.flights[id], getRoute: route, getSpaceRuntime: () => ({}),
    getPath: (a, b, f) => permission.owned(f) ? permission.route(f, a, b) : pathTo(a, b), getGate: gate,
    getAnchor: anchor, getHomeAnchor: f => anchor(f.homeSystemID), getOrigin: f => anchor(f.currentSystemID),
    liveOrigin: () => null, pinned: () => false, observed: () => false, estimate: () => 1000, transitMs: () => 1000,
    sync() {}, mark() {}, schedule() {}, capture() {}, detachRoaming() {}, cleanup(f) { f.materialized = false; }, resume() {},
  });
  let clock = 1;
  const job = { jobID: "shipment", status: "in_transit", quantity: 10, sourceSystemID: 2, sourceStationID: 200 };
  const actors = f => f.actorIDs.map(id => state.actors[id]);
  const d = { state: () => state, journeys, actors, mark() {}, route, gate,
    available: f => !f.unfit, pinned: f => f.pinned === true, holdSupply: () => false,
    enabled: () => true, itemType: () => ({ mass: 1000000 }), system: () => ({ security: 0.3 }),
    live: () => [], scene: () => null, npc: () => null, outgoingGate: (_route, f) => f.currentSystemID * 100,
    freightJob: id => id === job.jobID ? job : null,
    dockedStation: f => f.phase === "docked" ? f.currentSystemID * 100 : 0,
    hasFreightWork: f => f.freightJobID === job.jobID && job.status === "in_transit",
    freightRisk: f => f.freightJobID === job.jobID && job.status === "in_transit"
      ? { ...job, valueISK: 100, riskBand: "lowsec" } : null };
  const expeditionPorts = { state: () => state, world: {}, journeys, mark() {}, supplied: f => !f.unfit,
    plan: (_w, _f, a, b) => pathTo(a, b), meetingGraph: () => graph, meetingAllowed: () => true,
    meetingPoint: miner => ({ systemID: miner.currentSystemID, anchorID: miner.currentSystemID * 100 }),
    site: systemID => ({ systemID, anchorID: systemID * 100 + 50 }), holdUnits: () => 0, clearCargo() {},
    workDurationMs: () => 1000, beginMining() {}, mine: (_f, _s, _n, done) => done, deposit: () => true };
  let protection = createProtectionRuntime(d), expeditions = createExpeditions(expeditionPorts);
  const f = { get state() { return state; }, journeys, job, add,
    get protection() { return protection; }, get expeditions() { return expeditions; },
    claim: (id = "request") => expeditions.claim({ missionID: id, corporationID: owners.mining.corporationID,
      systemID: 3, typeID: 1229, requestedUnits: 100, nowMs: clock }),
    tick() { for (const flight of Object.values(state.flights)) journeys.tick({}, flight, clock); expeditions.tick(clock); clock += 1000; },
    until(predicate) { for (let i = 0; !predicate() && i < 100; i++) f.tick(); assert.ok(predicate()); },
    reload() { state = structuredClone(state); protection = createProtectionRuntime(d); expeditions = createExpeditions(expeditionPorts);
      for (const flight of Object.values(state.flights)) journeys.recover(flight, clock); },
  };
  return f;
}

test("a mining meeting refuses shipment reuse through reload and cancellation, then releases the wing at home", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  f.add("haul", "hauler", 2).freightJobID = f.job.jobID;
  f.protection.tick(1000); assert.equal(f.state.flights.haul.securityAssignment, undefined);
  assert.equal(f.protection.hold(f.state.flights.haul, 1001), true);
  assert.equal(f.state.flights.escort.missionJourney.ownerID, "request");
  f.reload(); f.protection.tick(2000);
  assert.equal(f.state.flights.escort.missionJourney.ownerID, "request");
  assert.equal(f.expeditions.release("miner", "request", 2001), true);
  f.protection.tick(2002); assert.equal(f.state.flights.haul.securityAssignment, undefined);
  f.until(() => !f.state.flights.escort.missionJourney);
  assert.equal(f.state.flights.escort.currentSystemID, 6); assert.equal(custody.unreserved(f.state.flights.escort), true);
  f.protection.tick(30000); assert.deepEqual(f.state.flights.haul.securityAssignment.flightIDs, ["escort"]);
  assert.equal(f.state.flights.escort.missionJourney.kind, "shipment_escort");
});

test("a shipment refuses a mining request through reload, delivery and empty return, then releases its wing", () => {
  const f = fixture(); f.add("haul", "hauler", 2).freightJobID = f.job.jobID;
  f.protection.tick(1000); const ownerID = f.state.flights.escort.missionJourney.ownerID;
  assert.equal(f.claim().errorMsg, "NO_AVAILABLE_ESCORT");
  assert.equal(f.state.flights.miner.lowsecExpedition, undefined);
  f.reload(); assert.equal(f.claim().errorMsg, "NO_AVAILABLE_ESCORT");
  assert.equal(f.state.flights.escort.missionJourney.ownerID, ownerID);
  const haul = f.state.flights.haul;
  haul.currentSystemID = 4; haul.currentNodeIndex = 2; f.job.status = "delivered"; haul.freightJobID = null;
  f.protection.tick(2000); assert.equal(haul.shipmentEscort.returning, true);
  assert.equal(f.claim().errorMsg, "NO_AVAILABLE_ESCORT");
  haul.currentSystemID = 2; haul.currentNodeIndex = 0; f.protection.arrival(haul, 2001);
  assert.equal(haul.shipmentEscort, undefined); assert.equal(haul.securityAssignment, null);
  assert.equal(f.claim().errorMsg, "NO_AVAILABLE_ESCORT", "returning custody cannot be stolen");
  f.until(() => !f.state.flights.escort.missionJourney);
  assert.equal(f.state.flights.escort.currentSystemID, 6); assert.equal(custody.unreserved(f.state.flights.escort), true);
  assert.equal(f.claim("next-request").success, true);
  assert.equal(f.state.flights.escort.missionJourney.ownerID, "next-request");
});

test("a completed remote mining standby can serve a shipment and retains its original home on release", () => {
  const f = fixture(); assert.equal(f.claim().success, true);
  f.until(() => meeting.standby(f.state.flights.escort)); f.reload();
  const escort = f.state.flights.escort, haul = f.add("haul", "hauler", 2); haul.freightJobID = f.job.jobID;
  assert.equal(escort.currentSystemID, 1); assert.equal(escort.missionJourney.home.systemID, 6);
  escort.unfit = true; f.protection.tick(30000);
  assert.equal(haul.securityAssignment, undefined, "standby must still have its issued fit");
  escort.unfit = false; escort.pinned = true; f.protection.tick(30001);
  assert.equal(haul.securityAssignment, undefined, "combat still owns a pinned standby");
  escort.pinned = false; f.protection.tick(30002);
  assert.ok(haul.securityAssignment, "the completed, supplied mining standby is free for a shipment");
  assert.deepEqual(haul.securityAssignment.flightIDs, ["escort"]);
  assert.equal(escort.missionJourney.kind, "shipment_escort"); assert.equal(escort.missionJourney.home.systemID, 6);
  assert.equal(f.claim("second-request").errorMsg, "NO_AVAILABLE_ESCORT");
  f.job.status = "lost"; haul.freightJobID = null; f.protection.tick(30003);
  f.until(() => !escort.missionJourney);
  assert.equal(escort.currentSystemID, 6); assert.equal(custody.unreserved(escort), true);
  assert.equal(f.claim("third-request").success, true);
});
