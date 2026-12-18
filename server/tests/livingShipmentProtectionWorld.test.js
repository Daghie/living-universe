"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/", NOW = 1800000000000;
let template, templateRoutes;

async function fixture({ domestic = false } = {}) {
  const catalog = require(root + "livingEconomyCatalog"), planner = require(root + "livingEconomyRoutePlanner");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.clear();
  let marketCalls = 0;
  // This fixture never pulses the public economy. A forbidden call fails in
  // process, before a socket could reach the played market's default port.
  const marketDaemonClient = { call() { marketCalls++; throw Error("WORLD_FIXTURE_PUBLIC_MARKET_FORBIDDEN"); } };
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, marketDaemonClient });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: space,
    config: { livingConflictEnabled: true } });
  if (!template) {
    template = universe.plan.buildPopulationPlan(5000, NOW);
    templateRoutes = [...new Set(Object.values(template.flights).map(f => f.routeID))]
      .map(id => universe.plan.getRouteDefinition(id)).filter(Boolean);
  }
  const population = structuredClone(template), factionID = 500010;
  const source = catalog.getStation(60012568);
  const destination = catalog.getStation(60013261);
  let route = planner.buildRouteSpec(source, destination, factionID);
  assert.ok(route); assert.notEqual(route.riskBand, "highsec");
  const hauler = Object.values(population.flights).find(f => f.homeFactionID === factionID &&
    require(root + "livingFactionLogistics").hasCargoHauler(f, population) &&
    require(root + "livingTerritorialPopulation").allowsRoute(population, f, route));
  assert.ok(hauler, "an existing authored pirate cargo wing has this legal route");
  const guards = Object.values(population.flights).filter(f => f.homeFactionID === factionID &&
    require(root + "livingSpecialtyProtection").employer(f)?.specialty === "escort" && f.homeSystemID !== source.systemID);
  assert.ok(guards.length >= 2, `two actual distant escort reserves exist in the first-boot plan: ${JSON.stringify({ source, guards: guards.map(g => [g.flightID, g.homeSystemID]) })}`);
  const foreign = Object.values(population.flights).find(f => f.homeFactionID !== factionID &&
    require(root + "livingSpecialtyProtection").employer(f)?.pirate);
  assert.ok(foreign);
  const selected = [hauler, ...guards.slice(0, 2), foreign];
  const ids = new Set(selected.flatMap(f => f.actorIDs));
  const state = require("./helpers/livingWorld").buildUniverseState({
    actors: Object.values(population.actors).filter(a => ids.has(a.actorID)), flights: selected,
    corporateTerritories: population.corporateTerritories, nowMs: NOW });
  universe._testing.setRuntimeStateForTest(state, NOW);
  universe._testing.setRouteDefinitionsForTest(templateRoutes);
  ledger.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, NOW).issued, ids.size);
  const economyState = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(economyState, NOW);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort();
  hauler.phase = "docked"; hauler.currentSystemID = source.systemID; hauler.currentNodeIndex = 0; hauler.direction = 1;
  hauler.dynamicRouteSpec = route; hauler.routeID = route.routeID; hauler.nextTransitionAtMs = NOW;
  ledger.factionResources.credit({ corporationID: hauler.homeCorporationID, stationID: source.stationID,
    factionStation: true, token: `finite-input:${domestic}`, items: [{ typeID: 34, quantity: 200010 }] });
  economy._testing.applyStockInputPlan({ rows: [{ demandKind: "production_input", demandClass: "stock",
    corporationID: hauler.homeCorporationID, stationID: destination.stationID, typeID: 34, remainingQuantity: 10 }], stats: {} });
  await port.factionLogistics.plan({ ...state, flights: { [hauler.flightID]: hauler } }, NOW);
  const job = economyState.jobs[hauler.freightJobID];
  assert.ok(job, JSON.stringify(economyState.stageFailures));
  assert.equal(job.sourceStationID, source.stationID); assert.equal(job.destinationStationID, destination.stationID);
  assert.equal(job.quantity, 10); assert.equal(job.status, "in_transit");
  if (!domestic) {
    // Direct stock shipments in this fresh plan stay inside Venal. Exercise
    // an exposed trip on real gates from its existing authored hunting route;
    // retain the real planner's job, fit, station permissions and finite cargo.
    route = { ...route, routeID: `fixture_exposed_${route.routeID}`,
      systemIDs: [30001269, 30001273, 30001280, 30001281, 30000872,
        30001281, 30001280, 30001273, 30001286, 30001290], warpLegsAU: null };
    const world = require("../src/space/worldData");
    for (let i = 1; i < route.systemIDs.length; i++) {
      assert.ok(world.getStargatesForSystem(route.systemIDs[i - 1])
        .some(g => g.destinationSolarSystemID === route.systemIDs[i]));
      assert.ok(world.getStargatesForSystem(route.systemIDs[i])
        .some(g => g.destinationSolarSystemID === route.systemIDs[i - 1]));
    }
    const claim = new Set(state.corporateTerritories.corporations
      .find(c => c.corporationID === hauler.homeCorporationID).pirateTerritory.claimedSystemIDs);
    assert.ok(route.systemIDs.some(id => !claim.has(id)));
    assert.equal(require(root + "livingTerritorialPopulation").allowsRoute(state, hauler, route), true);
    assert.equal(universe.plan.assignFreightRoute(hauler, route, NOW), true);
    job.routeID = route.routeID; job.routeSpec = route; job.jumps = route.systemIDs.length - 1;
  }
  return { universe, economy, state, economyState, ledger, port, hauler, guards: selected.slice(1, 3), foreign,
    source, destination, job, space, marketCalls: () => marketCalls,
    routes: [...templateRoutes, universe.plan.getRouteDefinition(hauler.routeID)] };
}

function travel(ctx, until, start) {
  let now = start;
  for (let step = 0; step < 1000 && !until(); step++) {
    ctx.universe.protection.tick(now);
    for (const guard of [...ctx.guards, ctx.foreign]) if (guard.missionJourney) {
      const territory = require(root + "livingTerritorialPopulation"), world = require("../src/space/worldData");
      territory.runFlight(ctx.state, guard, ctx.universe.plan.getRouteDefinition(guard.routeID), world, now,
        () => ctx.universe.journeys.tick(ctx.space, guard, now), () => {});
    }
    const f = ctx.hauler;
    ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(f.routeID), f, now);
    ctx.port.factionLogistics.reconcile(ctx.state, now);
    const pending = [f, ...ctx.guards.filter(g => g.missionJourney)]
      .map(g => Number(g.nextTransitionAtMs)).filter(at => at > now);
    now = pending.length ? Math.max(now + 1000, Math.min(...pending)) : now + 1000;
  }
  assert.ok(until(), JSON.stringify({ phase: ctx.hauler.phase, reason: ctx.hauler.lastTransitionReason,
    cargo: ctx.job.status, guards: ctx.guards.map(g => ({ phase: g.phase, error: g.lastError, j: g.missionJourney })) }));
  return now;
}

test("real pirate cargo waits, survives a store reload, delivers exactly once and returns with its distant wing", { skip }, async (t) => {
  let ctx = await fixture();
  for (const guard of ctx.guards) guard.missionID = "other-fixture-operation";
  const f = ctx.hauler, cargo = () => f.actorIDs.flatMap(id => ctx.economy.getActorCargo(ctx.state.actors[id], f));
  const held = structuredClone(cargo());
  assert.equal(held.reduce((n, row) => n + row.quantity, 0), 10);
  for (let minute = 0; minute < 120; minute++) {
    const now = NOW + minute * 60000;
    ctx.universe.protection.tick(now);
    ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(f.routeID), f, now);
    assert.equal(f.phase, "docked"); assert.equal(f.lastTransitionReason, "waiting-for-escort");
    assert.equal(f.securityAssignment, undefined); assert.deepEqual(cargo(), held);
  }
  assert.equal(Boolean(ctx.foreign.missionJourney), false, "another faction's ready reserve cannot answer");
  assert.equal(Object.keys(ctx.economyState.jobs).length, 1);
  const universeStore = require(root + "livingUniverseState"), economyStore = require(root + "livingEconomyState");
  assert.equal(universeStore.writeState(ctx.state).success, true);
  assert.equal(economyStore.writeState(ctx.economyState).success, true);
  const restored = universeStore.readState(), restoredEconomy = economyStore.readState();
  assert.deepEqual(restored.flights[f.flightID].shipmentEscort, f.shipmentEscort);
  assert.deepEqual(restoredEconomy.jobs[ctx.job.jobID].carrierCargoByActorID, ctx.job.carrierCargoByActorID);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.factionAccess.configure(restored);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("RESTART_PUBLIC_MARKET_FORBIDDEN"); } } });
  economy._testing.setRuntimeStateForTest(restoredEconomy, NOW);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: ctx.space,
    livingEconomyRuntime: economy, corporationStockLedger: ledger, config: { livingConflictEnabled: true } });
  universe._testing.setRuntimeStateForTest(restored, NOW); universe._testing.setRouteDefinitionsForTest(ctx.routes);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  ctx = { ...ctx, universe, economy, ledger, state: restored, economyState: restoredEconomy,
    hauler: restored.flights[f.flightID], guards: ctx.guards.map(g => restored.flights[g.flightID]),
    foreign: restored.flights[ctx.foreign.flightID], job: restoredEconomy.jobs[ctx.job.jobID], port: economy._testing.buildPulsePort() };
  assert.equal(ledger.factionResources.getOperation(ctx.hauler.homeCorporationID, ctx.job.jobID).status, "in-transit");
  assert.equal(ledger.factionResources.available(ctx.hauler.homeFactionID, 34, ctx.destination.stationID), 0);
  assert.deepEqual(ctx.hauler.actorIDs.flatMap(id => economy.getActorCargo(restored.actors[id], ctx.hauler)), held);
  delete ctx.guards[0].missionID;
  universe.protection.tick(NOW + 120 * 60000);
  assert.deepEqual(ctx.hauler.securityAssignment.flightIDs, [ctx.guards[0].flightID]);
  assert.notEqual(ctx.guards[0].currentSystemID, ctx.hauler.currentSystemID);
  let now = travel(ctx, () => ctx.hauler.phase === "virtual_departure", NOW + 120 * 60000 + 1000);
  assert.equal(ctx.guards[0].currentSystemID, ctx.source.systemID);
  now = travel(ctx, () => ctx.job.status === "delivered", now + 1000);
  assert.ok(ctx.hauler.shipmentEscort); assert.ok(ctx.hauler.securityAssignment);
  assert.equal(ledger.factionResources.available(ctx.hauler.homeFactionID, 34, ctx.destination.stationID), 10);
  assert.deepEqual(ctx.hauler.actorIDs.flatMap(id => economy.getActorCargo(restored.actors[id], ctx.hauler)), []);
  ctx.port.factionLogistics.reconcile(ctx.state, now + 1);
  assert.equal(ledger.factionResources.available(ctx.hauler.homeFactionID, 34, ctx.destination.stationID), 10);
  now = travel(ctx, () => !ctx.hauler.shipmentEscort, now + 1000);
  assert.equal(ctx.hauler.phase, "docked"); assert.equal(ctx.hauler.currentSystemID, ctx.source.systemID);
  assert.equal(ctx.hauler.securityAssignment, null);
  travel(ctx, () => !ctx.guards[0].missionJourney, now + 1000);
  assert.equal(ctx.guards[0].phase, "docked"); assert.equal(ctx.guards[0].currentSystemID, ctx.guards[0].homeSystemID);
  assert.equal(ctx.marketCalls(), 0);
  t.diagnostic(`waited 120 simulated minutes; cargo=10; delivered=10; returned wing=${ctx.guards[0].flightID}`);
});

test("a real destruction of the called pirate wing requests the next free distant wing", { skip }, async () => {
  const ctx = await fixture(); ctx.guards[1].missionID = "other-fixture-operation";
  ctx.universe.protection.tick(NOW);
  assert.deepEqual(ctx.hauler.securityAssignment.flightIDs, [ctx.guards[0].flightID]);
  const first = ctx.guards[0];
  ctx.universe.journeys.tick(ctx.space, first, first.nextTransitionAtMs);
  for (const id of first.actorIDs) {
    const actor = ctx.state.actors[id];
    assert.equal(ctx.universe.machines.recordShipDestruction(actor, "physical", {
      encounterID: "escort-approach-loss", systemID: first.currentSystemID, nowMs: NOW + 1000 }), true);
  }
  assert.equal(ctx.universe.protection.power(first), 0);
  delete ctx.guards[1].missionID; ctx.universe.protection.tick(NOW + 10000);
  assert.deepEqual(ctx.hauler.securityAssignment.flightIDs, [ctx.guards[1].flightID]);
  assert.equal(ctx.universe.protection.hold(ctx.hauler, NOW + 10001), true);
  travel(ctx, () => ctx.hauler.phase === "virtual_departure", NOW + 11000);
  assert.equal(ctx.guards[1].currentSystemID, ctx.source.systemID);
});

test("a real home-region pirate cargo trip leaves its source immediately without an escort call", { skip }, async () => {
  const ctx = await fixture({ domestic: true });
  ctx.universe.protection.tick(NOW);
  assert.equal(ctx.hauler.shipmentEscort, undefined); assert.equal(ctx.hauler.securityAssignment, undefined);
  assert.ok(ctx.guards.every(g => !g.missionJourney));
  ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(ctx.hauler.routeID), ctx.hauler, NOW + 1000);
  assert.equal(ctx.hauler.phase, "virtual_departure");
});
