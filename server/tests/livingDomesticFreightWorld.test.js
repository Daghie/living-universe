"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { fixture, travel, NOW } = require("./helpers/domesticFreight");

test("a native feeder hauls five jumps between two own-faction stations outside its home area", { skip }, async () => {
  const ctx = fixture();
  assert.equal(ctx.base.operatingSystemIDs.includes(ctx.source.systemID), false);
  assert.equal(ctx.base.operatingSystemIDs.includes(ctx.destination.systemID), false);
  const homes = [ctx.flight.homeStationID, ctx.flight.operationalBaseStationID];
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  const job = ctx.eco.jobs[ctx.flight.freightJobID];
  assert.ok(job); assert.equal(job.jumps, 5); assert.equal(job.logisticsClass, "feeder");
  assert.equal(job.quantity, 17); assert.equal(job.sourceReservationStatus, "applied");
  assert.equal(ctx.ledger.factionResources.available(500001, 34, ctx.source.stationID), 0);
  travel(ctx, () => job.status === "delivered");
  assert.equal(ctx.ledger.factionResources.available(500001, 34, ctx.destination.stationID), 17);
  assert.deepEqual([ctx.flight.homeStationID, ctx.flight.operationalBaseStationID], homes);
  ctx.logistics.reconcile(ctx.state, NOW + 1000000);
  assert.equal(ctx.ledger.factionResources.available(500001, 34, ctx.destination.stationID), 17);
});

test("a native feeder can travel more than twelve domestic jumps empty to collect its load", { skip }, async () => {
  const ctx = fixture({ pickup: true });
  assert.equal(await ctx.logistics.plan(ctx.state, NOW), 1);
  assert.ok(ctx.flight.freightReposition);
  assert.ok(ctx.flight.freightReposition.jumps > 12);
  assert.equal(Object.keys(ctx.eco.jobs).length, 0);
  assert.equal(ctx.ledger.factionResources.available(500001, 34, ctx.source.stationID), 17);
  const at = travel(ctx, () => !ctx.flight.freightReposition);
  assert.equal(ctx.native.getDockedStationID(ctx.flight), ctx.source.stationID);
  assert.equal(await ctx.logistics.plan(ctx.state, at), 1);
  const job = ctx.eco.jobs[ctx.flight.freightJobID];
  assert.ok(job); assert.equal(job.quantity, 17);
  travel(ctx, () => job.status === "delivered", at);
  assert.equal(ctx.ledger.factionResources.available(500001, 34, ctx.destination.stationID), 17);
});

// Owner decision, 21 October 2026: haulers and their escorts may leave home.
test("foreign endpoints now admit native haulers while unknown systems and broken gate paths refuse", { skip }, () => {
  const ctx = fixture();
  const authority = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(ctx.world);
  const foreign = ctx.catalog.STATIONS.find(s => authority.permits(500002, s.systemID));
  assert.ok(foreign);
  assert.ok(ctx.planner.buildRouteSpec(ctx.source, foreign, 500001));
  const refused = { ...ctx.route, systemIDs: [ctx.source.systemID, foreign.systemID, ctx.destination.systemID] };
  assert.equal(ctx.territorial.allowsRoute(ctx.state, ctx.flight, refused, ctx.world), false);
  assert.equal(ctx.universe.plan.assignFreightRoute(ctx.flight, refused, NOW), false);
  const unknown = { ...ctx.route, systemIDs: [ctx.source.systemID, 39999999, ctx.destination.systemID] };
  assert.equal(ctx.territorial.allowsRoute(ctx.state, ctx.flight, unknown, ctx.world), false);
  const publicRoute = ctx.planner.buildRouteSpec(ctx.source, ctx.destination);
  assert.ok(publicRoute);
  const space = ctx.territorial.freightScope(ctx.state, ctx.world);
  const profile = { ...ctx.native.getFlightLogisticsProfile(ctx.flight),
    allowsDomesticRoute: spec => space.domestic(ctx.flight, spec) };
  assert.equal(ctx.planner.routeSupportsProfile(publicRoute, profile), true,
    "public-market freight inside the same faction space gets the same distance permission");
  assert.equal(ctx.universe.plan.assignFreightRoute(ctx.flight, publicRoute, NOW), true);
  const foreignRoute = ctx.planner.buildRouteSpec(ctx.source, foreign);
  assert.ok(foreignRoute);
  assert.equal(space.domestic(ctx.flight, foreignRoute), false);
  assert.equal(ctx.territorial.allowsRoute(ctx.state, ctx.flight, foreignRoute, ctx.world), true);
});

test("native pirate haulers reach their saved home claim and retain physical route checks outside it", { skip }, () => {
  const ctx = fixture();
  const flight = Object.values(ctx.population.flights).find(f => f.homeFactionID === 500010 &&
    ctx.population.actors[f.actorIDs[0]]?.role === "hauler");
  assert.ok(flight);
  const plan = ctx.territorial.planFor(ctx.population), base = plan.baseFor(flight);
  const route = ctx.planner.buildRouteSpec(ctx.catalog.getStation(60012562), ctx.catalog.getStation(60012574), 500010);
  assert.equal(route.systemIDs.length - 1, 15);
  assert.ok(route.systemIDs.some(id => !base.operatingSystemIDs.includes(id)));
  const scope = ctx.territorial.freightScope(ctx.population, ctx.world);
  assert.equal(scope.domestic(flight, route), true);
  assert.equal(ctx.territorial.allowsRoute(ctx.population, flight, route, ctx.world), true);
  const foreignSystem = ctx.catalog.STATIONS.find(s => !scope.domestic(flight, { systemIDs: [s.systemID] }));
  assert.ok(foreignSystem);
  const outside = { ...route, systemIDs: [route.systemIDs[0], foreignSystem.systemID, route.systemIDs.at(-1)] };
  assert.equal(scope.domestic(flight, outside), false);
  assert.equal(ctx.territorial.allowsRoute(ctx.population, flight, outside, ctx.world),
    outside.systemIDs.every(id => base.operatingSystemIDs.includes(id)), "outside-home permission is still the original base-area rule");
  // Native profiles and the real selector: an empty domestic trip over twelve
  // jumps is admitted without changing the pickup window, load or hull.
  ctx.universe._testing.setRuntimeStateForTest(ctx.population, NOW);
  const profile = { ...ctx.native.getFlightLogisticsProfile(flight), allowsDomesticRoute: spec => scope.domestic(flight, spec) };
  assert.equal(profile.logisticsClass, "feeder");
  const good = ctx.catalog.getGood(34), source = ctx.catalog.getStation(60012562), destination = ctx.catalog.getStation(60012568);
  const cargoRoute = ctx.planner.buildRouteSpec(source, destination, 500010);
  const offer = { good, routeSpec: cargoRoute, sourceStation: source, destinationStation: destination,
    factionLogistics: true, factionID: 500010, sourceAvailable: 17, destinationNeeded: 17,
    sourceUnitPrice: good.priceAnchor, jumps: cargoRoute.systemIDs.length - 1, travelMinutes: 1, score: 1 };
  const pickup = ctx.planner.chooseRepositionForFlight(flight, 60012574, [offer], profile);
  assert.ok(pickup); assert.equal(pickup.repositionJumps, 15);
  flight.phase = "docked"; flight.currentSystemID = ctx.catalog.getStation(60012574).systemID;
  flight.currentNodeIndex = 0; flight.direction = 1;
  assert.equal(ctx.universe.plan.assignFreightRoute(flight, pickup.repositionRouteSpec, NOW), true,
    "the real native route assignment admits the distant home pickup");
  assert.ok(ctx.planner.chooseRepositionForFlight(flight, 60012574, [offer],
    { ...profile, allowsDomesticRoute: null }), "the owner removed the twelve-jump ceiling for every hauler");
});

test("native non-hauler pilots retain their home operating area and haulers retain base hosting checks", { skip }, () => {
  const ctx = fixture();
  const miner = Object.values(ctx.population.flights).find(f => f.homeFactionID === 500001 &&
    ctx.population.actors[f.actorIDs[0]]?.role === "miner" &&
    !ctx.territorial.planFor(ctx.population).baseFor(f).operatingSystemIDs.includes(ctx.source.systemID));
  assert.ok(miner);
  assert.equal(ctx.territorial.allowsRoute(ctx.population, miner, ctx.route, ctx.world), false);
  assert.equal(ctx.territorial.pathFor(ctx.population, miner, ctx.source.systemID, ctx.destination.systemID,
    ctx.world, () => { throw Error("UNRESTRICTED_MINER_PATH"); }), null);
  const home = ctx.world.getStationByID(ctx.flight.operationalBaseStationID);
  assert.equal(ctx.territorial.allowsRoute(ctx.state, ctx.flight, ctx.route, ctx.world), true);
  assert.equal(ctx.territorial.allowsRoute(ctx.state, ctx.flight, ctx.route,
    { ...ctx.world, getStationByID: id => Number(id) === Number(home.stationID)
      ? { ...home, corporationID: -1 } : ctx.world.getStationByID(id) }), false);
});
