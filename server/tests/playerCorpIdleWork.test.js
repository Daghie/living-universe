"use strict";

require("./helpers/testEnv")();

// Idle mining and idle manufacturing on eve.js: the mod's adapters
// (persisted roids and the virtual mining transaction, SDE recipes, the
// catalog's goods) and LU's idle modules over them. The real pipeline (raw's
// belt generator and mining dogma, luFleetCore's cycle arithmetic) runs in
// test/realData.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMiningState } = require("./helpers/playerCorp/miningState");
const { createIndustryRecipes } = require("./helpers/playerCorp/industryRecipes");
const { createEconomyCatalog } = require("./helpers/playerCorp/economyCatalog");
const { createIdleMining } = require("../src/_secondary/playerCorporations/playerCorpIdleMining");
const { createIdleManufacturing } = require("../src/_secondary/playerCorporations/playerCorpIdleManufacturing");

const SYSTEM = 30000001;
const BELT = 40000001;
const ORE = 1230;

// A gameStore table keyed by slash paths, as raw's repository reads it.
function memoryRepository() {
  const root = {};
  const walk = (path, create) => {
    const parts = path.split("/").filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node[part]) {
        if (!create) return { node: null, key: null };
        node[part] = {};
      }
      node = node[part];
    }
    return { node, key: parts[parts.length - 1] };
  };
  let flushes = 0;
  return {
    root,
    flushes: () => flushes,
    read(_table, path) {
      const { node, key } = walk(path, false);
      if (!node || !(key in node)) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      return { success: true, data: JSON.parse(JSON.stringify(node[key])) };
    },
    write(_table, path, value) {
      const { node, key } = walk(path, true);
      node[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(_table, path) {
      const { node, key } = walk(path, false);
      if (node) delete node[key];
      return { success: true };
    },
    flushTableSync() {
      flushes += 1;
      return { success: true };
    },
  };
}

// Raw miningRuntimeState's exported shape, over the same table.
function fakeRuntimeState(repository) {
  const updated = [];
  return {
    updated,
    MINING_RUNTIME_TABLE: "miningRuntimeState",
    readPersistedSystemEntities(systemID) {
      const result = repository.read("miningRuntimeState", `/systems/${systemID}/entities`);
      return result.success ? result.data : {};
    },
    writePersistedSystemEntity(systemID, entityID, state) {
      return repository.write("miningRuntimeState", `/systems/${systemID}/entities/${entityID}`, state).success;
    },
    ensureSceneMiningState(scene) {
      if (scene._miningRuntimeState) return scene._miningRuntimeState;
      const byEntityID = new Map();
      for (const entity of scene.staticEntities) {
        byEntityID.set(entity.itemID, {
          entityID: entity.itemID,
          beltID: entity.beltID,
          yieldTypeID: ORE,
          yieldKind: "ore",
          unitVolume: 0.1,
          originalQuantity: 1000,
          remainingQuantity: 1000,
        });
      }
      scene._miningRuntimeState = { byEntityID, persistedByEntityID: {} };
      return scene._miningRuntimeState;
    },
    updateMineableState(scene, entity, state) {
      updated.push({ entityID: entity.itemID, remainingQuantity: state.remainingQuantity });
      return { success: true };
    },
  };
}

// Raw's belt generator: three roids a belt, with deterministic IDs.
function populateBeltField(scene, belt) {
  for (let index = 0; index < 3; index += 1) {
    scene.addStaticEntity({ itemID: belt.itemID * 10 + index, beltID: belt.itemID, kind: "asteroid" });
  }
}

function miningWorld() {
  const repository = memoryRepository();
  const runtimeState = fakeRuntimeState(repository);
  let generated = 0;
  const miningState = createMiningState({
    runtimeState,
    repository,
    getBeltsForSystem: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT }] : []),
    populateBeltField: (scene, belt) => {
      generated += 1;
      populateBeltField(scene, belt);
    },
  });
  return { repository, runtimeState, miningState, generated: () => generated };
}

test("belt baselines: one full row per generated roid, generated once, existing rows win", () => {
  const { repository, runtimeState, miningState, generated } = miningWorld();
  runtimeState.writePersistedSystemEntity(SYSTEM, BELT * 10, { entityID: BELT * 10, beltID: BELT, remainingQuantity: 7, yieldKind: "ore" });
  const first = miningState.ensurePersistedAsteroidBaselines(SYSTEM, { beltIDs: [BELT] });
  assert.equal(first.success, true);
  assert.equal(first.data.seededCount, 2);
  const rows = miningState.readPersistedSystemEntities(SYSTEM);
  assert.equal(Object.keys(rows).length, 3);
  assert.equal(rows[String(BELT * 10)].remainingQuantity, 7, "a mined roid keeps its depletion");
  assert.equal(rows[String(BELT * 10 + 1)].remainingQuantity, 1000);
  miningState.ensurePersistedAsteroidBaselines(SYSTEM, { beltIDs: [BELT] });
  assert.equal(generated(), 1, "a belt is generated once a process");
  assert.ok(repository.root.systems);
});

test("a mining batch depletes the persisted roids once, replays idempotently, and is refused while somebody is there", () => {
  const { miningState } = miningWorld();
  miningState.ensurePersistedAsteroidBaselines(SYSTEM, {});
  const request = {
    transactionID: "pcm:90000001:1",
    eventID: "player-corp-member:90000001",
    systemID: SYSTEM,
    beltID: BELT,
    allocations: [{ entityID: BELT * 10 + 1, requestedQuantity: 300 }],
  };
  const busy = miningState.applyPersistedMiningBatch(request, { isSystemSceneLoaded: () => true });
  assert.equal(busy.errorMsg, "SCENE_ACTIVE");
  const done = miningState.applyPersistedMiningBatch(request, { isSystemSceneLoaded: () => false });
  assert.equal(done.success, true);
  assert.equal(done.data.results[0].acceptedQuantity, 300);
  const replay = miningState.applyPersistedMiningBatch(request, { isSystemSceneLoaded: () => false });
  assert.equal(replay.idempotent, true);
  assert.equal(miningState.readPersistedSystemEntities(SYSTEM)[String(BELT * 10 + 1)].remainingQuantity, 700);
  assert.ok(miningState.readPersistedMiningTransaction(SYSTEM, request.transactionID));
});

test("a committed batch syncs into an empty loaded scene", () => {
  const { runtimeState, miningState } = miningWorld();
  miningState.ensurePersistedAsteroidBaselines(SYSTEM, {});
  const done = miningState.applyPersistedMiningBatch({
    transactionID: "t1", eventID: "e1", systemID: SYSTEM, beltID: BELT,
    allocations: [{ entityID: BELT * 10 + 2, requestedQuantity: 50 }],
  }, { isSystemSceneLoaded: () => false });
  const roid = { itemID: BELT * 10 + 2, beltID: BELT };
  const scene = { systemID: SYSTEM, staticEntities: [roid], getEntityByID: (id) => (id === roid.itemID ? roid : null) };
  const synced = miningState.syncPersistedMiningBatchToScene(scene, done.data, {});
  assert.equal(synced.data.syncedCount, 1);
  assert.deepEqual(runtimeState.updated, [{ entityID: BELT * 10 + 2, remainingQuantity: 950 }]);
});

// LU's idle mining over the adapter, with an off-grid cycle that mines a
// fixed 400 units a window from the first roid.
function idleMiningOver(world, sessions = 0) {
  const offGrid = {
    buildOffGridYieldSnapshots: ({ modules }) => (modules.length ? [{ miningAmountM3: 10 }] : []),
    listOffGridMineables: ({ systemID, beltID }) => {
      world.miningState.ensurePersistedAsteroidBaselines(systemID, { beltIDs: [beltID] });
      return Object.values(world.miningState.readPersistedSystemEntities(systemID))
        .filter((state) => state.beltID === beltID && state.remainingQuantity > 0)
        .sort((left, right) => left.entityID - right.entityID);
    },
    runOffGridMiningCycles: ({ mineables }) => ({
      cyclesRun: 4,
      allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 440, transferredQuantity: 400, yieldTypeID: ORE, unitVolume: 0.1 }],
    }),
  };
  return createIdleMining({
    offGrid,
    miningState: world.miningState,
    belts: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT }] : []),
    neighbours: () => [],
    getScene: () => (sessions ? { sessions: new Map([[1, {}]]) } : null),
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
  });
}

test("idle mining plans a window off grid, commits it once, and the member gets the ore", () => {
  const world = miningWorld();
  const idle = idleMiningOver(world);
  const planned = idle.plan({ homeSystemID: SYSTEM, shipTypeID: 32880, modules: [{ typeID: 483, quantity: 2 }], windowMs: 3600000 });
  assert.equal(planned.success, true);
  assert.equal(planned.data.beltID, BELT);
  const pending = { ...planned.data, key: "pcm:90000001:7", characterID: 90000001 };
  const committed = idle.commit(pending, Date.now());
  assert.deepEqual(committed.data.ore, [{ typeID: ORE, quantity: 400 }]);
  const again = idle.commit(pending, Date.now());
  assert.deepEqual(again.data.ore, [{ typeID: ORE, quantity: 400 }], "a restart replays the window's ore");
  assert.equal(world.miningState.readPersistedSystemEntities(SYSTEM)[String(BELT * 10)].remainingQuantity, 560, "depleted once");
});

test("idle mining never mines a system somebody is in", () => {
  const idle = idleMiningOver(miningWorld(), 1);
  const planned = idle.plan({ homeSystemID: SYSTEM, shipTypeID: 32880, modules: [{ typeID: 483, quantity: 2 }], windowMs: 3600000 });
  assert.equal(planned.errorMsg, "BELTS_OCCUPIED");
});

// ---- manufacturing ----

const TRITANIUM = 34;
const PYERITE = 35;
function industryWorld() {
  const types = new Map([
    [TRITANIUM, { typeID: TRITANIUM, name: "Tritanium", categoryID: 4, groupID: 18, basePrice: 4, volume: 0.01 }],
    [PYERITE, { typeID: PYERITE, name: "Pyerite", categoryID: 4, groupID: 18, basePrice: 10, volume: 0.01 }],
    [500, { typeID: 500, name: "Test Laser I", categoryID: 7, groupID: 53, basePrice: 12000, volume: 5 }],
    [501, { typeID: 501, name: "Test Drill I", categoryID: 7, groupID: 54, basePrice: 9000, volume: 5 }],
    [502, { typeID: 502, name: "Test Implant", categoryID: 20, groupID: 300, basePrice: 9000, volume: 1 }],
    [503, { typeID: 503, name: "Test Rig I", categoryID: 7, groupID: 781, basePrice: 9000, volume: 5 }],
    [600, { typeID: 600, name: "Test Salvage", categoryID: 4, groupID: 754, basePrice: 500, volume: 0.01 }],
  ]);
  const blueprint = (productTypeID, materials, time = 600) => ({
    blueprintTypeID: productTypeID + 1000,
    productTypeID,
    activities: { manufacturing: { time, materials, products: [{ typeID: productTypeID, quantity: 1 }] } },
  });
  const blueprints = [
    blueprint(500, [{ typeID: TRITANIUM, quantity: 1000 }, { typeID: PYERITE, quantity: 300 }]),
    blueprint(501, [{ typeID: TRITANIUM, quantity: 500 }]),
    blueprint(502, [{ typeID: TRITANIUM, quantity: 500 }]),
    blueprint(503, [{ typeID: TRITANIUM, quantity: 100 }, { typeID: 600, quantity: 2 }]),
  ];
  const catalog = createEconomyCatalog({
    itemTypeRegistry: { resolveItemByTypeID: (typeID) => types.get(typeID) || null },
    listStations: () => [{ stationID: 60000001, regionID: 10000001 }],
    listBlueprintDefinitions: () => blueprints,
  });
  const recipes = createIndustryRecipes({
    catalog,
    getBlueprintDefinitionByProductTypeID: (typeID) => blueprints.find((row) => row.productTypeID === typeID) || null,
  });
  return { catalog, recipes };
}

test("the catalog's goods are the blueprint table's products, in LU's categories", () => {
  const { catalog } = industryWorld();
  assert.deepEqual(catalog.GOODS.map((good) => [good.typeID, good.category]), [
    [500, "combat_module"],
    [501, "mining_module"],
    [503, "combat_module"],
  ]);
  assert.equal(catalog.isMineralGood(catalog.getGood(TRITANIUM)), true);
  assert.equal(catalog.isMineralGood(catalog.getGood(600)), false);
  assert.equal(catalog.getGood(500).volume, 5);
});

test("a recipe is a blueprint in minerals; anything else has none", () => {
  const { catalog, recipes } = industryWorld();
  const recipe = recipes.getRecipe(catalog.getGood(500));
  assert.equal(recipe.timePerRunSeconds, 600);
  assert.deepEqual(recipe.materials.map((entry) => [entry.typeID, entry.quantityPerRun]), [[TRITANIUM, 1000], [PYERITE, 300]]);
  assert.equal(recipes.getRecipe(catalog.getGood(503)), null, "salvage is not a mineral");
  assert.equal(recipes.getRecipe({ typeID: 999 }), null);
});

test("idle manufacturing plans a profitable batch from seed stock and moves stock on keyed adjustments", async () => {
  const { catalog, recipes } = industryWorld();
  const stock = new Map([
    ["60000001:34", { station_id: 60000001, type_id: TRITANIUM, quantity: 10_000_000, price: 4 }],
    ["60000001:35", { station_id: 60000001, type_id: PYERITE, quantity: 1_000_000, price: 10 }],
  ]);
  const adjustments = [];
  const marketDaemon = {
    async call(method, request) {
      if (method === "GetSeedStocks") {
        return request.keys.map((key) => stock.get(`${key.station_id}:${key.type_id}`)).filter(Boolean);
      }
      adjustments.push(request);
      return { applied: true };
    },
  };
  const manufacturing = createIdleManufacturing({
    catalog,
    getRecipe: (good) => recipes.getRecipe(good),
    getStationByID: (stationID) => ({ stationID, regionID: 10000001 }),
    marketDaemon,
  });
  const planned = await manufacturing.plan({
    homeStationID: 60000001,
    levels: { industry: 3, massProduction: 1 },
    rungIndex: 0,
    windowMs: 3600000,
    spread: 0,
  });
  assert.equal(planned.success, true, planned.errorMsg);
  assert.ok(planned.data.margin > 0);
  const pending = { ...planned.data, key: "pcj:90000001:3" };
  assert.equal((await manufacturing.drawInputs(pending)).success, true);
  assert.equal((await manufacturing.deliverOutput(pending)).success, true);
  const ids = adjustments.map((entry) => entry.adjustment_id);
  assert.ok(ids.includes(`pcj:90000001:3:in:${TRITANIUM}`));
  assert.ok(ids.includes(`pcj:90000001:3:out:${planned.data.productTypeID}`));
  assert.ok(adjustments.filter((entry) => entry.adjustment_id.includes(":in:")).every((entry) => entry.delta_quantity < 0));
});

test("the ore types of a system: its belts are seeded in one baseline pass, with the same answer as belt by belt", () => {
  const BELTS = [BELT, BELT + 1, BELT + 2];
  const seeds = [];
  const ore = { [BELT]: [ORE], [BELT + 1]: [18], [BELT + 2]: [ORE, 22] };
  const idle = (batched) => createIdleMining({
    offGrid: {
      listOffGridMineables: ({ beltID }) => {
        seeds.push(["belt", beltID]);
        return ore[beltID].map((yieldTypeID) => ({ yieldTypeID }));
      },
    },
    miningState: batched ? { ensurePersistedAsteroidBaselines: (systemID, options) => { seeds.push(["system", systemID, options.beltIDs]); return { success: true }; } } : {},
    belts: () => BELTS.map((itemID) => ({ itemID })),
    neighbours: () => [],
    getScene: () => null,
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
  });
  const alone = idle(false).oreTypesIn(SYSTEM, 1);
  assert.deepEqual(seeds.map((entry) => entry[0]), ["belt", "belt", "belt"]);
  seeds.length = 0;
  assert.deepEqual(idle(true).oreTypesIn(SYSTEM, 1), alone);
  assert.deepEqual(alone, [18, 22, ORE].sort((a, b) => a - b));
  assert.deepEqual(seeds[0], ["system", SYSTEM, BELTS], "every belt seeded in one call, before the listing");
});
