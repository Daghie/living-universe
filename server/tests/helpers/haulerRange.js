"use strict";
const assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/", NOW = 1800000000000;
let template, templateRoutes;
function fixture({ berthStationID = 60012745, destinationStationID = 60013069 } = {}) {
  const catalog = require(root + "livingEconomyCatalog"), planner = require(root + "livingEconomyRoutePlanner");
  const territory = require(root + "livingTerritorialPopulation"), world = require("../../src/space/worldData");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("HAULER_RANGE_PUBLIC_MARKET_FORBIDDEN"); } } });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ livingEconomyRuntime: economy,
    corporationStockLedger: ledger, spaceRuntime: space, config: { livingConflictEnabled: true } });
  if (!template) {
    template = universe.plan.buildPopulationPlan(5000, NOW);
    templateRoutes = [...new Set(Object.values(template.flights).map(f => f.routeID))]
      .map(id => universe.plan.getRouteDefinition(id)).filter(Boolean);
  }
  const population = structuredClone(template), factionID = 500011;
  ledger.factionAccess.configure(population);
  const pi = require("../../src/_secondary/planetaryOperators/runtime").createDefault({ factions: () => [factionID] });
  assert.equal(pi.pass({ ledger, livingState: population, nowMs: NOW }).success, true);
  pi.pass({ ledger, livingState: population, nowMs: NOW + 72 * 3600000 });
  const lanes = ledger.factionResources.planetary.listLanes(factionID)
    .filter(row => Number(row.berthStationID) === berthStationID && row.available > 0);
  assert.ok(lanes.length, `fresh Angel PI production at berth ${berthStationID}`);
  const lane = lanes.find(row => catalog.getGood(row.typeID)?.name === "Synthetic Synapses") || lanes[0];
  const hauler = Object.values(population.flights).find(f => f.homeFactionID === factionID &&
    require(root + "livingFactionLogistics").hasCargoHauler(f, population));
  const guards = Object.values(population.flights).filter(f => f.homeFactionID === factionID &&
    require(root + "livingSpecialtyProtection").employer(f)?.specialty === "escort").slice(0, 2);
  assert.ok(hauler); assert.equal(guards.length, 2);
  const ids = new Set([hauler, ...guards].flatMap(f => f.actorIDs));
  const state = require("./livingWorld").buildUniverseState({ actors: Object.values(population.actors).filter(a => ids.has(a.actorID)),
    flights: [hauler, ...guards], corporateTerritories: population.corporateTerritories, nowMs: NOW });
  universe._testing.setRuntimeStateForTest(state, NOW); universe._testing.setRouteDefinitionsForTest(templateRoutes);
  ledger.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, NOW).issued, ids.size);
  const eco = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(eco, NOW);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const destination = catalog.getStation(destinationStationID), source = catalog.getStation(berthStationID);
  const quantity = Math.min(3, lane.available);
  const requests = [{ corporationID: world.getStationByID(destinationStationID).corporationID, stationID: destinationStationID, typeID: lane.typeID,
    remainingQuantity: quantity, demandKind: "production_input", demandClass: "stock" }];
  hauler.phase = "docked"; hauler.currentNodeIndex = 0; hauler.direction = 1; hauler.nextTransitionAtMs = NOW;
  const ctx = { universe, economy, state, population, eco, ledger, hauler, guards, source, destination,
    quantity, lane, space, world, territory, planner, catalog, requests };
  return Object.assign(ctx, logisticsFor(ctx));
}

function logisticsFor(ctx) {
  const { economy, ledger, catalog, requests, lane } = ctx;
  const logisticsModule = require(root + "livingFactionLogistics"), create = logisticsModule.createFactionLogistics;
  let native;
  logisticsModule.createFactionLogistics = services => { native = services; return create(services); };
  try { economy._testing.buildPulsePort(); } finally { logisticsModule.createFactionLogistics = create; }
  const access = ledger.factionAccess.planningSnapshot();
  const planningAccess = { ...access, materialStations: () => [], stations: () => [] };
  const pool = ledger.factionResources;
  const logistics = create({ ...native, catalog: { ...catalog, PROCUREMENT_INPUT_GOODS: [] }, resolveFit: () => null,
    requirements: () => requests,
    getLedger: () => ({ ...ledger, factionResources: { ...pool,
      listPlanetaryHoldings: () => ctx.allHoldings ? pool.listPlanetaryHoldings() :
        pool.listPlanetaryHoldings().filter(row => row.planetID === lane.planetID && row.typeID === lane.typeID) },
      factionAccess: { ...planningAccess, planningSnapshot: () => planningAccess } }) });
  return { native, logistics };
}
function restore(ctx, now) {
  const universeStore = require(root + "livingUniverseState"), economyStore = require(root + "livingEconomyState");
  assert.equal(universeStore.writeState(ctx.state).success, true);
  assert.equal(economyStore.writeState(ctx.eco).success, true);
  assert.equal(require("../../src/gameStore").flushAllSync().success, true);
  const state = universeStore.readState(), eco = economyStore.readState({ strict: true });
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(state);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("SAVED_HAULER_RANGE_PUBLIC_MARKET_FORBIDDEN"); } } });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ livingEconomyRuntime: economy,
    corporationStockLedger: ledger, spaceRuntime: ctx.space, config: { livingConflictEnabled: true } });
  universe._testing.setRuntimeStateForTest(state, now); universe._testing.setRouteDefinitionsForTest(templateRoutes);
  economy._testing.setRuntimeStateForTest(eco, now);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const hauler = state.flights[ctx.hauler.flightID], guards = ctx.guards.map(g => state.flights[g.flightID]);
  assert.equal(universe.plan.assignFreightRoute(hauler, hauler.dynamicRouteSpec, now, { preserveProgress: true }), true);
  const restored = { ...ctx, universe, economy, state, eco, ledger, hauler, guards };
  return Object.assign(restored, logisticsFor(restored));
}

async function travel(ctx, until, start = NOW, { plan = true } = {}) {
  let now = start;
  for (let step = 0; step < 3000 && !until(); step++) {
    ctx.universe.protection.tick(now);
    for (const guard of ctx.guards) if (guard.missionJourney) {
      ctx.territory.runFlight(ctx.state, guard, ctx.universe.plan.getRouteDefinition(guard.routeID), ctx.world, now,
        () => ctx.universe.journeys.tick(ctx.space, guard, now), () => { throw Error("ESCORT_ROUTE_REFUSED"); });
    }
    const f = ctx.hauler;
    ctx.territory.runFlight(ctx.state, f, ctx.universe.plan.getRouteDefinition(f.routeID), ctx.world, now,
      () => ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(f.routeID), f, now),
      () => { throw Error("HAULER_ROUTE_REFUSED"); });
    ctx.logistics.reconcile(ctx.state, now);
    if (plan && !f.freightJobID && !f.freightReposition && !f.shipmentEscort?.returning && f.phase === "docked") {
      await ctx.logistics.plan(ctx.state, now);
    }
    const pending = [f, ...ctx.guards.filter(g => g.missionJourney)]
      .map(g => Number(g.nextTransitionAtMs)).filter(at => at > now);
    now = pending.length ? Math.max(now + 1000, Math.min(...pending)) : now + 1000;
  }
  assert.ok(until(), JSON.stringify({ phase: ctx.hauler.phase, reason: ctx.hauler.lastTransitionReason,
    trip: ctx.hauler.shipmentEscort, cargo: ctx.eco.jobs, failures: ctx.eco.stageFailures,
    guards: ctx.guards.map(g => ({ phase: g.phase, error: g.lastError, j: g.missionJourney })) }));
  return now;
}
module.exports = { fixture, travel, restore, NOW };
