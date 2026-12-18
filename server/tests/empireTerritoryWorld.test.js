"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("phase 2 disposable population has legal persisted bases, routes and assigned-base mining receipts", { skip }, async t => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const geography = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
  const territorial = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const world = require("../src/space/worldData");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const now = 1700000000000;
  const started = performance.now();
  const state = universe.plan.buildPopulationPlan(1000, now);
  t.diagnostic(`1000-pilot planning: ${(performance.now() - started).toFixed(1)} ms`);
  assert.equal(Object.keys(state.actors).length, 1000, "the role planner fills the complete budget");
  assert.ok(Object.values(state.flights).every(f => f.family !== "shuttle" &&
    f.actorIDs.length >= 1 && f.actorIDs.length <= 4));
  for (const flight of Object.values(state.flights)) {
    const actors = flight.actorIDs.map(id => state.actors[id]);
    assert.ok(actors.every(actor => actor.corporationID === flight.homeCorporationID &&
      actor.factionID === flight.homeFactionID), `${flight.flightID} changed flight allegiance`);
    assert.ok(actors.every(actor => flight.coverageRoles?.includes(actor.role)),
      `${flight.flightID} has a role outside its authored coverage`);
  }
  assert.equal(state.corporateTerritories.rules.empireTerritoryRevision, 1);
  const empires = state.corporateTerritories.corporations.filter(c => c.specialty);
  assert.equal(empires.length, 20);
  assert.ok(empires.every(c => c.bases.length));
  assert.ok(empires.some(c => c.bases.length > 3));
  for (const corp of empires) for (const base of corp.bases) {
    assert.equal(geography.owner(world.getSolarSystemByID(base.systemID)), corp.factionID);
    assert.ok(geography.highsec(world.getSolarSystemByID(base.systemID)));
    assert.ok(base.operatingSystemIDs.every(id => geography.highsec(world.getSolarSystemByID(id))));
    assert.equal(require("../src/space/npc/ambientTraffic/livingUniverseAffiliations")
      .getStationFactionID(world.getStationByID(base.stationID)), corp.factionID);
    assert.ok(base.operatingSystemIDs.every(id => geography.owner(world.getSolarSystemByID(id)) === corp.factionID));
    assert.equal(base.supportStationID, null);
  }
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  store.writeState(state);
  const restored = store.readState();
  assert.deepEqual(restored.corporateTerritories, state.corporateTerritories);
  universe._testing.setRuntimeStateForTest(restored, now);
  for (const flight of Object.values(restored.flights).filter(f => f.empireTerritoryRevision)) {
    const route = universe.plan.getRouteDefinition(flight.routeID);
    if (flight.family === "hauler" && flight.logisticsProfile?.logisticsClass) assert.ok(route.allowedLogisticsClasses.includes(flight.logisticsProfile.logisticsClass),
      `${flight.flightID}: route must authorize the hauler's logistics class`);
    assert.ok(territorial.allowsRoute(restored, flight, route, world), JSON.stringify({
      flightID: flight.flightID, routeID: flight.routeID, base: flight.operationalBaseStationID,
      systems: route?.systemIDs, endpoints: route?.endpointStationIDs, spec: flight.dynamicRouteSpec,
    }));
  }
  assert.equal(territorial.auditTerritorialCoverage(restored).complete, true);
  for (const corp of empires) {
    assert.equal(corp.geography.claimedSystemIDs.length,
      corp.geography.servedSystemIDs.length + corp.geography.unservedSystemIDs.length);
  }
  const miner = Object.values(restored.flights).find(f => f.family === "miner" && f.empireTerritoryRevision &&
    f.homeStationID !== catalog.getStationForSystem(f.homeSystemID)?.stationID);
  assert.ok(miner, "a miner operates at a hosted station distinct from the system economy hub");
  miner.currentSystemID = miner.homeSystemID;
  miner.phase = "docked";
  miner.miningManifest = { cycleID: "phase2-one-cargo", completedAtMs: now - 1,
    ore: [{ typeID: 1230, typeName: "Veldspar", quantity: 10000, volume: 0.1 }] };
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
  });
  const economyState = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(economyState, now);
  assert.equal(economy.notifyMiningArrival(miner, catalog.getStationForSystem(miner.homeSystemID).stationID, now), false);
  assert.equal(economy.notifyMiningArrival(miner, miner.homeStationID, now), true);
  assert.equal(economy.notifyMiningArrival(miner, miner.homeStationID, now + 1), true);
  assert.equal(Object.keys(economyState.miningDeposits).length, 1);
  const receipt = Object.values(economyState.miningDeposits)[0];
  assert.equal(receipt.destinationStationID, miner.homeStationID);
  assert.equal(receipt.arrivalStationID, miner.homeStationID);
  assert.equal(catalog.getStation(miner.homeStationID).seedBaseStock, false);
  const replayed = JSON.parse(JSON.stringify(economyState));
  economy._testing.setRuntimeStateForTest(replayed, now + 2);
  assert.equal(economy.notifyMiningArrival(miner, miner.homeStationID, now + 2), true);
  assert.equal(Object.keys(replayed.miningDeposits).length, 1);
  assert.equal(replayed.metrics.miningRuns, 1);
  let adjustments = 0;
  const submit = async specs => {
    adjustments += specs.length;
    for (const spec of specs) assert.equal(spec.station.stationID, miner.homeStationID);
    return specs.map(spec => ({ spec, success: true, response: { applied: true } }));
  };
  // Reference fixtures omit reprocessingStatic. The existing refinery tests own
  // yield math; this test checks the destination and durable receipt handoff.
  const reprocessing = require("../src/services/reprocessing");
  const originalProfile = reprocessing.getReprocessingProfile, originalMaterials = reprocessing.getTypeMaterials;
  reprocessing.getReprocessingProfile = () => ({ portionSize: 100 });
  reprocessing.getTypeMaterials = () => [{ materialTypeID: 34, quantity: 415 }];
  t.after(() => { reprocessing.getReprocessingProfile = originalProfile; reprocessing.getTypeMaterials = originalMaterials; });
  await economy._testing.processPendingMiningDeposits(restored, new Map(), now + 3, null, submit);
  const firstAdjustments = adjustments;
  assert.ok(firstAdjustments > 0);
  assert.equal(Object.values(replayed.miningDeposits)[0].status, "delivered");
  await economy._testing.processPendingMiningDeposits(restored, new Map(), now + 4, null, submit);
  assert.equal(adjustments, firstAdjustments, "replayed cargo never credits stock twice");
  t.diagnostic(`${empires.reduce((n, c) => n + c.bases.length, 0)} planned empire bases; ` +
    `${empires.reduce((n, c) => n + c.geography.unstaffedBaseStationIDs.length, 0)} unstaffed at this budget`);
});
