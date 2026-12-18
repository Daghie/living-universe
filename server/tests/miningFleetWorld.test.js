require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();

test("Orca bursts shorten a fleet miner's real fitted laser cycles", { skip: (!world.available && world.reason) || reference.requireTables(["dbuffCollections"]) }, () => {
  const runtime = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const ops = require("../src/services/mining/miningNpcOperations");
  const mining = require("../src/services/mining/miningRuntime");
  const equipment = require("../src/space/npc/npcEquipment");
  const fitting = require("../src/services/fitting/liveFittingState");
  const { getLivingProfileID } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const scene = runtime.ensureScene(30000140);
  const spawn = (doctrineID, x) => {
    const result = npc.spawnNpcBatchInSystem(scene.systemID, { amount: 1, runtimeKind: "nativeAmbient",
      profileID: getLivingProfileID(doctrineID), position: { x, y: 0, z: 0 }, radius: 0, spawnStateOverrides: [{ position: { x, y: 0, z: 0 }, mode: "STOP", velocity: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } }] });
    assert.equal(result.success, true, result.errorMsg);
    return result.data.spawned[0].entity;
  };
  const miner = spawn("jita_miner_elite_hulk_v2", 100000000);
  const orca = spawn("jita_mining_support_orca_v2", 100005000);
  const modules = equipment.getNpcFittedModuleItems(miner);
  const isMining = require("../src/services/mining/miningDogma").isMiningEffectRecord;
  const module = modules.find(m => fitting.getTypeEffectRecords(m.typeID).some(e => isMining(e, m)));
  assert.ok(module);
  const effect = fitting.getTypeEffectRecords(module.typeID).find(e => isMining(e, module));
  const snapshot = () => mining.prepareMiningCycleBoundary(miner, { moduleID: module.itemID, moduleItemID: module.itemID, effectID: effect.effectID }, Date.now());
  const before = snapshot();
  assert.equal(before.success, true, JSON.stringify(before));
  const registered = ops.registerAmbientMiningFleet({ scene, systemID: scene.systemID, source: "livingUniverse",
    operatorKind: "living_universe", operatorID: "boost-test", minerEntityIDs: [miner.itemID], haulerEntityIDs: [orca.itemID] });
  assert.equal(registered.success, true);
  try {
    assert.equal(miner.commandBurstAffinityGroupID, orca.commandBurstAffinityGroupID);
    const bursts = ops._testing.maintainMiningSupportBursts(scene, registered.data);
    assert.ok(bursts.activeCount > 0, JSON.stringify(registered.data.commandBurstLastErrors));
    const after = snapshot();
    assert.equal(after.success, true);
    assert.ok(after.data.snapshot.durationMs < before.data.snapshot.durationMs,
      `${before.data.snapshot.durationMs} -> ${after.data.snapshot.durationMs}`);
  } finally {
    ops.cleanupMiningFleetSupport(scene, registered.data.fleetID, { unregister: true });
    npc.destroyNpcControllerByEntityID(miner.itemID, { removeContents: true });
    npc.destroyNpcControllerByEntityID(orca.itemID, { removeContents: true });
  }
});

test("mining drones deliver into the NPC hold, then recall before combat launch", { skip: !world.available && world.reason }, () => {
  const runtime = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const ops = require("../src/services/mining/miningNpcOperations");
  const drones = require("../src/services/drone/droneRuntime");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const { getLivingProfileID } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const scene = runtime.ensureScene(30000140);
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const rock = scene.staticEntities.find(e => e.kind === "asteroid" && miningState.getMineableState(scene, e.itemID)?.yieldKind === "ore");
  assert.ok(rock, "the disposable scene needs an ore asteroid");
  const spawned = npc.spawnNpcBatchInSystem(scene.systemID, { amount: 1, runtimeKind: "nativeAmbient",
    profileID: getLivingProfileID("jita_miner_standard_venture_v1"), position: rock.position, radius: 0 });
  assert.equal(spawned.success, true, spawned.errorMsg);
  const miner = spawned.data.spawned[0].entity;
  const registered = ops.registerAmbientMiningFleet({ scene, systemID: scene.systemID, source: "livingUniverse",
    operatorKind: "living_universe", operatorID: "drone-test", minerEntityIDs: [miner.itemID] });
  assert.equal(registered.success, true);
  const fleet = registered.data;
  const now = scene.getCurrentSimTimeMs();
  try {
    ops._testing.syncFleetMiningDrones(scene, fleet, miner, rock, now);
    const flight = fleet.miningDroneFlights[miner.itemID];
    assert.ok(flight.droneEntityIDs.length > 0, JSON.stringify(flight));
    const drone = scene.getEntityByID(flight.droneEntityIDs[0]);
    assert.equal(drone.droneCommand, drones.DRONE_COMMAND_MINE);
    drone.position = { ...rock.position };
    scene.positionAuthority?.commitEntity(drone, { atSimTimeMs: now, forceRevision: true, reason: "test-mining-arrival" });
    const before = ops.getNpcOreCargoSummary(miner).usedVolumeM3;
    drones.tickScene(scene, now);
    assert.ok(drone.droneMining?.nextCycleAtMs > now, JSON.stringify({command: drone.droneCommand, state: drone.activityState, mining: drone.droneMining, gap: scene.getEntitySurfaceDistance(drone,rock), now}));
    drones.tickScene(scene, drone.droneMining.nextCycleAtMs + 1);
    assert.ok(ops.getNpcOreCargoSummary(miner).usedVolumeM3 > before, "the drone must deliver real ore into the NPC hold");
    ops._testing.recallFleetMiningDrones(scene, fleet, "defense");
    assert.equal(scene.getEntityByID(drone.itemID), null);
    const stock = drones.exportManagedNpcDroneStock(scene, miner);
    assert.ok(stock);
    const controller = npc.getControllerByEntityID(miner.itemID);
    const loadout = controller.definitionSnapshot.loadout;
    const launch = drones.launchManagedTransientNpcDroneFlight(scene, miner, loadout.defenseFlights[0],
      { targetEntity: miner, bayEntries: loadout.droneBay, nowMs: now });
    assert.equal(launch.success, true, launch.errorMsg);
    assert.ok(launch.droneEntityIDs.every(id => scene.getEntityByID(id).typeID !== drone.typeID));
  } finally {
    drones.cleanupManagedTransientNpcDroneFlightsForController(scene, miner, { reason: "test_cleanup" });
    ops.cleanupMiningFleetSupport(scene, fleet.fleetID, { unregister: true });
    npc.destroyNpcControllerByEntityID(miner.itemID, { removeContents: true });
  }
});
