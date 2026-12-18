"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("a booked hauler loss holds the next real departure until finite escorts travel to its gate", { skip }, () => {
  const world = require("./helpers/livingWorld");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const homeID = 30000140, nextID = 30000142, now = 1800000000000;
  const station = data.getStationsForSystem(homeID)[0];
  const corporationID = Number(station.corporationID || station.ownerID);
  const factionID = Number(data.getSolarSystemByID(homeID).factionID);
  const space = { scenes: new Map() };
  const economy = { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, actorCarriesFreight: () => false, getFlightCargo: () => [],
    isFlightCargoHull: () => false, getFlightFreightRisk: () => null,
    registerReplacementLoss: () => [], notifyCapsuleerCargoLoss: () => true };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { livingConflictEnabled: true } });
  function actor(id, profileName) {
    const profileID = catalog.getLivingProfileID(profileName), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID: id,
      profileID, shipTypeID: profile.shipTypeID, homeStationID: station.itemID,
      corporationID, factionID, currentSystemID: homeID, skillTier: "specialist" });
  }
  const hauler = actor("lost", "jita_hauler_standard_tayra_v1");
  const next = actor("next", "jita_hauler_standard_tayra_v1");
  const guards = ["a", "b", "home"].map(id => actor(id, "jita_police_standard_caracal_v1"));
  const actors = [hauler, next, ...guards];
  const flights = actors.map(a => world.flight(a.actorID, [a], { family: a.role === "police" ? "police" : "hauler",
    homeCorporationID: corporationID, operationalBaseStationID: station.itemID,
    routeID: "protected-route", currentSystemID: homeID, currentNodeIndex: 0,
    phase: "docked", direction: 1, entityIDs: [], nextTransitionAtMs: now }));
  // This scenario isolates protection. Keep the replacement hauler under an
  // explicit freight assignment; the economy mock's false hold answer is the
  // existing seam that says its reservation and delivery path are valid.
  flights.find(flight => flight.flightID === "next").freightJobID = "protected-haul";
  const { state } = world.installUniverse({ runtime, actors, flights, corporateTerritories: {
    corporations: [{ corporationID, bases: [{ stationID: station.itemID, systemID: homeID,
      operatingSystemIDs: [homeID, nextID] }] }] } });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "protected-route", kind: "network",
    systemIDs: [homeID, nextID], endpointStationIDs: [station.itemID, data.getStationsForSystem(nextID)[0].itemID],
    edges: [{ sourceSystemID: homeID, destinationSystemID: nextID,
      sourceGateID: data.getStargatesForSystem(homeID).find(g => g.destinationSolarSystemID === nextID).itemID,
      destinationGateID: data.getStargatesForSystem(nextID).find(g => g.destinationSolarSystemID === homeID).itemID }] }]);
  runtime.machines.getCorporationStockLedger().clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, actors.length);
  const guardPower = runtime.protection.power(state.flights.a);
  assert.ok(guardPower > 0, "real fitted hull metadata contributes to the force estimate");
  runtime.protection.report(state.flights.lost, { id: "attack", source: "distress", systemID: homeID,
    strength: guardPower * 1.3 }, now);
  runtime.machines.recordShipDestruction(hauler, "physical", {
    encounterID: "attack", systemID: homeID, nowMs: now + 1 });
  assert.equal(state.flights.lost.securityReports.at(-1).source, "loss");
  const route = runtime.plan.getRouteDefinition("protected-route");
  runtime.machines.tickVirtual(space, route, state.flights.next, now + 2);
  assert.equal(state.flights.next.phase, "docked");
  assert.equal(state.flights.next.lastTransitionReason, "waiting-for-capable-protection");
  // The destroyed flight remains out of allocation while its loss settles.
  state.flights.lost.encounterID = "attack";
  runtime.protection.tick(now + 2);
  const order = state.flights.next.securityAssignment;
  assert.equal(order.flightIDs.length, 2);
  assert.equal(runtime.protection.hold(state.flights.next, now + 3), true);
  let tick = now + 3;
  for (let i = 0; i < 10; i++) {
    for (const id of order.flightIDs) {
      const guard = state.flights[id];
      runtime.journeys.tick(space, guard, Math.max(tick, guard.nextTransitionAtMs));
    }
    tick = Math.max(...order.flightIDs.map(id => state.flights[id].nextTransitionAtMs));
    if (order.flightIDs.every(id => state.flights[id].missionJourney.status === "arrived")) break;
  }
  assert.ok(order.flightIDs.every(id => state.flights[id].missionJourney.status === "arrived"));
  assert.equal(runtime.protection.hold(state.flights.next, tick), false);
  runtime.machines.tickVirtual(space, route, state.flights.next,
    Math.max(tick, state.flights.next.nextTransitionAtMs));
  assert.equal(state.flights.next.phase, "virtual_departure");
  for (const id of order.flightIDs) assert.ok(state.actors[id].stockReservationID);
  assert.equal(state.flights.home.missionJourney.kind, "security_standby");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(store.writeState(state).success, true);
  const restored = store.readState();
  assert.deepEqual(restored.flights.next.securityAssignment, order);
  assert.deepEqual(restored.flights.lost.securityReports, state.flights.lost.securityReports);
  assert.ok(restored.flights.a.missionJourney.ownerID === order.ownerID);
});
