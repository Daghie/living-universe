"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { emptyShelf } = require("./helpers/deploymentStock");

// The whole path for one grounded pilot of an empire faction: it is waiting with
// an empty shelf at home, a same-faction station holds two complete fits, a
// hauler of that faction freights the fit across, the delivery settles, and the
// pilot draws the complete fit and its flight may undock. Every unit is conserved
// and nothing is granted along the way.

const root = "../src/space/npc/ambientTraffic/";
const T = 1700000000000;

test("a grounded pilot's whole fit, the crated hull included, is freighted from same-faction stock; no partial fit is drawn", {
  skip: reference.available ? false : reference.reason, timeout: 170000,
}, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, T);
  universe._testing.setRuntimeStateForTest(population, T);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, T);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort();
  const ledger = port.getCorporationStockLedger();
  ledger.clear();
  ledger.factionAccess.configure(population);
  const pool = ledger.factionResources;
  universe.machines.ensureCorporationStockGenesis(population, T);

  const catalog = require(root + "livingEconomyCatalog");
  const planner = require(root + "livingEconomyRoutePlanner");
  const territory = require(root + "livingTerritorialPopulation");
  const employers = require(root + "factionProductionOwners");
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));

  // A pilot of an empire faction flying on its own, a hauler of that faction, and a
  // second station of that faction that can lend: chosen so a legal route exists.
  let scene = null;
  const pilots = Object.values(population.actors).filter(actor => !employers.getEmployer(actor.corporationID)?.pirate &&
    actor.stockDrawn === true && population.flights[actor.flightID]?.family === "miner");
  const haulers = Object.values(population.flights).filter(flight => flight.family === "hauler" &&
    !employers.getEmployer(flight.homeCorporationID)?.pirate);
  search: for (const pilot of pilots.slice(0, 60)) {
    const home = catalog.getStation(pilot.homeStationID);
    if (!home) continue;
    const employer = employers.getEmployer(pilot.corporationID);
    for (const hauler of haulers.filter(flight => flight.homeFactionID === employer.factionID)) {
      const sourceID = hauler.operationalBaseStationID;
      if (!sourceID || sourceID === pilot.homeStationID) continue;
      const source = catalog.getStation(sourceID);
      if (!source || !ledger.factionAccess.authorizeTransport(employer, sourceID) ||
          !ledger.factionAccess.authorizeTransport(employer, pilot.homeStationID)) continue;
      const route = planner.buildRouteSpec(source, home, employer.factionID);
      if (route && territory.allowsRoute(population, hauler, route)) { scene = { pilot, hauler, sourceID, route, employer }; break search; }
    }
  }
  assert.ok(scene, "a pilot, a same-faction hauler and a legal route between their stations exist");
  const { pilot, hauler, sourceID, employer } = scene;
  const fit = resolveFit(pilot);
  assert.ok(fit && fit.items.length > 0);
  const factionID = employer.factionID;
  const home = pilot.homeStationID;

  // The pilot has lost its ship and its station has nothing for it; another
  // station of the faction holds two complete fits that nobody there needs.
  const flight = population.flights[pilot.flightID];
  pilot.stockDrawn = false; pilot.stockReservationID = null; pilot.stockGeneration = 1;
  pilot.awaitingStockShipTypeID = pilot.shipTypeID; pilot.awaitingStockSinceMs = T;
  emptyShelf(ledger, pilot);
  for (const item of fit.items) assert.equal(pool.available(factionID, item.typeID, home), 0, `home shelf empty for ${item.typeID}`);
  for (const item of fit.items) {
    pool.credit({ corporationID: pilot.corporationID, stationID: sourceID, token: `lend:${item.typeID}`,
      items: [{ typeID: item.typeID, quantity: item.quantity * 2 + pool.available(factionID, item.typeID, sourceID) > 0 ? item.quantity * 2 : 0 }] });
  }
  const held = station => fit.items.map(item => pool.available(factionID, item.typeID, station));
  const totalUnits = () => fit.items.map((item, index) => held(home)[index] + held(sourceID)[index]);
  const sourceBefore = held(sourceID);

  // The hauler starts docked at the lending station with a route to the pilot's.
  hauler.phase = "docked"; hauler.currentNodeIndex = 0; hauler.direction = 1; hauler.freightJobID = null;
  const src = catalog.getStation(sourceID), dst = catalog.getStation(home);
  const dock = () => {
    hauler.phase = "docked"; hauler.currentSystemID = src.systemID; hauler.currentNodeIndex = 0; hauler.direction = 1;
    hauler.dynamicRouteSpec = planner.buildRouteSpec(src, dst, factionID); hauler.routeID = hauler.dynamicRouteSpec.routeID;
    hauler.freightReposition = null; hauler.freightJobID = null;
  };
  dock();
  const working = { ...population, flights: { [hauler.flightID]: hauler, [flight.flightID]: flight } };
  assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, T), true, "the pilot's flight is held for want of a hull");

  // One job per pass; each is carried across and settled. The fit has a handful of item types.
  let now = T + 1000;
  const beforeTotals = totalUnits();
  for (let pass = 0; pass < fit.items.length * 3 && held(home).some((quantity, index) => quantity < fit.items[index].quantity); pass += 1) {
    dock();
    await port.factionLogistics.plan(working, now);
    const job = Object.values(state.jobs).find(row => row.status === "in_transit" && row.assignedFlightID === hauler.flightID);
    if (!job) break;
    assert.equal(job.sourceStationID, sourceID);
    assert.equal(job.destinationStationID, home);
    // In custody in transit: the units have left the source and are not usable at home.
    const inTransit = Object.values(state.jobs).filter(row => row.status === "in_transit")
      .reduce((sums, row) => { sums[row.typeID] = (sums[row.typeID] || 0) + row.quantity; return sums; }, {});
    fit.items.forEach((item, index) => assert.equal(totalUnits()[index] + (inTransit[item.typeID] || 0), beforeTotals[index]));
    hauler.currentNodeIndex = hauler.dynamicRouteSpec.systemIDs.length - 1;
    hauler.currentSystemID = hauler.dynamicRouteSpec.systemIDs.at(-1);
    assert.equal(economy.notifyStationArrival(hauler, home, now + 500), true);
    port.factionLogistics.reconcile(working, now + 1000);
    port.factionLogistics.reconcile(working, now + 1001);
    assert.equal(job.status, "delivered");
    now += 5000;
  }
  const hullIndex = fit.items.findIndex(item => item.typeID === pilot.shipTypeID);
  const hullVolume = require(root + "livingFactionLogistics").logisticsGood(catalog, pilot.shipTypeID).volume;
  fit.items.forEach((item, index) => {
    assert.ok(held(home)[index] >= item.quantity, `the hull, modules and ammunition arrived for ${item.typeID}`);
    assert.ok(held(home)[index] <= item.quantity * 2, "no more than the two lent fits arrived");
  });
  // The hull rides crated (#288, owner decision 6 Oct 2026): a hauler carries a ship at
  // its packaged volume, in its hold like any other item of the fit, never assembled.
  assert.ok(hullIndex >= 0, "the fit names its hull");
  const item = require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(pilot.shipTypeID);
  assert.equal(hullVolume, require("../src/services/inventory/itemStore").getPackagedVolumeForType(pilot.shipTypeID, item),
    "the hull is sized as a crate");
  assert.ok(hullVolume < Number(item.volume), `the crate (${hullVolume}) is smaller than the assembled hull (${item.volume})`);
  const hullJobs = Object.values(state.jobs).filter(job => job.typeID === pilot.shipTypeID);
  assert.ok(hullJobs.length > 0, "a hauler carried the hull");
  for (const job of hullJobs) {
    assert.equal(job.status, "delivered");
    assert.equal(job.assignedFlightID, hauler.flightID);
    assert.equal(job.cargoVolume, job.quantity * hullVolume);
    assert.ok(job.cargoVolume <= job.cargoCapacityM3 * hauler.actorIDs.length, "the crates fit the wing's holds");
  }
  assert.deepEqual(totalUnits(), beforeTotals, "nothing was created or destroyed on the way");
  assert.equal(universe.machines.retryGroundedStockDraw(pilot, now + 2), true, "the complete fit is drawn at home");
  assert.equal(pilot.stockDrawn, true);
  assert.ok(!Number(pilot.awaitingStockShipTypeID));
  assert.equal(universe.machines.shouldHoldFlightAwaitingStock(flight, now + 300000), false, "the flight may undock");
});
