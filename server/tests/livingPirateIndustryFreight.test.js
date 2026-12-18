"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const NOW = 1_790_938_200_000;
const PICKS = [
  [500010, 1000127, 60012568, 60012571, 60012556],
  [500011, 1000138, 60013069, 60013060, 60013060],
  [500012, 1000134, 60014944, 60014941, 60014945],
  [500019, 1000162, 60014326, 60014329, 60014329],
  [500020, 1000135, 60012859, 60012862, 60012862],
];
let universe, population;

for (const [factionID, corporationID, hqID, factoryID, reserveID] of PICKS) {
  test(`existing haulers serve the selected factory and refinery without changing homes: ${factionID}`,
    { skip: reference.available ? false : reference.reason }, async () => {
    universe ||= require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
    population ||= universe.plan.buildPopulationPlan(1000, NOW);
    universe._testing.setRuntimeStateForTest(population, NOW);
    const catalog = require(root + "livingEconomyCatalog"), world = require("../src/space/worldData");
    const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
    ledger.factionAccess.configure(population);
    const pool = ledger.factionResources;
    const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
      getStockRow: () => ({ quantity: 0, price: 1 }),
      adjustStock: () => { throw Error("PUBLIC_MARKET_FORBIDDEN"); }, commitFactionSource() {} });
    const profiles = supply.stations(), hq = profiles.find(s => s.stationID === hqID);
    const factory = profiles.find(s => s.stationID === factoryID), reserve = profiles.find(s => s.stationID === reserveID);
    assert.ok(hq && factory && reserve);
    assert.ok(Object.keys(factory.production).length);
    if (reserveID !== factoryID) assert.deepEqual(reserve.production, {}, "reserve-only docks cannot install a line");
    assert.equal(pool.available(factionID, 34, factoryID), 0, "factory selection grants no minerals");
    assert.equal(pool.available(factionID, 34, reserveID), 0, "dock selection grants no minerals");
    const state = require(root + "livingEconomyState").buildDefaultState();
    state.createdAtMs = NOW;
    const industry = require(root + "livingEconomyIndustry"), workforce = require(root + "livingEconomyIndustrialWorkforce");
    const bridge = require(root + "manufacturerIndustryIdentityBridge");
    const actors = Object.values(population.actors).filter(a => a.factionID === factionID && a.role === "manufacturer");
    bridge.syncAuthoritativeManufacturers(state, actors, { nowMs: NOW,
      stationByID: new Map(profiles.map(s => [s.stationID, s])) });
    const workers = Object.values(state.industryPilots).sort((a, b) => a.manufacturerIdentityID.localeCompare(b.manufacturerIdentityID));
    const movingID = workers.at(-1).pilotID;
    const good = catalog.GOODS.find(g => g.category === catalog.CATEGORY.AMMO &&
      catalog.getProducerCeiling(hq, g) > 0 && industry.getRecipe(g, corporationID)?.materials.every(m => catalog.isMineralGood(catalog.getGood(m.typeID))));
    assert.ok(good, "native pirate fabrication recipe");
    const recipe = industry.getRecipe(good, corporationID);
    const materials = recipe.materials.map(m => ({ typeID: m.typeID, quantity: m.quantityPerRun }));
    pool.credit({ corporationID, stationID: hqID, token: "station-fixture-inputs", items: materials });
    industry._testing.ensureIndustryState(state);
    const job = industry._testing.createManufacturingJob(state, { station: hq, good, recipe, runs: 1,
      outputQuantity: recipe.productQuantityPerRun }, { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 },
      state.industryPilots[movingID], new Map(), supply.getStockRow, NOW + 1);
    assert.ok(job);
    assert.equal(await industry._testing.reserveInputs(state, job, new Map(), supply, NOW + 2), true);
    const sync = at => workforce.syncAuthoritativeManufacturers(state, actors, at, { stations: profiles,
      authorizeWorkplace: supply.authorizeWorkplace });
    sync(NOW + 3);
    assert.equal(state.industryPilots[movingID].stationID, hqID, "the old job keeps its worker through reservation and production");
    assert.equal(state.industryPilots[movingID].pirateWorkplaceAssignment.status, "waiting");
    assert.equal(await industry._testing.completeJob(state, job, new Map(), supply, job.endsAtMs + 1), true);
    sync(job.endsAtMs + 2);
    assert.equal(state.industryPilots[movingID].stationID, factoryID);
    assert.equal(job.stationID, hqID, "native output settles at the old workplace before the move");
    assert.equal(pool.available(factionID, good.typeID, factoryID), 0);
    assert.deepEqual(state.industryBlueprints, {}, "no blueprint is granted for either workplace");
    assert.equal(Object.keys(state.industryPilots).length, actors.length);
    const flight = Object.values(population.flights).find(f => f.homeFactionID === factionID &&
      ["hauler", "convoy"].includes(f.family) && population.actors[f.actorIDs[0]]?.role === "hauler");
    assert.ok(flight, "use the faction's existing authored cargo crew");
    const homes = [flight.homeStationID, flight.operationalBaseStationID,
      ...flight.actorIDs.map(id => [id, population.actors[id].homeStationID, population.actors[id].stockReservationID])];
    const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
    runtime._testing.setRuntimeStateForTest(state, NOW);
    const planner = require(root + "livingEconomyRoutePlanner"), territorial = require(root + "livingTerritorialPopulation");
    const working = { ...population, flights: { [flight.flightID]: flight } };
    let docked, serial = 0, request = [];
    const logistics = require(root + "livingFactionLogistics").createFactionLogistics({ catalog, routePlanner: planner,
      getLedger: () => ledger, getState: () => state, persist: () => true, markJob() {}, markFlight() {},
      getDockedStationID: () => docked, getFlightLogisticsProfile: runtime._testing.getFlightLogisticsProfile,
      assignRoute: (f, route, at) => universe.plan.assignFreightRoute(f, route, at), startReposition: () => false,
      completeJob(job, f, status) { job.status = status; f.freightJobID = null; },
      allocateJobID: () => `selected-station-haul-${factionID}-${++serial}`, getMaxActiveJobs: () => 8, getMaxJobsPerPulse: () => 1,
      requirements: () => request, resolveFit: () => null,
      allowsRoute: (living, f, route, _world, plan) => territorial.allowsRoute(living, f, route, world, plan),
    });
    async function haul(from, to, typeID, quantity) {
      const route = planner.buildRouteSpec(catalog.getStation(from), catalog.getStation(to), factionID);
      assert.ok(route && territorial.allowsRoute(working, flight, route, world));
      const pickup = planner.buildRouteSpec(catalog.getStation(flight.homeStationID), catalog.getStation(from), factionID);
      if (from !== flight.homeStationID) assert.ok(pickup && territorial.allowsRoute(working, flight, pickup, world), "pickup is reachable without moving the crew's home");
      const before = pool.available(factionID, typeID, to);
      request = [{ corporationID, stationID: to, typeID, remainingQuantity: before + quantity, demandKind: "production_input" }];
      docked = from; flight.phase = "docked"; flight.freightJobID = null; flight.currentSystemID = catalog.getStation(from).systemID;
      assert.equal(await logistics.plan(working, NOW + 100 + serial), 1,
        JSON.stringify({ from, to, typeID, quantity, before, failures: state.stageFailures, profile: runtime._testing.getFlightLogisticsProfile(flight) }));
      const trip = state.jobs[flight.freightJobID];
      assert.equal(trip.sourceStationID, from); assert.equal(trip.destinationStationID, to); assert.equal(trip.typeID, typeID);
      assert.ok(trip.quantity > 0 && trip.quantity <= quantity);
      assert.equal(pool.available(factionID, typeID, to), before, "cargo stays in custody until native arrival");
      flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
      flight.currentSystemID = catalog.getStation(to).systemID; docked = to;
      assert.equal(runtime.notifyStationArrival(flight, to, NOW + 200 + serial), true);
      logistics.reconcile(working, NOW + 300 + serial);
      logistics.reconcile(working, NOW + 301 + serial);
      assert.equal(trip.status, "delivered");
      assert.equal(pool.available(factionID, typeID, to), before + trip.quantity, "arrival and replay credit exactly once");
      return trip;
    }
    await haul(hqID, factoryID, good.typeID, job.productQuantity);
    await haul(factoryID, hqID, good.typeID, pool.available(factionID, good.typeID, factoryID));
    pool.credit({ corporationID, stationID: hqID, token: "finite-surplus-minerals", items: [{ typeID: 34, quantity: 400000 }] });
    await haul(hqID, factoryID, 34, 400000);
    const refining = require(root + "livingEconomyReprocessing"), reprocessing = require("../src/services/reprocessing");
    const ore = catalog.TRADE_GOODS.find(g => g.name === "Veldspar");
    assert.ok(ore, "native traded ore for the refinery");
    pool.credit({ corporationID, stationID: reserveID, token: "finite-dock-ore", items: [{ typeID: ore.typeID, quantity: 1000 }] });
    request = [{ corporationID, stationID: factoryID, typeID: 34, remainingQuantity: 10000, demandKind: "production_input" }];
    const scope = `faction:${factionID}`;
    const efficiency = stationID => refining.resolveRefineryEfficiency({ stationBaseYield: world.getStationByID(stationID).reprocessingEfficiency });
    const mineralShortfalls = new Map([[34, 10000]]);
    mineralShortfalls.stationShortfalls = new Map([[34, new Map([[factoryID, 10000]])]]);
    const refineDeps = { ...supply, stations: [reserve], factionScoped: true, reprocessing,
      resolveEfficiency: efficiency, getStation: catalog.getStation,
      stockShortfallsByScope: new Map([[scope, mineralShortfalls]]),
    };
    const runs = await refining.planRuns(state, new Map(), refineDeps, NOW + 400);
    assert.ok(runs.length > 0);
    for (const run of runs) {
      assert.equal(run.stationID, reserveID);
      assert.equal(run.efficiency, 0.5, "selected docks use their native yield, including the Serpentis upgrade from 0.35");
    }
    await refining.settleRuns(state, new Map(), refineDeps, NOW + 401);
    await refining.settleRuns(state, new Map(), refineDeps, NOW + 402);
    assert.ok(runs.every(run => run.status === "settled"));
    const beforeReplay = pool.available(factionID, 34, reserveID);
    await refining.settleRuns(state, new Map(), refineDeps, NOW + 403);
    assert.equal(pool.available(factionID, 34, reserveID), beforeReplay);
    if (reserveID !== factoryID) {
      // Owner, 21 October: selected reserve sources retain the HQ's 200k shelf
      // (docs/MINERAL-RESERVES.md). Fund this disposable source to exactly that
      // shelf plus the original refinery parcel, keeping the haul bounds intact.
      const parcel = Math.min(1000, beforeReplay);
      assert.ok(beforeReplay > 0 && beforeReplay < 200000, "this first refinery output is below the protected shelf");
      assert.equal(pool.credit({ corporationID, stationID: reserveID, token: "finite-dock-shelf",
        items: [{ typeID: 34, quantity: 200000 + parcel - beforeReplay }] }).success, true);
      const beforeHaul = pool.available(factionID, 34, reserveID);
      const trip = await haul(reserveID, factoryID, 34, parcel);
      assert.equal(pool.available(factionID, 34, reserveID), beforeHaul - trip.quantity,
        "the native haul debits only its finite surplus parcel");
      assert.equal(pool.available(factionID, 34, reserveID), 200000,
        "the newly protected reserve dock shelf stays behind, just like an HQ shelf");
    }
    // An actual recipe at the new facility uses the worker at that station.
    pool.credit({ corporationID, stationID: factoryID, token: "finite-new-factory-inputs", items: materials });
    const next = industry._testing.createManufacturingJob(state, { station: factory, good, recipe, runs: 1,
      outputQuantity: recipe.productQuantityPerRun }, { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 },
      workforce.choosePilot(state, factoryID, "manufacturing"), new Map(), supply.getStockRow, NOW + 500);
    assert.ok(next);
    assert.equal(next.stationID, factoryID);
    assert.equal(await industry._testing.reserveInputs(state, next, new Map(), supply, NOW + 501), true);
    assert.deepEqual([flight.homeStationID, flight.operationalBaseStationID,
      ...flight.actorIDs.map(id => [id, population.actors[id].homeStationID, population.actors[id].stockReservationID])], homes);
  });
}
