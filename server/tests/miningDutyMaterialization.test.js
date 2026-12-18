require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");

for (const settleOre of [false, true]) {
test(`watching a virtual duty places miners at rocks with ${settleOre ? "earned cargo" : "empty holds"}`, { skip: !reference.available && reference.reason }, () => {
  const now = 300000;
  const systemID = world.DEFAULT_SYSTEM_ID;
  const belt = { itemID: 1, radius: 50000, position: { x: 1000000, y: 0, z: 0 } };
  const rock = { itemID: 2, beltID: 1, radius: 100, kind: "asteroid", position: belt.position };
  let ship;
  let registered;
  let cargo;
  let synced = false;
  const cycleService = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    resolveItemByTypeID: require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID,
  });
  const scene = { systemID, sessions: new Map([[1, {}]]), staticEntities: [belt, rock],
    getCurrentSimTimeMs: () => now, broadcastAddBalls() {},
    getEntityByID: id => [belt, rock, ship].find(row => row?.itemID === id) };
  const space = { scenes: new Map([[systemID, scene]]) };
  const npcService = { setBehaviorOverrides() {}, getControllerByEntityID: () => null,
    spawnNpcGroupInSystem(_system, options) {
      cargo = options.cargoOverrides[0];
      ship = { itemID: 90001, kind: "ship", radius: 100, ...options.spawnStateOverrides[0] };
      return { success: true, data: { spawned: [{ entity: ship }] } };
    } };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, npcService,
    log: { warn() {}, info() {} },
    config: { livingUniverseDutyDwellSeconds: 300, livingUniverseCorporationStockEnabled: false },
    miningOffGridCycleService: { ...cycleService,
      listOffGridMineables: () => settleOre ? [{ entityID: 2, yieldTypeID: 1230,
        yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 100000 }] : [],
      buildOffGridYieldSnapshots: () => settleOre ? [{ moduleID: 1, durationMs: 30000, miningAmountM3: 10 }] : [] },
    miningRuntimeState: { getMineableState: () => ({ remainingQuantity: 1000, yieldKind: "ore" }),
      applyPersistedMiningBatch(request, options) {
        assert.equal(options.isSystemSceneLoaded(systemID), false);
        return { success: true, data: { results: request.allocations.map(row => ({ ...row,
          acceptedQuantity: row.requestedQuantity })) } };
      },
      syncPersistedMiningBatchToScene(target, _result, options) {
        assert.equal(target, scene);
        assert.equal(options.broadcast, true);
        synced = true;
        return { success: true };
      } },
    miningNpcOperations: { cleanupMiningFleetSupport() {}, registerAmbientMiningFleet(options) {
      registered = options;
      return { success: true, data: { fleetID: 1 } };
    } },
    livingEconomyRuntime: { getFlightCargo: () => [], isFlightCargoHull: () => false } });
  const actor = world.actor("miner", { profileID: require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_miner_standard_venture_v1") });
  const flight = world.flight("observed", [actor], { phase: "duty", nextTransitionAtMs: now + 1,
    miningManifest: { beltID: 1, startedAtMs: 1, ore: [], activityTimeMultiplier: 1 } });
  world.installUniverse({ runtime, actors: [actor], flights: [flight] });
  runtime.machines.tickVirtual(space, { kind: "duty", systemID, dutyAnchorID: 1 }, flight, now);
  assert.equal(flight.phase, "duty_live", flight.lastError);
  assert.ok(Math.hypot(ship.position.x - rock.position.x, ship.position.y, ship.position.z) < 10000);
  assert.equal(registered.activeAsteroidID, rock.itemID);
  assert.ok(flight.nextTransitionAtMs > now);
  if (settleOre) {
    assert.equal(synced, true);
    assert.equal(cargo[0].typeID, 1230);
    assert.equal(cargo[0].quantity, 900, "nine complete cycles are present on arrival");
    assert.equal(flight.miningManifest.virtualAccountedMs, now - 1);
  } else assert.deepEqual(cargo, []);
  runtime.machines.cleanupPhysicalFlight(flight);
});
}
