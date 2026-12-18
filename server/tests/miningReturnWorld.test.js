"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const helpers = require("./helpers/livingWorld");

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("mining-return-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

function fixture(t) {
  const space = require("../src/space/runtime"), npc = require("../src/space/npc/npcService");
  const ops = require("../src/services/mining/miningNpcOperations");
  const native = require("../src/space/npc/nativeNpcStore");
  const world = require("../src/space/worldData"), homeSystem = helpers.DEFAULT_SYSTEM_ID;
  const now = 1_800_000_000_000, home = world.getStationsForSystem(homeSystem)[0];
  const scene = space.ensureScene(homeSystem), ownerID = "fresh-return-probe";
  const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS
    .find(row => row.factionID === 500001 && row.specialty === "mining");
  assert.ok(employer);
  scene.sessions.set(99090101, { characterID: 99090101 });
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const data = require("../src/space/npc/npcData");
  const actors = [require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog")
    .getMiningFits("specialist").ore.doctrineID, "jita_mining_support_porpoise_v2"].map((doctrineID, i) => {
      const profileID = profiles.getLivingProfileID(doctrineID), profile = data.getNpcProfile(profileID);
      return helpers.actor(`return-pilot-${i}`, { ...data.getNpcLoadout(profile.loadoutID).governance,
        role: i ? "mining_support" : "miner", profileID, shipTypeID: profile.shipTypeID,
        skillTier: "specialist", homeStationID: home.itemID, flightID: "return-wing",
        currentSystemID: homeSystem, corporationID: employer.corporationID, factionID: 500001,
        pilot: { characterID: 99090201 + i } });
    });
  const flight = helpers.flight("return-wing", actors, { routeID: "return-home", currentNodeIndex: 0,
    direction: 1, phase: "docked", materialized: false, entityIDs: [], nextTransitionAtMs: now,
    homeCorporationID: employer.corporationID, homeFactionID: 500001, homeSystemID: homeSystem,
    empireTerritoryRevision: 1,
    homeStationID: home.itemID, operationalBaseStationID: home.itemID });
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ marketDaemonClient: new Proxy({}, {
    get: () => () => { throw Error("FORBIDDEN_TEST_MARKET"); } }) });
  economy._testing.setRuntimeStateForTest(helpers.buildEconomyState({ ready: true }), now);
  const universe = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { miningMissionsEnabled: true, livingUniverseMaterializationsPerTick: 10 },
    livingEconomyRuntime: economy,
    log: { info() {}, debug() {}, warn: line => assert.fail(line) } });
  const corporateTerritories = { rules: { empireTerritoryRevision: 1, hosting: [{
    corporationID: employer.corporationID, stationID: home.itemID,
    ownerCorporationID: home.corporationID, reason: "controlled authorized fixture" }] },
    corporations: [{ corporationID: employer.corporationID, factionID: employer.factionID, specialty: "mining",
      bases: [{ stationID: home.itemID, systemID: homeSystem, operatingSystemIDs: [homeSystem], routeIDs: [flight.routeID] }] }] };
  const { state } = helpers.installUniverse({ runtime: universe, actors, flights: [flight], nowMs: now, corporateTerritories });
  const ledger = universe.machines.getCorporationStockLedger(); ledger.clear();
  ledger.factionAccess.configure(state);
  assert.equal(ledger.factionAccess.authorize(employer, home.itemID), true);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).issued, 2);
  const route = { routeID: flight.routeID, kind: "duty", systemID: homeSystem,
    systemIDs: [homeSystem], stationID: home.itemID, dutyAnchorID: home.itemID,
    resourceFamily: "ore", station: home };
  universe._testing.setRouteDefinitionsForTest([route]);
  assert.equal(universe.journeys.assign(flight.flightID, { ownerID, kind: "mining_expedition",
    destination: { systemID: homeSystem, anchorID: home.itemID } }, now).success, true);
  universe.journeys.tick(space, flight, now); universe.journeys.tick(space, flight, now + 5000);
  assert.equal(flight.missionJourney.status, "arrived"); assert.equal(flight.materialized, true);
  const miner = scene.getEntityByID(actors[0].liveEntityID), support = scene.getEntityByID(actors[1].liveEntityID);
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const miningState = require("../src/services/mining/miningRuntimeState");
  const rock = scene.staticEntities.find(e => e.kind === "asteroid" && miningState.getMineableState(scene, e.itemID)?.yieldKind === "ore");
  assert.ok(rock);
  for (const ship of [miner, support]) {
    ship.position = { ...rock.position }; ship.mode = "STOP"; ship.speedFraction = 0;
    ship.velocity = { x: 0, y: 0, z: 0 };
    scene.positionAuthority?.commitEntity(ship, { atSimTimeMs: scene.getCurrentSimTimeMs(), forceRevision: true, reason: "test-mining-position" });
  }
  const fleet = ops.registerAmbientMiningFleet({ scene, source: "livingUniverse", operatorKind: "living_universe",
    operatorID: flight.flightID, systemID: homeSystem, minerEntityIDs: [miner.itemID], haulerEntityIDs: [support.itemID] });
  assert.equal(fleet.success, true); flight.miningFleetID = fleet.data.fleetID;
  t.after(() => { universe.machines.cleanupPhysicalFlight(flight); scene.sessions.clear(); });
  return { space, npc, ops, native, scene, miner, support, rock, fleet: fleet.data, universe, economy,
    flight, actors, state, ledger, route, now, ownerID, home };
}

test("a fresh native wing stops actual bursts, strip miners and drones, returns for 12 unobserved hours and delivers once", {
  skip: skip || reference.requireTables(["dbuffCollections"]),
}, async t => {
  const f = fixture(t);
  const fitting = require("../src/services/fitting/liveFittingState"), equipment = require("../src/space/npc/npcEquipment");
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const module = equipment.getNpcFittedModuleItems(f.miner).find(item => fitting.getTypeEffectRecords(item.typeID)
    .some(effect => require("../src/services/mining/miningDogma").isMiningEffectRecord(effect, item)));
  assert.ok(module);
  assert.equal(f.scene.finalizeTargetLock(f.miner, f.rock, { notifySelf: false, notifyTarget: false }).success, true);
  const effect = fitting.getTypeEffectRecords(module.typeID).find(record =>
    require("../src/services/mining/miningDogma").isMiningEffectRecord(record, module));
  const activation = port.activateGenericModule(f.miner, module, effect.name, { targetID: f.rock.itemID, repeat: 100 });
  assert.equal(activation.success, true, JSON.stringify(activation));
  assert.equal(f.miner.activeModuleEffects.get(module.itemID).miningEffect, true);
  assert.ok(f.ops._testing.maintainMiningSupportBursts(f.scene, f.fleet).activeCount > 0);
  assert.ok([...f.support.activeModuleEffects.values()].some(effect => effect.commandBurstEffect));
  f.ops._testing.syncFleetMiningDrones(f.scene, f.fleet, f.miner, f.rock, f.scene.getCurrentSimTimeMs());
  const droneIDs = [...f.fleet.miningDroneFlights[f.miner.itemID].droneEntityIDs]; assert.ok(droneIDs.length > 0);
  const ore = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar").match;
  f.ops.appendNpcMiningCargo(f.miner, ore.typeID, 125);
  f.universe.machines.capturePhysicalMiningCargo(f.space, f.route, f.flight, f.now + 6000, { complete: true });
  assert.equal(f.flight.miningManifest.ore.reduce((n, row) => n + row.quantity, 0), 125);
  f.flight.lowsecExpedition = { ownerID: f.ownerID, status: "returning", startedAtMs: f.now,
    homeStationID: f.home.itemID, systemIDs: [f.scene.systemID], factionID: f.flight.homeFactionID,
    site: { systemID: f.scene.systemID, anchorID: f.rock.itemID }, typeID: ore.typeID };
  assert.equal(f.universe.journeys.returnHome(f.flight.flightID, f.ownerID, f.now + 7000).success, true);
  assert.equal(f.miner.activeModuleEffects.has(module.itemID), false);
  assert.equal([...f.support.activeModuleEffects.values()].some(effect => effect.commandBurstEffect), false);
  assert.equal(f.miner.lockedTargets.has(f.rock.itemID), false);
  for (const id of droneIDs) assert.equal(f.scene.getEntityByID(id), null, "real mining drones recalled at departure");
  f.scene.sessions.clear();
  let returnedAt = null;
  for (let at = f.now + 8000; at <= f.now + 12 * 3600_000; at += 1000) {
    f.universe.journeys.tick(f.space, f.flight, at);
    if (!f.flight.missionJourney && returnedAt === null) returnedAt = at;
  }
  assert.ok(returnedAt !== null); assert.equal(f.flight.phase, "docked");
  assert.equal(f.scene.getEntityByID(f.miner.itemID), null); assert.equal(f.scene.getEntityByID(f.support.itemID), null);
  f.universe.expeditions.tick(f.now + 12 * 3600_000);
  const deposits = Object.values(f.economy._testing.getRuntimeState().miningDeposits);
  assert.equal(deposits.length, 1); assert.equal(deposits[0].oreUnits, 125);
  assert.equal(f.flight.lowsecExpedition.status, "complete");
  assert.deepEqual(f.actors[0].miningHold.ore, []);
  assert.equal(f.economy.notifyMiningArrival(f.flight, f.home.itemID, f.now + 12 * 3600_000 + 1000), true);
  assert.equal(Object.keys(f.economy._testing.getRuntimeState().miningDeposits).length, 1);
  const before = f.ledger.factionResources.available(500001, ore.typeID, f.home.itemID);
  const economyState = f.economy._testing.getRuntimeState();
  const settlement = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/09-miningSettlement");
  const settlementPort = { runtimeState: economyState, getCorporationStockLedger: () => f.ledger,
    getStockInputPlan: () => ({}), catalog: require("../src/space/npc/ambientTraffic/livingEconomyCatalog"),
    getStockRow: f.economy._testing.getStockRow,
    adjustStock: async () => assert.fail("a raw NPC delivery must stay in faction custody"),
    adjustStocks: async () => assert.fail("a raw NPC delivery must stay in faction custody"),
    processPendingMiningDeposits: f.economy._testing.processPendingMiningDeposits,
    commitFactionSource() {
      const storage = require("../src/space/npc/ambientTraffic/livingEconomyState");
      assert.equal(storage.writeState(economyState, { force: true, fullRewrite: true }).success, true);
      assert.equal(storage.flushDurably().success, true);
    },
    // #271: settlement takes the shared faction view from its port; build it from
    // these same members, as production does, so raw stock writes still fail here.
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: f.ledger, catalog: settlementPort.catalog, getStockRow: settlementPort.getStockRow,
      adjustStock: settlementPort.adjustStock, adjustStocks: settlementPort.adjustStocks,
      commitFactionSource: settlementPort.commitFactionSource }) };
  const settle = at => {
    const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(deposits[0].corporationID);
    assert.equal(f.ledger.factionAccess.authorize(employer, deposits[0].destinationStationID), true,
      JSON.stringify({ corporationID: employer.corporationID, destination: deposits[0].destinationStationID,
        home: f.home.itemID, plan: f.state.corporateTerritories }));
    return settlement.run({ port: settlementPort, pass: new Map([["stockMap", new Map()]]),
      nowMs: at, livingState: f.state });
  };
  await settle(f.now + 12 * 3600_000);
  assert.equal(deposits[0].status, "delivered", deposits[0].lastError);
  await settle(f.now + 12 * 3600_000 + 1000);
  assert.equal(f.economy._testing.getRuntimeState().metrics.miningDepositsDelivered, 1);
  assert.equal(f.ledger.factionResources.available(500001, ore.typeID, f.home.itemID) - before, 125);
  const disposed = f.space.prepareEmptySolarSystemSceneForDisposal(f.scene);
  assert.equal(disposed.success, true, disposed.errorMsg);
});
