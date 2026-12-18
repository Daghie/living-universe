"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const helpers = require("./helpers/livingWorld");

function fixture(distance, empty = false) {
  const nativeWorld = require("../src/space/worldData"), home = helpers.DEFAULT_SYSTEM_ID;
  const territory = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(nativeWorld);
  const neighbours = nativeWorld.getStargatesForSystem(home).map(g => Number(g.destinationSolarSystemID));
  const near = neighbours.find(id => territory.permits(500001, id) && nativeWorld.getAsteroidBeltsForSystem(id).length);
  const far = nativeWorld.getStargatesForSystem(near).map(g => Number(g.destinationSolarSystemID))
    .find(id => id !== home && !neighbours.includes(id) && territory.permits(500001, id) && nativeWorld.getAsteroidBeltsForSystem(id).length);
  assert.ok(near && far, "two legal own-territory gate hops in the generated map");
  const systems = [home, near, far], belts = new Map(systems.map(id => [id, nativeWorld.getAsteroidBeltsForSystem(id).slice(0, 1)]));
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const ore = registry.resolveItemByName("Veldspar").match, other = registry.resolveItemByName("Scordite").match;
  assert.ok(ore && other);
  const ledger = require("../src/services/mining/miningRuntimeState");
  const rocks = systems.map((systemID, i) => ({ entityID: belts.get(systemID)[0].itemID + 2000000,
    systemID, beltID: belts.get(systemID)[0].itemID, yieldKind: "ore",
    yieldTypeID: i === 0 || !empty && i === distance ? ore.typeID : other.typeID,
    unitVolume: i === 0 || !empty && i === distance ? ore.volume : other.volume,
    remainingQuantity: i === 0 ? 2 : 10000000, originalRadius: 100 }));
  for (const rock of rocks) assert.equal(ledger.writePersistedSystemEntity(rock.systemID, rock.entityID,
    { ...rock, originalQuantity: rock.remainingQuantity }), true);
  const cycle = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    buildOffGridDroneMiningSnapshots: require("../src/services/drone/droneDogma").buildOffGridDroneMiningSnapshots,
    resolveItemByTypeID: registry.resolveItemByTypeID,
  });
  const space = { scenes: new Map() }, deposits = [];
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get: () => () => { throw Error("FORBIDDEN_TEST_MARKET"); } }),
  });
  economy._testing.setRuntimeStateForTest(helpers.buildEconomyState({ ready: true }), 1);
  const options = { config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: false,
      livingConflictEnabled: false, miningMissionsEnabled: false }, spaceRuntime: space,
    worldData: { ...nativeWorld, getAsteroidBeltsForSystem: id => belts.get(Number(id)) || [] },
    miningRuntimeState: ledger,
    miningOffGridCycleService: { ...cycle, listOffGridMineables: query => Object.values(ledger.readPersistedSystemEntities(query.systemID))
      .filter(rock => rocks.some(r => r.entityID === rock.entityID) && rock.remainingQuantity > 0 &&
        (!query.beltID || Number(rock.beltID) === Number(query.beltID))) },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
      shouldHoldMiningFlight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      notifyMiningArrival(flight, stationID, nowMs, delivery) {
        deposits.push({ stationID, ore: structuredClone(flight.miningManifest.ore) });
        return economy.notifyMiningArrival(flight, stationID, nowMs, delivery);
      } }, log: { info() {}, warn() {} } };
  const runtime = createLivingUniverseRuntime(options), route = runtime.plan.getRouteDefinition("mining_maurasi") || {
    routeID: "mining_maurasi", kind: "duty", systemID: home, systemIDs: [home], stationID: 60003454,
    dutyAnchorID: rocks[0].beltID, resourceFamily: "ore" };
  assert.equal(route.systemID, home);
  const stationID = route.stationID, corporationID = 98190101;
  const fixtureID = `source-${distance}-${empty}`, flightID = `${fixtureID}-wing`;
  const actor = helpers.actor(`${fixtureID}-pilot`, { flightID, homeSystemID: home, homeStationID: stationID,
    corporationID, factionID: 500001, profileID: require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
      .getLivingProfileID("jita_miner_standard_venture_v1") });
  const flight = helpers.flight(flightID, [actor], { routeID: route.routeID, homeSystemID: home, homeStationID: stationID,
    homeCorporationID: corporationID, homeFactionID: 500001, operationalBaseStationID: stationID,
    plannedSystemIDs: [home], resourceFamily: "ore", phase: "virtual_duty_departure", materialized: false,
    currentNodeIndex: 0, direction: 1, nextTransitionAtMs: 1000, missionTypeID: ore.typeID,
    miningBeltReservation: { routeID: route.routeID, systemID: home, beltID: rocks[0].beltID, cycleNumber: 1 },
    roleWorkContracts: { miner: { kind: "resource_extraction", routeID: route.routeID, systemID: home,
      stationID, resourceAnchorID: rocks[0].beltID, resourceFamily: "ore" } } });
  const station = nativeWorld.getStationByID(stationID);
  const corporateTerritories = { rules: { empireTerritoryRevision: 1,
      hosting: [{ corporationID, stationID, ownerCorporationID: station.corporationID, reason: "controlled authorized fixture" }] },
    corporations: [{ corporationID, factionID: 500001, specialty: "mining", bases: [{ stationID, systemID: home,
      operatingSystemIDs: systems, routeIDs: [route.routeID] }] }] };
  const { state } = helpers.installUniverse({ runtime, actors: [actor], flights: [flight], corporateTerritories });
  assert.equal(stateStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  runtime.machines.tickVirtual(space, route, flight, 1000);
  const pass = at => runtime.machines.runScheduledFlights(space, at, 10000);
  return { runtime, options, route, state, actor, flight, space, rocks, systems, belts, ledger, economy, deposits, pass };
}

for (const distance of [1, 2]) test(`an ordinary requested wing crosses ${distance} legal gate hops, reloads with its claim and exact cargo, then unloads once`, { skip }, () => {
  const f = fixture(distance);
  let flight = f.flight, runtime = f.runtime, state = f.state, at = flight.nextTransitionAtMs;
  for (let i = 0; !flight.missionJourney && i < 100; i++) { f.pass(at); at = Math.max(at + 1000, flight.nextTransitionAtMs); }
  assert.ok(flight.missionJourney, JSON.stringify([flight.phase, flight.lastError, flight.lastTransitionReason]));
  assert.deepEqual(flight.missionJourney.systemIDs, f.systems.slice(0, distance + 1));
  assert.equal(flight.miningManifest.ore[0].quantity, 2);
  const accounting = new Map([[flight.miningManifest.virtualMiningAccounting.transactionID,
    structuredClone(flight.miningManifest.virtualMiningAccounting)]]);
  const cycleID = flight.miningManifest.cycleID, accounted = flight.miningManifest.virtualAccountedMs;
  const sourceLeft = f.ledger.readPersistedSystemEntities(f.systems[0])[f.rocks[0].entityID].remainingQuantity;
  assert.equal(sourceLeft, 0);
  for (let i = 0; flight.missionJourney.stage !== "transit" && i < 100; i++) {
    runtime.machines.runScheduledFlights(f.space, at, 10000); at = Math.max(at + 1000, flight.nextTransitionAtMs);
  }
  assert.equal(flight.missionJourney.stage, "transit", JSON.stringify([flight.phase, flight.lastError, flight.missionJourney]));
  assert.equal(flight.currentSystemID, f.systems[1]);
  assert.equal(runtime.persistence.checkpoint(at - 1), true);
  state = stateStore.readState({ strict: true }); flight = state.flights[flight.flightID];
  runtime = createLivingUniverseRuntime(f.options); runtime._testing.setRuntimeStateForTest(state, at - 1);
  assert.equal(flight.miningManifest.cycleID, cycleID);
  assert.equal(flight.miningManifest.ore[0].quantity, 2);
  assert.equal(flight.miningManifest.virtualAccountedMs, accounted);
  const dispatch = require("../src/_secondary/miningBeltDispatch").createMiningBeltDispatch({
    belts: id => f.belts.get(Number(id)) || [], route: () => f.route });
  const claim = { systemID: f.systems[distance], dutyAnchorID: f.rocks[distance].beltID, kind: "duty", resourceFamily: "ore" };
  assert.equal(dispatch.createPass([flight]).canUse(claim, { flightID: "late" }), false);
  let miningArrived = false;
  for (let i = 0; f.deposits.length === 0 && i < 200; i++) {
    runtime.machines.runScheduledFlights(f.space, at, 10000);
    const receipt = flight.miningManifest.virtualMiningAccounting;
    if (receipt) accounting.set(receipt.transactionID, structuredClone(receipt));
    if (!miningArrived && flight.miningSiteJourney?.status === "mining") {
      miningArrived = true;
      assert.equal(flight.miningManifest.ore[0].quantity, 2, "travel earns no ore");
      assert.equal(flight.miningManifest.virtualAccountedMs, accounted);
    }
    at = Math.max(at + 1000, flight.nextTransitionAtMs);
  }
  assert.equal(miningArrived, true);
  assert.equal(f.deposits.length, 1);
  assert.equal(flight.currentSystemID, f.systems[0]); assert.equal(flight.phase, "docked");
  assert.equal(flight.miningSiteJourney, undefined);
  const actor = state.actors[flight.actorIDs[0]], ore = f.deposits[0].ore;
  assert.deepEqual(actor.miningHold.ore, []);
  const fitted = require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(actor);
  assert.equal(flight.miningManifest.totalVolumeM3, require("../src/space/npc/ambientTraffic/livingMiningDuty")
    .miningHoldCapacityM3(fitted, fitted.cargoCapacityM3));
  const debit = f.rocks.reduce((sum, rock) => sum + rock.remainingQuantity -
    f.ledger.readPersistedSystemEntities(rock.systemID)[rock.entityID].remainingQuantity, 0);
  const total = [...accounting.values()].reduce((sum, row) => {
    assert.equal(row.unassignedDepletedUnits, 0);
    assert.equal(row.depletedUnits, row.transferredUnits - row.criticalUnits + row.wastedUnits);
    for (const key of Object.keys(sum)) sum[key] += row[key];
    return sum;
  }, { depletedUnits: 0, transferredUnits: 0, wastedUnits: 0, criticalUnits: 0 });
  assert.equal(debit, total.depletedUnits, "source debit equals all trip depletion receipts, across reload");
  assert.equal(ore[0].quantity, total.transferredUnits, "cargo equals all transferred yield, including critical yield");
  assert.equal(f.economy.notifyMiningArrival(flight, f.route.stationID, at), true);
  assert.equal(Object.keys(f.economy._testing.getRuntimeState().miningDeposits).length, 1);
});

test("no requested ore anywhere in the permitted area returns the partial load and unloads once", { skip }, () => {
  const f = fixture(2, true);
  let at = f.flight.nextTransitionAtMs;
  for (let i = 0; !f.deposits.length && i < 100; i++) { f.pass(at); at = Math.max(at + 1000, f.flight.nextTransitionAtMs); }
  assert.equal(f.deposits.length, 1);
  assert.equal(f.deposits[0].ore[0].quantity, 2);
  assert.equal(f.flight.phase, "docked");
  assert.deepEqual(f.actor.miningHold.ore, []);
  assert.ok(f.rocks.slice(1).every(rock => f.ledger.readPersistedSystemEntities(rock.systemID)[rock.entityID].remainingQuantity === rock.remainingQuantity));
  assert.equal(f.economy.notifyMiningArrival(f.flight, f.route.stationID, at), true);
  assert.equal(Object.keys(f.economy._testing.getRuntimeState().miningDeposits).length, 1);
});
