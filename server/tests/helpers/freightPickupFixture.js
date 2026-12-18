"use strict";
const assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/";
const now = 1800000000000;
const factionID = 500010, sourceID = 60013261, dockID = 60012568, destinationID = 60012571;

function fixture(t, loads = 3, crews = 5) {
  const catalog = require(root + "livingEconomyCatalog"), planner = require(root + "livingEconomyRoutePlanner");
  const stocks = require(root + "livingCorporationStock"), store = require("../../src/gameStore");
  store.ensureTable(stocks.CORPORATION_STOCK_TABLE);
  assert.equal(store.write(stocks.CORPORATION_STOCK_TABLE, "/", {}).success, true);
  const ledger = stocks.createCorporationStockLedger();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: { scenes: new Map() },
  });
  const population = universe.plan.buildPopulationPlan(1000, now);
  universe._testing.setRuntimeStateForTest(population, now);
  ledger.factionAccess.configure(population);
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, now);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const module = require(root + "livingFactionLogistics"), original = module.createFactionLogistics;
  let native;
  const capture = t.mock.method(module, "createFactionLogistics", services => {
    native = services;
    return original(services);
  });
  economy._testing.buildPulsePort();
  capture.mock.restore();
  assert.ok(native);
  const flights = Object.values(population.flights).filter(flight => flight.homeFactionID === factionID &&
    module.hasCargoHauler(flight, population)).sort((a, b) => a.flightID.localeCompare(b.flightID)).slice(0, crews);
  assert.equal(flights.length, crews, "use existing native hauler crews");
  // These pickup-count cases require equal small trips. New crews now include
  // Tayras, which can legally take this whole three-Badger-load pile at once.
  const small = require("../../src/space/npc/governance/regionalTrafficDoctrineCatalog")
    .getRegionalTrafficDoctrines().find(row => row.doctrineID === "regional_caldari_haulercivilian_v1");
  assert.ok(small);
  for (const flight of flights) {
    for (const id of flight.actorIDs) require("../../src/space/npc/governance/actorLoadout")
      .assignDoctrine(population.actors[id], small,
        { profileID: require(root + "ambientTrafficNpcCatalog").getLivingProfileID(small.doctrineID) });
    flight.logisticsProfile = small.logisticsProfile;
  }
  const working = { ...population, flights: Object.fromEntries(flights.map(flight => [flight.flightID, flight])) };
  for (const flight of flights) {
    const profile = native.getFactionFreightProfile(flight, working);
    assert.equal(profile.fittedProfile.typeName, "Badger", "pin the count fixture's actual carrier");
    assert.equal(profile.fittedProfile.cargoCapacityM3, 4680);
  }
  const good = catalog.getGood(34), route = planner.buildRouteSpec(catalog.getStation(sourceID), catalog.getStation(destinationID), factionID);
  const sized = planner.chooseForFlight(flights[0], sourceID, [{ factionLogistics: true, good, routeSpec: route,
    sourceStation: catalog.getStation(sourceID), destinationStation: catalog.getStation(destinationID),
    sourceAvailable: 100000000, destinationNeeded: 100000000, sourceUnitPrice: good.priceAnchor,
    jumps: route.systemIDs.length - 1, travelMinutes: planner.getEstimatedTravelMinutes(route.systemIDs.length - 1), score: 1,
  }], native.getFactionFreightProfile(flights[0], working));
  assert.ok(sized?.quantity > 0);
  assert.equal(sized.quantity, 421200, "one 90-percent Badger load; never the whole three-load pile");
  const trip = sized.quantity, owner = require(root + "factionProductionOwners").getEmployer(flights[0].homeCorporationID);
  const requests = [{ corporationID: owner.corporationID, stationID: destinationID, typeID: 34,
    remainingQuantity: loads * trip, demandClass: "stock", demandKind: "production_input" }];
  // Isolate this finite pickup demand from unrelated reserve and spare-fit work.
  // Routes, native profiles, stock custody, persistence and arrival remain real.
  const access = ledger.factionAccess.planningSnapshot();
  const planningAccess = { ...access, materialStations: () => [], stations: () => [] };
  const services = { ...native, catalog: { ...catalog, PROCUREMENT_INPUT_GOODS: [] },
    resolveFit: () => null, requirements: () => requests,
    getLedger: () => ({ ...ledger, factionAccess: { ...planningAccess, planningSnapshot: () => planningAccess } }),
  };
  const logistics = original(services);
  function place(flight, stationID) {
    const other = stationID === sourceID ? destinationID : sourceID;
    const spec = planner.buildRouteSpec(catalog.getStation(stationID), catalog.getStation(other), factionID);
    flight.dynamicRouteSpec = spec; flight.routeID = spec.routeID;
    flight.phase = "docked"; flight.currentSystemID = spec.systemIDs[0]; flight.currentNodeIndex = 0; flight.direction = 1;
    assert.equal(native.getDockedStationID(flight), stationID);
  }
  for (const flight of flights) place(flight, dockID);
  function credit(stationID, quantity, token, corporationID = owner.corporationID) {
    assert.equal(ledger.factionResources.credit({ corporationID, stationID,
      token, items: [{ typeID: 34, quantity }] }).success, true);
  }
  if (loads) credit(sourceID, loads * trip, "pickup-fixture-stock");
  function arrive(flight, at = now + 1000) {
    const spec = flight.dynamicRouteSpec;
    flight.currentNodeIndex = spec.systemIDs.length - 1; flight.currentSystemID = spec.systemIDs.at(-1); flight.phase = "docked";
    assert.equal(economy.notifyStationArrival(flight, sourceID, at), true);
    assert.equal(flight.freightReposition, undefined, "arrival releases the empty-trip marker even without cargo");
    assert.equal(native.getDockedStationID(flight), sourceID);
  }
  return { ...services, logistics, ledger, economy, universe, population, working, state, flights, trip, owner, requests,
    native, place, credit, arrive, repos: () => flights.filter(flight => flight.freightReposition?.status === "enroute") };
}

module.exports = { fixture };

if (require.main === module) {
  require("./testEnv")({ livingEconomy: true });
  assert.equal(require("./referenceData").linkWorldData().available, true);
  saveAndReload().catch(error => { console.error(error); process.exitCode = 1; });
}

async function saveAndReload() {
  const f = fixture({ mock: require("node:test").mock }); await f.logistics.plan(f.working, now);
  assert.equal(f.repos().length, 3);
  const populationStore = require(root + "livingUniverseState"), economyStore = require(root + "livingEconomyState");
  assert.equal(populationStore.writeState(f.population).success, true);
  assert.equal(economyStore.writeState(f.state).success, true);
  assert.equal(require("../../src/gameStore").flushAllSync().success, true);
  const savedPopulation = populationStore.readState(), savedEconomy = economyStore.readState({ strict: true });
  const ids = f.flights.map(flight => flight.flightID);
  const working = { ...savedPopulation, flights: Object.fromEntries(ids.map(id => [id, savedPopulation.flights[id]])) };
  assert.equal(Object.values(working.flights).filter(flight => flight.freightReposition?.status === "enroute").length, 3);
  const restored = require(root + "livingFactionLogistics").createFactionLogistics({ ...f,
    getState: () => savedEconomy,
  });
  assert.equal(await restored.plan(working, now + 1000), 0);
  assert.equal(Object.values(working.flights).filter(flight => flight.freightReposition?.status === "enroute").length, 3);
  console.log("WARM_PICKUP_SAVE=" + JSON.stringify({
    storeRoot: process.env.EVEJS_TEST_STORE_ROOT, ids, requests: f.requests, now: now + 1000,
  }));
}
