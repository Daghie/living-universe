"use strict";

// A hired gas crew on a real LU ambient gas site, in a real scene: the crew is
// spawned by the mining engine with its gas fit, the custody recipient is the
// production one (bound as at boot), and the engine's own harvesting cycle
// moves gas from the site's persistent cloud into the crew hull's hold, on
// disk, cycle after cycle. The hull is placed at the cloud and the cycles are
// run directly: the fleet's flight to the cloud is the mining engine's, as for
// any crew, and is not what is under test.

const isolation = require("./helpers/testEnv")();
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const CONTRACT_ID = "gas-world-crew-1";
const OWNER = 90000001;

test("a gas crew's Venture harvests a gas site's cloud into its own hold, durably", {
  skip: linked.available ? false : linked.reason,
}, () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  require("../src/contentPacks/contentPackManager").installContentPack(
    path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.1.json"), { engineVersion: "0.12.9" });
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const authority = require("../src/services/dungeon/dungeonAuthority");
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  const universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  const gasCatalog = require("../src/_secondary/gasSiteCatalog");
  const gasSites = require("../src/_secondary/gasSites");
  const worldData = require("../src/space/worldData");
  const now = Date.now();

  // A real authored highsec gas template, its defenders cleared (a fixture
  // precondition, as in gasHarvestingFixture.cjs).
  let definition = null;
  let systemID = 0;
  for (const system of worldData.getSolarSystems()) {
    if (require("../src/space/securityBands").classifySystem(system) !== "highsec") continue;
    definition = universe.listDesiredUniverseDungeonSiteDefinitions([system.solarSystemID], now,
      { families: ["gas_nebula"] }).definitions[0];
    if (definition) { systemID = system.solarSystemID; break; }
  }
  assert.ok(definition, "a highsec system with a gas_nebula site definition");
  const chosen = gasCatalog.SITE_ROWS.map((row) => ({ id: `client-dungeon:${row.dungeonID}`,
    template: authority.getTemplateByID(`client-dungeon:${row.dungeonID}`) })).find((row) =>
    row.template?.securityBands?.includes("highsec") && (row.template.populationHints.safeFromNpc === true ||
      siteService._testing.resolveEncounterPlans(row.template.populationHints).length > 0));
  assert.ok(chosen, "a gas template with explicit defender state");
  definition.templateID = chosen.id;
  definition.spawnState = { ...definition.spawnState, populationHints: chosen.template.populationHints };
  definition.solarSystemID = systemID;
  definition.siteKey = "gas-crew-world-fixture";
  definition.metadata.siteID = 5499002590077;
  const site = dungeon.createInstance({ ...definition, lifecycleState: "active", nowMs: now });
  const plans = siteService._testing.resolveEncounterPlans(site.spawnState.populationHints);
  dungeon.mergeSpawnState(site.instanceID, { encounterStatesByKey: Object.fromEntries(plans.map((plan) =>
    [plan.key, { completedAtMs: now, remainingEntityIDs: [] }])) }, { nowMs: now, durable: true });
  const described = gasSites.findGasSites(systemID).find((row) => row.instanceID === site.instanceID);
  assert.ok(described, "the site is a live LU gas site");
  const cloudID = described.clouds[0].cloudID;

  // The crew's contract, as the contract service saves it once a site is found.
  const { buildMiningCrewContract } = require("../src/services/industrialHirelings/industrialHirelingContracts");
  const contract = {
    ...buildMiningCrewContract({ crewTypeID: "gas_venture_crew", contractID: CONTRACT_ID, serial: 1,
      ownerCharacterID: OWNER, homeStationID: 0, currentSystemID: systemID, createdAtMs: now, expiresAtMs: now + 86_400_000 }),
    state: "active", order: "support_mining", assignedSystemID: systemID, assignedSiteID: described.siteID,
  };
  const store = require("../src/services/industrialHirelings/industrialHirelingState").getDefaultStateStore();
  assert.equal(store.saveContract(contract).success, true);
  require("../src/services/industrialHirelings/industrialHirelingGasCustody").bindDefaultGasCrewCustody();

  // The scene, observed, with the site's clouds in it.
  const space = require("../src/space/runtime");
  const scene = space.ensureScene(systemID);
  scene.sessions.set(90000003, { characterID: 90000003 });
  try {
    const materialized = siteService.ensureSiteContentsMaterialized(scene, dungeon.getInstance(site.instanceID),
      { nowMs: now, broadcast: false, spawnEncounters: false });
    assert.equal(materialized.success, true, JSON.stringify(materialized));
    const cloud = scene.getEntityByID(cloudID);
    assert.ok(cloud && cloud.gasPersistentSource, "a persistent gas cloud");
    // What the hireling runtime's site anchor checks before deploying a crew there.
    assert.ok((scene.staticEntities || []).some((row) => row.gasPersistentSource === true &&
      Number(row.dungeonSiteInstanceID) === Number(site.instanceID)), "the site's clouds are in the scene's static entities");
    assert.ok(scene.getEntityByID(described.siteID), "the site's beacon is the crew's anchor");

    // The crew, spawned by the mining engine as the hireling runtime spawns it.
    const ops = require("../src/services/mining/miningNpcOperations");
    const spawned = ops.spawnManagedIndustrialMiningCrew(scene, {
      operatorKind: "industrial_hireling", operatorID: CONTRACT_ID, source: "industrial_mining_crew",
      fleetKind: "mining", resourceKind: "gas", createdByCharacterID: OWNER,
      targetShipID: described.siteID, centerTarget: cloud, onGridSupport: true, physicalShipLimit: 1,
      cargoOwnerID: OWNER, cargoTransient: false,
      roster: [{ memberID: `${CONTRACT_ID}:miner-01`, index: 0, role: "miner", managedRole: "miner",
        profileID: "industrial_crew_venture_gas", pilotIdentity: { characterID: 90000002, corporationID: 1000129 } }],
    });
    assert.equal(spawned.success, true, JSON.stringify(spawned.errorMsg || spawned.data));
    assert.equal(spawned.data.fleetRecord.resourceKind, "gas");
    const minerID = (spawned.data.minerEntityIDs || spawned.data.fleetRecord.miningWorkerEntityIDs)[0];
    const entity = scene.getEntityByID(minerID);
    assert.equal(entity.nativeNpc, true, "a crew hull is a native NPC hull");
    const registry = require("../src/services/inventory/itemTypeRegistry");
    const nativeStore = require("../src/space/npc/nativeNpcStore");
    const modules = nativeStore.listNativeModulesForEntity(minerID);
    assert.deepEqual(modules.map((row) => registry.resolveItemByTypeID(row.typeID).name)
      .filter((name) => /Gas|Miner/.test(name)).sort(), ["Gas Cloud Scoop I", "Gas Cloud Scoop I"]);

    // At the cloud (its warp in finished), locked, and the engine's own cycles run.
    entity.position = { ...cloud.position,
      x: cloud.position.x + Number(cloud.radius || 0) + Number(entity.radius || 0) + 500 };
    entity.mode = "STOP";
    entity.warpState = null;
    entity.velocity = { x: 0, y: 0, z: 0 };
    const locked = scene.finalizeTargetLock(entity, cloud, { nowMs: now });
    assert.equal(locked.success, true, JSON.stringify(locked));
    const mining = require("../src/services/mining/miningRuntime");
    const effect = modules.map((row) => ({ moduleID: row.moduleID, moduleFlagID: row.flagID, targetID: cloudID, miningEffect: true }))
      .find((row) => mining.prepareMiningCycleBoundary(entity, row, now).data?.snapshot.family === "gas");
    assert.ok(effect, "the gas fit has a harvesting cycle");
    const snapshot = mining.prepareMiningCycleBoundary(entity, effect, now).data.snapshot;
    const remaining = () => dungeon.getInstance(site.instanceID).spawnState.miningRockRemainingByID?.[cloudID] ??
      described.clouds[0].remainingQuantity;
    const hold = () => nativeStore.listNativeCargoForEntity(minerID)
      .filter((row) => !row.moduleID && row.typeID === described.clouds[0].typeID)
      .reduce((sum, row) => sum + row.quantity, 0);
    let tick = now;
    let harvested = 0;
    for (let cycle = 0; cycle < 2; cycle += 1) {
      tick += snapshot.durationMs;
      const before = remaining();
      const result = mining.executeMiningCycle(scene, entity, effect, tick);
      assert.equal(result.success, true, JSON.stringify(result));
      assert.notEqual(result.errorMsg, "GAS_NPC_CUSTODY_UNAVAILABLE");
      assert.ok(result.data.transferredQuantity > 0);
      harvested += result.data.transferredQuantity;
      assert.equal(remaining(), before - result.data.transferredQuantity - result.data.wastedQuantity);
      assert.equal(hold(), harvested, "the hold grows by what the cloud gave");
    }
    // On disk.
    const database = require("../src/gameStore");
    const rows = nativeStore.listNativeCargoForEntity(minerID).filter((row) => row.typeID === described.clouds[0].typeID);
    const persisted = database.readPersisted("npcCargo", `/cargo/${rows[0].cargoID}`);
    assert.equal(persisted.success, true);
    assert.equal(persisted.data.quantity, harvested);
    // And counted where crew ore is counted.
    assert.ok(ops.getOreCustodyLedger().minedUnitsByTypeID[described.clouds[0].typeID] >= harvested);
  } finally {
    scene.sessions.delete(90000003);
  }
});
