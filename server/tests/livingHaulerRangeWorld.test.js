"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
let population;
function fixture(factionID = 500011) {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: { scenes: new Map() } });
  population ||= universe.plan.buildPopulationPlan(1000, 1800000000000);
  const state = structuredClone(population);
  const flight = Object.values(state.flights).find(f => f.homeFactionID === factionID && state.actors[f.actorIDs[0]]?.role === "hauler");
  assert.ok(flight);
  return { state, flight, universe, planner: require(root + "livingEconomyRoutePlanner"),
    catalog: require(root + "livingEconomyCatalog"), territory: require(root + "livingTerritorialPopulation"),
    world: require("../src/space/worldData") };
}
function offer(ctx, sourceID, destinationID) {
  const sourceStation = ctx.catalog.getStation(sourceID), destinationStation = ctx.catalog.getStation(destinationID);
  const routeSpec = ctx.planner.buildRouteSpec(sourceStation, destinationStation, ctx.flight.homeFactionID);
  assert.ok(routeSpec);
  const good = ctx.catalog.getGood(34);
  return { sourceStation, destinationStation, routeSpec, good, factionLogistics: true, factionID: ctx.flight.homeFactionID,
    sourceAvailable: 17, destinationNeeded: 17, sourceUnitPrice: good.priceAnchor,
    jumps: routeSpec.systemIDs.length - 1, travelMinutes: 1, score: 1 };
}
const feeder = { logisticsClass: "feeder", lowSecurityAccess: false, capacityM3: 4500, maximumCargoValueISK: 25000000 };

// Owner decision, 21 October 2026: home space and hull-distance bands no longer
// limit hauling. Foreign trips instead owe an escort before leaving the dock.
for (const [name, stationID, jumps] of [["G-G78S", 60012745, 13], ["H-ADOC", 60012187, 12]]) {
  test(`Angel ${name} pickup and delivery admit a real feeder beyond Doril's operating area`, { skip }, () => {
    const ctx = fixture(), row = offer(ctx, stationID, 60012238);
    assert.equal(ctx.territory.freightScope(ctx.state, ctx.world).domestic(ctx.flight, row.routeSpec), false,
      "the shortest path crosses outside the saved Angel claim");
    assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, row.routeSpec, ctx.world), true);
    assert.ok(ctx.planner.chooseForFlight(ctx.flight, stationID, [row], feeder));
    const pickup = ctx.planner.chooseRepositionForFlight(ctx.flight, 60012238, [row], feeder, { maximumJumps: 1 });
    assert.ok(pickup); assert.equal(pickup.repositionJumps, jumps);
    assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, pickup.repositionRouteSpec, ctx.world), true);
  });
}

test("empire haulers can leave home through real gates while base and endpoint validation remain", { skip }, () => {
  const ctx = fixture(500001);
  const source = ctx.catalog.getStation(ctx.flight.operationalBaseStationID);
  const authority = require(root + "livingEmpireTerritory").forWorld(ctx.world);
  const destination = ctx.catalog.STATIONS.find(s => authority.permits(500002, s.systemID));
  assert.ok(destination);
  const route = ctx.planner.buildRouteSpec(source, destination, 500001);
  assert.ok(route, "a foreign destination has a physical route");
  assert.equal(ctx.territory.freightScope(ctx.state, ctx.world).domestic(ctx.flight, route), false);
  assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, route, ctx.world), true);
  assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, { ...route, systemIDs: [source.systemID, 39999999] }, ctx.world), false);
  const broken = { ...route, endpointStationIDs: [destination.stationID, source.stationID] };
  assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, broken, ctx.world), false);
  const base = ctx.world.getStationByID(ctx.flight.operationalBaseStationID);
  assert.equal(ctx.territory.allowsRoute(ctx.state, ctx.flight, route,
    { ...ctx.world, getStationByID: id => Number(id) === Number(base.stationID) ? { ...base, corporationID: -1 } : ctx.world.getStationByID(id) }), false);
});

test("a feeder's public freight profile has no distance or lowsec travel ceiling", { skip }, () => {
  const ctx = fixture(), row = offer(ctx, 60012745, 60012238);
  row.routeSpec = ctx.planner.buildRouteSpec(row.sourceStation, row.destinationStation);
  assert.ok(ctx.planner.chooseForFlight(ctx.flight, row.sourceStation.stationID, [row], feeder));
});
