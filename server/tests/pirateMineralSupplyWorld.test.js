"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
let population;
function freshPopulation() {
  population ||= require(root + "livingUniverseRuntime").createLivingUniverseRuntime()
    .plan.buildPopulationPlan(5000, 1800000000000);
  return structuredClone(population);
}

test("fresh native world exposes exactly 22 warpable finite home deposits and preserves mined quantities", { skip }, () => {
  const state = freshPopulation(), world = require("../src/space/worldData");
  const store = require(root + "livingUniverseState");
  const d = { state: () => state, world, checkpoint: () => {} };
  const service = require("../src/_secondary/pirateHomeDepositRuntime").createRuntime(d);
  service.update(1800000000000);
  const rows = Object.values(state.pirateHomeDeposits.deposits);
  assert.equal(rows.length, 22);
  const dungeon = require("../src/services/dungeon/dungeonRuntime"), sites = require("../src/services/dungeon/dungeonUniverseSiteService");
  const mining = require("../src/services/mining/miningRuntimeState");
  for (const row of rows) {
    const instance = dungeon.getInstance(row.instanceID);
    const beacon = sites.buildSiteEntity(instance);
    assert.equal(beacon.signalTrackerAnomalySite, true); assert.ok(beacon.signalTrackerStrengthAttributeID > 0);
    const site = sites.listLowsecMiningSites(row.systemID, { includeOre: true }).find(s => s.instanceID === row.instanceID);
    assert.equal(site.rocks.length, 1);
    assert.equal(site.rocks[0].miningRemainingQuantity, row.originalQuantity);
    assert.equal(mining.readPersistedSystemEntities(row.systemID)[site.rocks[0].itemID].remainingQuantity, row.originalQuantity);
  }
  const row = rows[0], rock = sites.listLowsecMiningSites(row.systemID, { includeOre: true }).find(s => s.instanceID === row.instanceID).rocks[0];
  assert.equal(mining.applyPersistedMiningBatch({ transactionID: "263-finite-home-extract", eventID: "supply-trip",
    systemID: row.systemID, beltID: rock.beltID, allocations: [{ entityID: rock.itemID, requestedQuantity: row.originalQuantity }] },
  { nowMs: 1800000060000, isSystemSceneLoaded: () => false }).success, true);
  service.update(1800000060000);
  assert.equal(state.pirateHomeDeposits.deposits[row.depositID].remainingQuantity, 0);
  assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(store.flushDurably().success, true);
  const loaded = store.readState();
  const restarted = require("../src/_secondary/pirateHomeDepositRuntime").createRuntime({ ...d, state: () => loaded });
  restarted.update(1800000000000 + 100 * 86400000);
  assert.equal(loaded.pirateHomeDeposits.onlineMs, 60000, "the online metadata is still kept");
  // REPLACED (owner, 13 Oct 2026: real time): the 100-day gap counts, so the empty deposit has been renewed once.
  assert.equal(loaded.pirateHomeDeposits.deposits[row.depositID].remainingQuantity, row.originalQuantity);
  assert.equal(loaded.pirateHomeDeposits.deposits[row.depositID].generation, 2);
  assert.notEqual(loaded.pirateHomeDeposits.deposits[row.depositID].instanceID, row.instanceID);
  dungeon.reconcileUniverseSeededInstances([], { systemIDs: [row.systemID], nowMs: 1800000090000 });
  assert.ok(rows.slice(1).filter(r => r.systemID === row.systemID).every(r => dungeon.getInstance(r.instanceID)?.lifecycleState === "active"),
    "ordinary universe reconciliation cannot replace the finite backups");
});

test("every fresh pirate faction selects its shortest lawful mineral source on the native gate graph", { skip }, () => {
  const state = freshPopulation(), world = require("../src/space/worldData"), reprocessing = require("../src/services/reprocessing");
  const provider = require(root + "livingLowsecExpeditionRuntime").createPirateSupplyTargets({ world,
    hasSource: () => true, // This fixture isolates ranking and native gate legality.
    reprocessing: () => reprocessing, efficiency: () => 0.5,
    supplyShortfalls: () => [500010, 500011, 500012, 500019, 500020].map(factionID =>
      ({ factionID, mineralTypeID: 34, shortfall: 500000000, factoryShortfall: 0 })),
  });
  const miners = Object.values(state.flights).filter(f => f.pirateMining?.resource === "ore");
  const targets = provider(miners), authority = require(root + "livingLowsecCorridors").forWorld(world);
  const reach = require(root + "territoryReach"), intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
  const tritOres = require(root + "livingEconomyReprocessing").listOreGoods().filter(ore =>
    require(root + "livingEconomyReprocessing").describeOrePortion(reprocessing, ore.typeID, 0.5)?.perPortion.get(34) > 0);
  for (const factionID of [500010, 500011, 500012, 500019, 500020]) {
    const miner = miners.find(row => row.homeFactionID === factionID), choices = targets.get(`${miner.homeCorporationID}:${miner.currentSystemID}`);
    assert.ok(choices?.length, `faction ${factionID}`);
    const corridor = authority.corridors.find(c => c.pirateFactionID === factionID);
    const paths = reach.paths(reach.reach(authority.graph, [miner.currentSystemID], id =>
      !authority.excludes(id) && ["nullsec", "lowsec"].includes(authority.classify(id)), corridor.limits.maxStagingJumps));
    const admitted = new Set(corridor.admitted.map(row => row.systemID));
    const lengths = tritOres.flatMap(ore => intelligence.effectiveSystemsForAsteroidType(ore.typeID))
      .filter(id => admitted.has(id) && paths.has(id)).map(id => paths.get(id).length);
    assert.equal(choices[0].systemIDs.length, Math.min(...lengths));
    for (const choice of choices) for (let i = 1; i < choice.systemIDs.length; i++) {
      assert.ok(authority.graph.get(choice.systemIDs[i - 1]).includes(choice.systemIDs[i]));
      assert.ok(["nullsec", "lowsec"].includes(authority.classify(choice.systemIDs[i])));
    }
  }
});

test("native journey claims accept a remote escort, mining handoff, and each original return route", { skip }, () => {
  const state = freshPopulation(), world = require("../src/space/worldData"), runtime = { scenes: new Map() };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: runtime });
  universe._testing.setRuntimeStateForTest(state, 1800000000000);
  const authority = require(root + "livingLowsecCorridors").forWorld(world), reach = require(root + "territoryReach");
  const crews = Object.values(state.flights).filter(f => f.homeFactionID === 500010 && !f.pirateMiningEscort &&
    (f.family === "escort" || f.family === "convoy" &&
    (f.coverageRole === "escort" || f.roleSequence?.every(role => role === "escort"))));
  const miner = Object.values(state.flights).find(f => f.pirateMining?.resource === "ore" && f.homeFactionID === 500010);
  const corridor = authority.corridors.find(c => c.pirateFactionID === miner.homeFactionID);
  const paths = source => reach.paths(reach.reach(authority.graph, [source], id => !authority.excludes(id) &&
    ["lowsec", "nullsec"].includes(authority.classify(id)), corridor.limits.maxStagingJumps));
  const escort = crews[0], catalog = require(root + "livingEconomyCatalog");
  // Fresh genesis crews share a berth. Stage one existing escort at another
  // legal faction base through a native route, without changing its crew/fit.
  const staging = world.getStations().find(s => corridor.homeSystemIDs.includes(s.solarSystemID) &&
    s.solarSystemID !== miner.currentSystemID &&
    require(root + "factionProductionOwners").getEmployer(s.corporationID || s.ownerID)?.factionID === miner.homeFactionID &&
    paths(s.solarSystemID).has(miner.currentSystemID));
  const stagingSystem = staging?.solarSystemID;
  assert.ok(escort && staging, "an existing crew and a reachable legal staging berth");
  const stagingRoute = require(root + "livingEconomyRoutePlanner").buildRouteSpec(
    catalog.getStation(escort.operationalBaseStationID), catalog.getStation(staging.stationID), miner.homeFactionID);
  assert.equal(universe.plan.assignFreightRoute(escort, stagingRoute, 1800000000000), true);
  escort.currentSystemID = stagingSystem; escort.currentNodeIndex = stagingRoute.systemIDs.length - 1;
  escort.operationalBaseStationID = staging.stationID;
  for (const flight of [miner, escort]) { flight.phase = "docked"; flight.miningManifest = null; }
  const target = [...paths(miner.currentSystemID)].find(([id]) => corridor.admitted.some(r => r.systemID === id));
  const belt = world.getAsteroidBeltsForSystem(target[0])[0];
  const d = { state: () => ({ flights: { [miner.flightID]: miner, [escort.flightID]: escort } }),
    supplied: () => true, holdUnits: () => 0, mark() {}, destinations: () => [], journeys: universe.journeys,
    rendezvousPath: f => paths(f.currentSystemID).get(miner.currentSystemID),
    supplyTargets: () => new Map([[miner.homeCorporationID, [{ systemID: target[0], systemIDs: target[1], typeID: 19,
      proactive: true, requestedUnits: 10000 }]]]),
    site: () => ({ systemID: target[0], anchorID: belt.itemID, position: belt.position, typeID: 19 }) };
  const dispatch = require("../src/_secondary/pirateMining").createPirateMining(d);
  dispatch(1800000000000);
  assert.equal(miner.lowsecExpedition?.status, "rendezvous");
  assert.deepEqual(escort.missionJourney.systemIDs, paths(escort.currentSystemID).get(miner.currentSystemID));
  const home = structuredClone(escort.missionJourney.home);
  for (const flight of [miner, escort]) { flight.currentSystemID = miner.currentSystemID; flight.missionJourney.status = "arrived"; }
  dispatch(1800000060000);
  assert.equal(miner.lowsecExpedition.status, "outbound"); assert.equal(escort.lowsecExpedition.status, "outbound");
  assert.deepEqual(escort.missionJourney.home, home);
  escort.currentSystemID = target[0]; escort.missionJourney.status = "arrived";
  assert.equal(universe.journeys.returnHome(escort.flightID, escort.lowsecExpedition.ownerID, 1800000090000).success, true);
});


test("deposit clock metadata joins a save batch without rewriting the fresh population", { skip }, () => {
  const batches = [], clocks = [], state = freshPopulation(), store = require(root + "livingUniverseState");
  // Isolate the metadata boundary from unrelated flight transitions.
  for (const flight of Object.values(state.flights)) flight.missionJourney = { ownerID: "existing-work" };
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: { scenes: new Map() },
    livingEconomyRuntime: { getPirateMiningShortfalls: () => [], getLowsecMiningShortfalls: () => [] },
    livingStateStore: { ...store, writeState(saved, batch) {
      batches.push(batch); clocks.push(saved.pirateHomeDeposits.onlineMs); return { success: true };
    },
      flushDurably: () => ({ success: true }) },
  });
  universe._testing.setRuntimeStateForTest(state, 1800000000000);
  universe.expeditions.dispatchPirates(1800000000000);
  batches.length = 0;
  clocks.length = 0;
  universe.expeditions.dispatchPirates(1800000060000);
  // 5c5258e1 / packaging/docs/PIRATE-MINING.md: routine clocks mark metadata;
  // creation, depletion and renewal keep their immediate durable fences.
  assert.equal(batches.length, 0, "an ordinary clock update does not force a save");
  assert.equal(universe._testing.getRuntimeStateForTest().pirateHomeDeposits.onlineMs, 60000);
  assert.equal(universe.persistence.checkpoint(1800000060001), true);
  assert.equal(batches.length, 1);
  assert.deepEqual(clocks, [60000], "the next save carries the earned online minute");
  assert.ok(batches.every(batch => batch.metaDirty && !batch.fullRewrite &&
    !batch.dirtyActorIDs.length && !batch.dirtyFlightIDs.length));
});

test("an active ordinary ore anomaly stays available to an existing empire expedition", { skip }, t => {
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  t.mock.method(resources, "list", (_systemID, _typeID, options) => options.includeOre ? [{ instanceID: 123 }] : []);
  const miner = { flightID: "existing-miner", family: "miner", rung: 3,
    lowsecExpedition: { ownerID: "existing-request", status: "mining", startedAtMs: 1,
      miningStartedAtMs: 1, typeID: 1229, site: { systemID: 1, instanceID: 123, anchorID: 1231 }, homeStationID: 100,
      escortFlightID: "existing-escort" }, missionJourney: { status: "arrived", destination: { systemID: 1, anchorID: 1231 } },
    miningManifest: { ore: [], completedAtMs: 0 } };
  const escort = { flightID: "existing-escort", family: "escort", missionJourney: { status: "arrived" },
    lowsecExpedition: { ownerID: "existing-request", status: "outbound", minerFlightID: miner.flightID } };
  let extractions = 0;
  const runtime = require(root + "livingLowsecExpeditionRuntime").createExpeditionRuntime({
    state: () => ({ flights: { [miner.flightID]: miner, [escort.flightID]: escort } }),
    world: { getStationByID: stationID => ({ stationID }) }, mark() {},
    workDurationMs: () => 1000, mineVirtual: () => { extractions++; return false; },
  });
  runtime.tick(1001);
  assert.equal(extractions, 1); assert.equal(miner.miningManifest.lastError, undefined);
  assert.equal(miner.lowsecExpedition.status, "mining");
});
