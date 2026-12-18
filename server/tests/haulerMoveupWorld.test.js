"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/", NOW = 1800000000000;
let template;

function fixture() {
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger(); ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("MOVEUP_TEST_MARKET_FORBIDDEN"); } } });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger,
    livingEconomyRuntime: economy, spaceRuntime: { scenes: new Map() } });
  template ||= universe.plan.buildPopulationPlan(5000, NOW);
  const population = structuredClone(template);
  const wing = Object.values(population.flights).find(row => row.haulerMixVersion === 1 && row.haulerGroupKey === "haulerStandard" &&
    row.homeFactionID === 500004);
  assert.ok(wing, "the fresh world selects a Gallente larger-hauler crew");
  const pilot = population.actors[wing.actorIDs[0]];
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const larger = resolveFit(pilot), largerHull = pilot.shipTypeID;
  // Keep the fresh world's real origin, routes, authorities and fit selection;
  // this probe needs only one of its finite starter entitlements.
  population.actors = { [pilot.actorID]: pilot }; wing.actorIDs = [pilot.actorID];
  population.flights = { [wing.flightID]: wing };
  universe._testing.setRuntimeStateForTest(population, NOW);
  ledger.factionAccess.configure(population);
  universe.machines.ensureCorporationStockGenesis(population, NOW);
  assert.ok(pilot.primaryDoctrineID); assert.equal(pilot.primaryShipTypeID, largerHull);
  const route = universe.plan.getRouteDefinition(wing.routeID);
  const index = route.endpointStationIDs.indexOf(pilot.homeStationID);
  assert.ok(index >= 0); wing.currentNodeIndex = index; wing.phase = "docked";
  pilot.stockLocationStationID = pilot.homeStationID;
  const smaller = resolveFit(pilot), smallToken = pilot.stockReservationID;
  const supply = () => assert.equal(ledger.factionResources.credit({ corporationID: pilot.corporationID,
    stationID: pilot.homeStationID, token: "built-bigger-fit", items: larger.items }).success, true);
  function capture() {
    const chargeTypes = new Set(smaller.chargeBindings.map(binding => binding.chargeTypeID));
    const droneTypes = new Set((pilot.droneBay || []).map(row => row.typeID));
    const modules = smaller.items.filter(row => row.typeID !== pilot.shipTypeID && !chargeTypes.has(row.typeID) && !droneTypes.has(row.typeID))
      .flatMap(row => Array.from({ length: row.quantity }, () => ({ typeID: row.typeID })));
    modules.forEach((module, index) => Object.assign(module, { moduleID: index + 1, flagID: 27 + index, moduleState: {} }));
    require(root + "livingDeploymentCondition").capture(pilot, { itemID: 900, conditionState: {} }, {
      listNativeModulesForEntity: () => modules,
      listNativeCargoForEntity: () => smaller.chargeBindings.map((row, index) => ({ moduleID: index + 1, typeID: row.chargeTypeID, quantity: row.quantityPerModule })),
    });
  }
  return { ledger, economy, universe, population, wing, pilot, route, larger, largerHull, smaller, smallToken, supply, capture };
}

test("a fresh-world fallback moves up only after a complete larger fit waits", { skip }, () => {
  const f = fixture();
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false);
  f.supply(); assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), true);
  assert.equal(f.pilot.shipTypeID, f.largerHull); assert.equal(f.pilot.primaryDoctrineID, null);
});

test("a damaged small ship keeps waiting even without a materialization snapshot", { skip }, () => {
  const f = fixture(); f.supply(); f.pilot.shipCondition = { armorDamage: 1 };
  const before = f.ledger.factionResources.listBalances();
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false);
  assert.equal(f.pilot.stockReservationID, f.smallToken); assert.deepEqual(f.ledger.factionResources.listBalances(), before);
});

test("a previously materialized but undamaged hauler returns exactly its actual items, once", { skip }, () => {
  const f = fixture(); f.capture(); f.supply();
  assert.ok(f.pilot.shipEquipment); f.pilot.shipEquipment.modules.pop();
  const remaining = require(root + "livingDeploymentCondition").remainingItems(f.pilot);
  const totals = items => {
    const result = {};
    for (const item of items) result[item.typeID] = (result[item.typeID] || 0) + (item.quantity ?? item.available);
    return result;
  };
  const before = totals([...f.ledger.factionResources.listBalances(), ...remaining]);
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), true);
  assert.deepEqual(totals([...f.ledger.factionResources.listBalances(), ...f.larger.items]), before,
    "station stock plus actual issued items conserves every hull and piece of equipment");
  const returned = f.ledger.deployments.getIssue(f.pilot.corporationID, f.smallToken);
  assert.equal(returned.status, "returned");
  assert.deepEqual(totals(returned.returnSettlement.items), totals(remaining));
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false);
});

test("arrival settles cargo before exchanging a materialized hauler's fit", { skip }, () => {
  const f = fixture(); f.capture(); f.supply();
  const economyState = require(root + "livingEconomyState").buildDefaultState();
  const job = { jobID: "moveup-delivery", status: "in_transit", assignedFlightID: f.wing.flightID,
    sourceStationID: f.route.endpointStationIDs.find(id => id !== f.pilot.homeStationID),
    destinationStationID: f.pilot.homeStationID, typeID: 34, quantity: 1, cargoBays: [],
    carrierCargoByActorID: { [f.pilot.actorID]: { status: "carrying", issueToken: f.smallToken,
      items: [{ typeID: 34, quantity: 1 }] } } };
  economyState.jobs[job.jobID] = job; f.wing.freightJobID = job.jobID;
  f.economy._testing.setRuntimeStateForTest(economyState, NOW);
  assert.equal(f.economy.getActorCargo(f.pilot, f.wing).length, 1);
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false, "docked with an undelivered hold still blocks");
  f.wing.phase = "virtual_station_approach";
  f.wing.virtualTravel = { arrivalProbe: true };
  const store = require(root + "livingUniverseState");
  assert.equal(store.writeState(f.population).success, true);
  assert.equal(store.flushDurably().success, true);
  f.universe._testing.setRuntimeStateForTest(f.population, NOW);
  f.universe.machines.settleAtStation(f.route, f.wing, NOW + 1, "moveup-test-arrival");
  assert.equal(job.status, "delivery_pending", "the real arrival method hands cargo to delivery settlement before recovery");
  assert.deepEqual(f.economy.getActorCargo(f.pilot, f.wing), []);
  assert.equal(f.wing.phase, "docked"); assert.equal(f.pilot.shipTypeID, f.largerHull);
  const saved = store.readState();
  assert.equal(saved.flights[f.wing.flightID].phase, "docked", "the hull exchange saves its docked arrival before completing");
  assert.equal(saved.flights[f.wing.flightID].virtualTravel, null);
});

test("startup drops a saved uncommitted intent whose bigger fit was taken, preserving the issued small ship", { skip }, t => {
  const f = fixture(); f.supply();
  const store = require(root + "livingUniverseState");
  let intent;
  const refuse = t.mock.method(store, "writeState", state => {
    if (state.actors[f.pilot.actorID].haulerMoveupIntent) intent = structuredClone(state.actors[f.pilot.actorID].haulerMoveupIntent);
    return { success: false, errorMsg: "MOVEUP_TEST_INTENT_CAPTURE" };
  });
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false); refuse.mock.restore();
  assert.ok(intent); f.pilot.haulerMoveupIntent = intent;
  const taker = require("../src/_secondary/haulerMoveup").primaryActor(f.pilot, require("../src/space/npc/governance/actorLoadout"));
  Object.assign(taker, { actorID: "moveup-fit-taker", flightID: "moveup-taker-wing", stockGeneration: 0,
    stockReservationID: `moveup-fit-taker:0:${taker.doctrineID}`, stockGrantEligible: false });
  delete taker.haulerMoveupIntent;
  f.population.actors[taker.actorID] = taker;
  f.population.flights[taker.flightID] = { ...f.wing, flightID: taker.flightID, actorIDs: [taker.actorID] };
  const details = { corporationID: taker.corporationID, actorID: taker.actorID,
    stationID: taker.homeStationID, token: taker.stockReservationID, shipTypeID: taker.shipTypeID, items: f.larger.items };
  assert.equal(f.ledger.deployments.reserve(details).success, true);
  assert.equal(f.ledger.deployments.issue(details).success, true);
  assert.equal(store.writeState(f.population).success, true); assert.equal(store.flushDurably().success, true);
  const saved = store.readState(); f.universe._testing.setRuntimeStateForTest(saved, NOW + 2);
  const before = f.ledger.factionResources.listBalances();
  assert.doesNotThrow(() => f.universe.machines.ensureCorporationStockGenesis(saved, NOW + 3));
  const pilot = saved.actors[f.pilot.actorID], wing = saved.flights[f.wing.flightID];
  assert.equal(pilot.stockReservationID, f.smallToken); assert.equal(pilot.shipTypeID, f.smaller.shipTypeID);
  assert.equal(pilot.haulerMoveupIntent, undefined);
  assert.deepEqual(f.ledger.factionResources.listBalances(), before);
  assert.equal(f.universe.machines.shouldHoldFlightAwaitingStock(wing, NOW + 4), false,
    "an abandoned intent cannot leave HAULER_MOVEUP_PENDING holding a healthy small ship");
});

test("a consistent committed exchange survives startup with a refused metadata fence and then finishes replay", { skip }, t => {
  const f = fixture(); f.supply();
  const store = require(root + "livingUniverseState");
  let intent;
  const refuse = t.mock.method(store, "writeState", state => {
    if (state.actors[f.pilot.actorID].haulerMoveupIntent) intent = structuredClone(state.actors[f.pilot.actorID].haulerMoveupIntent);
    return { success: false, errorMsg: "MOVEUP_TEST_INTENT_CAPTURE" };
  });
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false); refuse.mock.restore();
  assert.ok(intent); f.pilot.haulerMoveupIntent = intent;
  const details = { corporationID: f.pilot.corporationID, actorID: f.pilot.actorID,
    stationID: intent.stationID, token: intent.newToken, shipTypeID: f.largerHull, items: intent.items };
  assert.equal(f.ledger.deployments.reserve(details).success, true);
  assert.equal(f.ledger.deployments.returnFit({ corporationID: f.pilot.corporationID, actorID: f.pilot.actorID,
    stationID: intent.stationID, token: intent.oldToken, remainingItems: intent.oldItems,
    operationID: intent.id, flightID: f.wing.flightID }).success, true);
  assert.equal(f.ledger.deployments.issue(details).success, true);
  assert.equal(store.writeState(f.population).success, true); assert.equal(store.flushDurably().success, true);
  const saved = store.readState(); f.universe._testing.setRuntimeStateForTest(saved, NOW + 2);
  const before = f.ledger.factionResources.listBalances();
  const refuseFence = t.mock.method(store, "flushDurably", () => ({ success: false, errorMsg: "MOVEUP_TEST_SAVE_REFUSED" }));
  assert.doesNotThrow(() => f.universe.machines.ensureCorporationStockGenesis(saved, NOW + 3));
  assert.equal(f.ledger.deployments.getIssue(f.pilot.corporationID, intent.newToken).status, "issued",
    "orphan cleanup cannot take a fit still owned by the pending exchange");
  assert.deepEqual(f.ledger.factionResources.listBalances(), before);
  assert.ok(saved.actors[f.pilot.actorID].haulerMoveupIntent); refuseFence.mock.restore();
  assert.equal(f.universe.machines.shouldHoldFlightAwaitingStock(saved.flights[f.wing.flightID], NOW + 4), false);
  assert.equal(saved.actors[f.pilot.actorID].haulerMoveupIntent, undefined);
  assert.equal(saved.actors[f.pilot.actorID].shipTypeID, f.largerHull);
  assert.deepEqual(f.ledger.factionResources.listBalances(), before, "finishing the projection never returns or issues the fit twice");
});

test("ordinary network arrivals keep their phase until the usual station settlement finishes", { skip }, () => {
  const f = fixture(); f.capture(); f.pilot.haulerMixVersion = 0;
  f.wing.phase = "virtual_station_approach";
  const phases = []; let trips = f.pilot.tripsCompleted;
  Object.defineProperty(f.pilot, "tripsCompleted", { configurable: true, enumerable: true,
    get: () => trips, set(value) { phases.push(f.wing.phase); trips = value; } });
  f.universe.machines.settleAtStation(f.route, f.wing, NOW + 1, "ordinary-arrival-probe");
  assert.deepEqual(phases, ["virtual_station_approach"]);
  assert.equal(f.wing.phase, "docked"); assert.equal(f.pilot.stockReservationID, f.smallToken);
});

test("space, retirements, fetches and capsule recovery cannot exchange a hauler", { skip }, () => {
  const f = fixture(); f.supply();
  f.wing.phase = "virtual_transit";
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false);
  f.wing.phase = "docked";
  for (const field of ["retirementOperationID", "fetch", "capsuleerRecovery", "capsuleerDetached", "pendingIceDestruction"]) {
    f.pilot[field] = field === "retirementOperationID" ? "retiring" : {};
    assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false, field); delete f.pilot[field];
  }
});

test("non-hauler fallback recovery retains its materialized-ship restriction", { skip }, () => {
  const f = fixture(); f.capture(); f.supply();
  f.pilot.haulerMixVersion = 0; f.pilot.role = "combat";
  assert.equal(f.universe.machines.recoverFromFallbackFit(f.pilot), false);
  assert.equal(f.pilot.stockReservationID, f.smallToken);
});
