"use strict";

const assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/";
const NOW = 1800000000000;
let template;

function fixture({ pickup = false, quantity = 17, hullDoctrineID = null } = {}) {
  const catalog = require(root + "livingEconomyCatalog");
  const planner = require(root + "livingEconomyRoutePlanner");
  const territorial = require(root + "livingTerritorialPopulation");
  const world = require("../../src/space/worldData");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("DOMESTIC_FREIGHT_PUBLIC_MARKET_FORBIDDEN"); } },
  });
  const space = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: space,
  });
  template ||= universe.plan.buildPopulationPlan(1000, NOW);
  const population = structuredClone(template);
  ledger.factionAccess.configure(population);
  const logisticsModule = require(root + "livingFactionLogistics");
  const flight = Object.values(population.flights).find(f => f.homeFactionID === 500001 &&
    logisticsModule.hasCargoHauler(f, population));
  assert.ok(flight, "use a native empire hauler crew");
  const base = territorial.planFor(population).baseFor(flight);
  const stations = ledger.factionAccess.materialStations().filter(s => s.factionID === flight.homeFactionID)
    .map(s => catalog.getStation(s.stationID)).filter(Boolean);
  let source, destination, route, pickupDock;
  for (const from of stations) {
    if (base.operatingSystemIDs.includes(from.systemID)) continue;
    if (pickup) {
      const paths = require(root + "livingEmpireTerritory").forWorld(world)
        .area(flight.homeFactionID, from.systemID, Infinity);
      pickupDock = world.getStations().find(s => (paths.get(Number(s.solarSystemID))?.length || 0) > 13);
      if (!pickupDock) continue;
    }
    for (const to of stations) {
      if (base.operatingSystemIDs.includes(to.systemID)) continue;
      const spec = planner.buildRouteSpec(from, to, flight.homeFactionID);
      if (spec?.systemIDs.length !== 6) continue;
      source = from; destination = to; route = spec; break;
    }
    if (route) break;
  }
  assert.ok(route, "five real domestic gate jumps between two stations outside the crew's home area");
  const ids = new Set(flight.actorIDs);
  const state = require("./livingWorld").buildUniverseState({
    actors: Object.values(population.actors).filter(a => ids.has(a.actorID)), flights: [flight],
    corporateTerritories: population.corporateTerritories, nowMs: NOW,
  });
  if (hullDoctrineID) {
    const doctrine = require("../../src/space/npc/governance/npcCatalogRegistry").listAllDoctrines()
      .flatMap(row => row.doctrines).find(row => row.doctrineID === hullDoctrineID);
    assert.ok(doctrine);
    for (const actor of Object.values(state.actors)) {
      require("../../src/space/npc/governance/actorLoadout").assignDoctrine(actor, doctrine,
        { profileID: require(root + "ambientTrafficNpcCatalog").getLivingProfileID(hullDoctrineID) });
      actor.logisticsProfile = doctrine.logisticsProfile;
    }
    flight.logisticsProfile = doctrine.logisticsProfile;
  }
  universe._testing.setRuntimeStateForTest(state, NOW);
  ledger.factionAccess.configure(state);
  if (hullDoctrineID) {
    // The larger carrier is deliberate finite fixture supply. #287's small
    // starter entitlement must not create the Bustard needed by this probe.
    const lead = state.actors[flight.actorIDs[0]];
    const fit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../../src/space/npc/npcData"))(lead);
    assert.ok(fit);
    assert.equal(ledger.factionResources.credit({ corporationID: lead.corporationID, stationID: lead.homeStationID,
      token: "domestic-finite-larger-fit", items: fit.items }).success, true);
  }
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, NOW).issued, ids.size);
  const eco = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(eco, NOW);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  let native;
  const create = logisticsModule.createFactionLogistics;
  logisticsModule.createFactionLogistics = services => { native = services; return create(services); };
  try { economy._testing.buildPulsePort(); } finally { logisticsModule.createFactionLogistics = create; }
  assert.ok(native);
  const requests = [{ corporationID: flight.homeCorporationID, stationID: destination.stationID,
    typeID: 34, remainingQuantity: quantity, demandClass: "stock", demandKind: "production_input" }];
  const access = ledger.factionAccess.planningSnapshot();
  const planningAccess = { ...access, materialStations: () => [], stations: () => [] };
  const logistics = create({ ...native, catalog: { ...catalog, PROCUREMENT_INPUT_GOODS: [] },
    resolveFit: () => null, requirements: () => requests,
    getLedger: () => ({ ...ledger, factionAccess: { ...planningAccess, planningSnapshot: () => planningAccess } }),
  });
  const sourceOwner = ledger.factionAccess.materialStations().find(s => s.stationID === source.stationID);
  assert.equal(ledger.factionResources.credit({ corporationID: sourceOwner.corporationID,
    stationID: source.stationID, token: "domestic-freight-fixture-stock",
    items: [{ typeID: 34, quantity }] }).success, true);
  const dock = pickup ? catalog.getStation(pickupDock.stationID) : source;
  const dockRoute = pickup ? planner.buildRouteSpec(dock, source, flight.homeFactionID) : route;
  flight.dynamicRouteSpec = dockRoute; flight.routeID = dockRoute.routeID;
  flight.phase = "docked"; flight.currentSystemID = dock.systemID; flight.currentNodeIndex = 0; flight.direction = 1;
  flight.nextTransitionAtMs = NOW;
  assert.equal(native.getDockedStationID(flight), dock.stationID);
  assert.equal(native.getFlightLogisticsProfile(flight).logisticsClass, hullDoctrineID ? "secure" : "feeder");
  return { state, population, eco, economy, universe, ledger, native, logistics, flight, base,
    source, destination, route, dock, requests, quantity, space, world, planner, catalog, territorial };
}

function travel(ctx, until, start = NOW) {
  let now = start;
  for (let step = 0; step < 500 && !until(); step++) {
    const flight = ctx.flight;
    ctx.territorial.runFlight(ctx.state, flight, ctx.universe.plan.getRouteDefinition(flight.routeID), ctx.world, now,
      () => ctx.universe.machines.tickVirtual(ctx.space, ctx.universe.plan.getRouteDefinition(flight.routeID), flight, now),
      () => { throw Error("DOMESTIC_FREIGHT_TERRITORY_HELD"); });
    ctx.logistics.reconcile(ctx.state, now);
    now = Math.max(now + 1000, Number(flight.nextTransitionAtMs) || 0);
  }
  assert.ok(until(), JSON.stringify({ phase: ctx.flight.phase, error: ctx.flight.lastError,
    job: ctx.eco.jobs[ctx.flight.freightJobID], current: ctx.flight.currentSystemID }));
  return now;
}

module.exports = { fixture, travel, NOW };
