"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkWorldData();
const { startBusyFlush, releaseBusyFixture } = require("./helpers/busyFlush");
const skip = reference.available ? false : reference.reason;
const { setTimeout: delay } = require("node:timers/promises");

// Owner, 24 Oct 2026: a busy source fence waits without blocking the tick.
async function finishFence(action) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try { const result = action(); if (result?.pending !== true) return result; }
    catch (error) { if (error.pending !== true) throw error; }
    await delay(10);
  }
  assert.fail("moon fence remained pending past the fixture deadline");
}

function occupiedBelt(band) {
  const world = require("../src/space/worldData"), policy = require("../src/services/mining/lowsecResourcePolicy");
  for (const system of world.getSolarSystems()) {
    if (policy.resolveSystemResourceBand(system.solarSystemID) !== band) continue;
    const belt = world.getAsteroidBeltsForSystem(system.solarSystemID).find(row => policy.moonBelts.occupied(Number(row.itemID), band));
    if (belt) return { systemID: system.solarSystemID, belt };
  }
  assert.fail(`no occupied ${band} belt in the reference map`);
}
function fakeScene(systemID, entities) {
  const byID = new Map(entities.map(row => [row.itemID, row]));
  return { systemID, staticEntities: entities, getEntityByID: id => byID.get(id),
    removeStaticEntity(id) { byID.delete(id); this.staticEntities = this.staticEntities.filter(row => row.itemID !== id); },
    broadcastDestinyUpdates() {}, clearAllTargetingForEntity() {} };
}

test("adding actual moon geology preserves every ordinary asteroid and agrees with off-grid baselines", { skip }, async () => {
  const mining = require("../src/services/mining/miningRuntimeState"), asteroids = require("../src/space/asteroids/asteroidService");
  const repo = require("../src/gameStore");
  const policy = require("../src/_secondary/moonBeltPolicy");
  const generateMoon = mining.getMoonBeltEntities;
  for (const band of ["highsec", "lowsec", "nullsec"]) {
    const { systemID, belt } = occupiedBelt(band); const options = { beltIDs: [belt.itemID] };
    let ordinary;
    try { mining.getMoonBeltEntities = () => []; ordinary = asteroids.buildSystemAsteroidEntities(systemID, options).data.entities; }
    finally { mining.getMoonBeltEntities = generateMoon; }
    repo.ensureTable(mining.MINING_RUNTIME_TABLE);
    startBusyFlush(repo, mining.MINING_RUNTIME_TABLE);
    await finishFence(() => mining.getMoonBeltEntities(systemID, belt));
    const generated = asteroids.buildSystemAsteroidEntities(systemID, options).data.entities;
    assert.deepEqual(generated.filter(row => row.resourceSource !== policy.SOURCE), ordinary);
    const moon = generated.filter(row => row.resourceSource === policy.SOURCE); assert.equal(moon.length, 2);
    assert.equal(mining.ensurePersistedAsteroidBaselines(systemID, options).success, true);
    const scene = fakeScene(systemID, generated); mining.ensureSceneMiningState(scene);
    for (const rock of moon) {
      const observed = mining.getMineableState(scene, rock.itemID), saved = mining.readPersistedSystemEntities(systemID)[rock.itemID];
      assert.equal(observed.remainingQuantity, saved.remainingQuantity); assert.equal(observed.yieldTypeID, saved.yieldTypeID);
      assert.equal(observed.resourceSource, policy.SOURCE); assert.equal(observed.resourceGeneration, 1);
      assert.equal(rock.slimTypeID, saved.yieldTypeID); assert.equal(saved.unitVolume, 10);
      assert.ok(policy.tiers(band).includes(policy.ore(saved.yieldTypeID).tier));
    }
    assert.equal(moon.reduce((sum, rock) => sum + mining.getMineableState(scene, rock.itemID).remainingQuantity * 10, 0), policy.CAP_M3[band]);
  }
  releaseBusyFixture(repo, mining.MINING_RUNTIME_TABLE); // v35 lane: do not leave the product #608 marker behind
});

test("partial and empty moon rows survive the ordinary downtime reset and a durable read", { skip }, async t => {
  const mining = require("../src/services/mining/miningRuntimeState"), repo = require("../src/gameStore");
  const { systemID, belt } = occupiedBelt("highsec");
  await finishFence(() => mining.getMoonBeltEntities(systemID, belt));
  const generated = require("../src/space/asteroids/asteroidService").buildSystemAsteroidEntities(systemID, { beltIDs: [belt.itemID] }).data.entities;
  const moon = generated.filter(row => row.resourceSource === "moon-belt");
  const request = { transactionID: "moon-world-partial", eventID: "world-miner", systemID, beltID: belt.itemID,
    allocations: [{ entityID: moon[0].itemID, requestedQuantity: 13 }] };
  const execution = { nowMs: 1000, isSystemSceneLoaded: () => false };
  const committed = await finishFence(() => mining.applyPersistedMiningBatch(request, execution)); assert.equal(committed.success, true);
  assert.equal(mining.applyPersistedMiningBatch(request, execution).idempotent, true);
  const before = mining.readPersistedSystemEntities(systemID)[moon[0].itemID];
  mining.resetPersistedBeltAsteroidState();
  assert.deepEqual(mining.readPersistedSystemEntities(systemID)[moon[0].itemID], before);
  assert.equal(mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs: [belt.itemID] }).success, true);
  assert.equal(mining.readPersistedSystemEntities(systemID)[moon[0].itemID].remainingQuantity, 387);
  assert.equal(repo.flushTableSync(mining.MINING_RUNTIME_TABLE).success, true);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(repo._sqliteDbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT key, json FROM "miningRuntimeState"').all();
    const persisted = require("../src/gameStore/sqliteStore").assembleFromRows(mining.MINING_RUNTIME_TABLE,
      Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.json)])));
    assert.equal(persisted.systems[systemID].entities[moon[0].itemID].remainingQuantity, 387);
    assert.equal(persisted.systems[systemID].moonBelts[belt.itemID].generation, 1);
  } finally { db.close(); }
  const drain = { ...request, transactionID: "moon-world-drain", allocations: moon.map(rock => ({ entityID: rock.itemID, requestedQuantity: 1000 })) };
  const handoffs = [], flush = repo.flushTableAsync;
  t.mock.method(repo, "flushTableAsync", (...args) => {
    const result = flush(...args);
    if (args[0] === mining.MINING_RUNTIME_TABLE) handoffs.push(result);
    return result;
  });
  // Direct lane: a batch posted to the worker is pending until acknowledged, so the first answer is pending
  // and the caller retries the same transaction (idempotent) after the ack.
  const first = mining.applyPersistedMiningBatch(drain, execution);
  assert.equal(first.success, false); assert.equal(first.pending, true);
  assert.equal(handoffs[0].handedOff, true, "the mining debit is handed to the worker");
  assert.equal(handoffs[0].pendingDirty, true, "and stays pending until the worker acknowledges it");
  await repo.waitForTableFlush(mining.MINING_RUNTIME_TABLE);
  const retried = await finishFence(() => mining.applyPersistedMiningBatch(drain, execution));
  assert.equal(retried.success, true); assert.equal(retried.idempotent, true);
  t.mock.restoreAll();
  await repo.waitForTableFlush(mining.MINING_RUNTIME_TABLE);
  // Durable proof: a fresh read-only connection over the same store sees the drained rows and the committed drain.
  {
    const { DatabaseSync } = require("node:sqlite");
    const reload = new DatabaseSync(repo._sqliteDbPath, { readOnly: true });
    try {
      const rows = reload.prepare('SELECT key, json FROM "miningRuntimeState"').all();
      const reloaded = require("../src/gameStore/sqliteStore").assembleFromRows(mining.MINING_RUNTIME_TABLE,
        Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.json)])));
      for (const rock of moon) assert.equal(reloaded.systems[systemID].entities[rock.itemID].remainingQuantity, 0, "drained moon row is durable");
      assert.equal(reloaded.systems[systemID].virtualMiningTransactions["moon-world-drain"].status, "COMMITTED");
      assert.ok(reloaded.systems[systemID].moonBelts[belt.itemID].depletedAtOnlineMs >= 0, "depletion deadline is durable");
    } finally { reload.close(); }
  }
  const slot = mining.readMoonBeltSlot(systemID, belt.itemID);
  assert.ok(slot.depletedAtOnlineMs >= 0);
  assert.deepEqual(repo.readPersisted(mining.MINING_RUNTIME_TABLE,
    `/systems/${systemID}/moonBelts/${belt.itemID}`).data, slot, "the queued depletion commits the same deadline after acknowledgment");
  assert.ok(repo.readPersisted(mining.MINING_RUNTIME_TABLE, "/moonBeltClock").data.onlineMs >= slot.depletedAtOnlineMs);
  mining.clearPersistedSystemState(systemID);
  assert.deepEqual(mining.readMoonBeltSlot(systemID, belt.itemID), slot);
  const after = require("../src/space/asteroids/asteroidService").buildSystemAsteroidEntities(systemID, { beltIDs: [belt.itemID] }).data.entities;
  const scene = fakeScene(systemID, after); mining.ensureSceneMiningState(scene);
  assert.ok(!scene.staticEntities.some(row => row.resourceSource === "moon-belt"), "a new scene cannot resurrect the depleted generation");
});

test("native mining crystals restrict actual raw grades on both paths; bare miners still work", { skip }, () => {
  // Copy the small read-only type-list table into scratch before its first read.
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const { buildMiningModuleSnapshot } = require("../src/services/mining/miningDogma");
  const { matchesTypeList } = require("../src/services/inventory/typeListAuthority");
  const { isCrystalTargetCompatibleWithYield } = require("../src/services/mining/miningTargetCompatibility");
  const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
  const resolve = name => { const found = registry.resolveItemByName(name, { exactOnly: true }); assert.equal(found.success, true, name); return found.match.typeID; };
  const moduleID = resolve("Modulated Strip Miner II"), chargeID = resolve("Simple Asteroid Mining Crystal Type A I");
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, resolveItemByTypeID: registry.resolveItemByTypeID });
  const snapshots = service.buildOffGridModuleSnapshots({ shipTypeID: resolve("Covetor"), modules: [{ typeID: moduleID, quantity: 1 }],
    charges: [{ typeID: chargeID, moduleTypeIDs: [moduleID], quantityPerModule: 1 }] });
  assert.equal(snapshots.length, 1); assert.equal(snapshots[0].chargeTypeID, chargeID);
  for (const ore of require("../src/_secondary/moonBeltPolicy").ORES) {
    const target = { entityID: ore.typeID, yieldTypeID: ore.typeID, yieldKind: "ore", unitVolume: 10, remainingQuantity: 400 };
    assert.equal(isCrystalTargetCompatibleWithYield(snapshots[0], target, matchesTypeList), false, ore.name);
    assert.equal(service.runOffGridMiningCycles({ snapshots, mineables: [target], capacityM3: 35000, elapsedMs: snapshots[0].durationMs }).cyclesRun, 0);
  }
  const moonModule = service.buildOffGridModuleSnapshots({ shipTypeID: resolve("Covetor"), modules: [{ typeID: moduleID, quantity: 1 }],
    charges: [{ typeID: resolve("Ubiquitous Moon Mining Crystal Type A I"), moduleTypeIDs: [moduleID], quantityPerModule: 1 }] });
  for (const id of [45490, 46280, 46281]) assert.equal(service.compatible(moonModule[0], { yieldTypeID: id, yieldKind: "ore" }), true);
  assert.equal(service.compatible(moonModule[0], { yieldTypeID: 45510, yieldKind: "ore" }), false);
  const bare = service.buildOffGridModuleSnapshots({ shipTypeID: resolve("Covetor"), modules: [{ typeID: resolve("Strip Miner I"), quantity: 1 }] });
  const mined = service.runOffGridMiningCycles({ snapshots: bare, mineables: [{ entityID: 1, yieldTypeID: 45510, yieldKind: "ore", unitVolume: 10, remainingQuantity: 200 }],
    capacityM3: 35000, elapsedMs: bare[0].durationMs });
  assert.equal(mined.cyclesRun, 1); assert.ok(mined.transferredByTypeID[45510] > 0);
});

test("the upgrade retains an active artificial field, stops new fields and retires its expired slot", { skip }, () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(process.env.EVEJS_TEST_STORE_ROOT, "moon-test-content-packs");
  const packs = require("../src/contentPacks/contentPackManager");
  packs.installContentPack(path.join(__dirname, "../../content-packs/living-universe-lowsec-moon-ore-1.0.0.json"));
  packs.clearContentPackSnapshotForTests();
  const policy = require("../src/services/mining/lowsecResourcePolicy"), dungeon = require("../src/services/dungeon/dungeonRuntime");
  const universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  const systemID = 30001721, nowMs = 10000;
  const instance = dungeon.createInstance({ templateID: policy.moonTemplateID(policy.MOON_FAMILIES[0]), solarSystemID: systemID,
    siteKey: "legacy-moon-258", siteOrigin: "universe_dungeon", nowMs, expiresAtMs: nowMs + 86400000,
    runtimeFlags: { universeSeeded: true, universePersistent: true },
    metadata: { siteID: 900000001, spawnFamilyKey: "moon_ore", slotIndex: 0, rotationIndex: 0 }, position: { x: 1000000, y: 0, z: 0 } });
  assert.ok(!universe._testing.listCompiledSpawnFamilies().some(row => row.family === "moon_ore"));
  universe.ensureSystemUniversePersistentSites(systemID, { nowMs: nowMs + 1, includeMining: false });
  assert.ok(dungeon.getInstance(instance.instanceID), "the active legacy field must survive reconcile");
  assert.equal(dungeon.listInstancesByTemplate(instance.templateID).filter(row => row.solarSystemID === systemID).length, 1);
  const retired = universe.advanceUniversePersistentSites({ systemIDs: [systemID], nowMs: nowMs + 86400001, emitExpiryEvents: false });
  assert.ok(retired.retiredWithoutReplacementCount >= 1);
  assert.equal(dungeon.listInstancesByTemplate(instance.templateID).filter(row => row.solarSystemID === systemID).length, 0);
  universe.stopTicker();
});

test("all nine factions refine every raw moon grade with native co-products and whole portions", { skip }, async t => {
  const policy = require("../src/_secondary/moonBeltPolicy");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
  const reprocessing = require("../src/services/reprocessing/reprocessingStaticData");
  const factions = require("../src/_secondary/mineralReservePolicy").FACTIONS;
  let combinations = 0;
  for (const factionID of factions) {
    const employer = owners.EMPLOYERS.find(row => row.factionID === factionID);
    assert.ok(employer, String(factionID));
    const dock = { stationID: 60000000 + combinations, corporationID: employer.corporationID, factionID, name: "Test refinery" };
    for (const ore of policy.ORES) {
      const state = stateStore.buildDefaultState();
      const runs = await stage.planRuns(state, new Map(), { stations: [dock], refineAll: true,
        reprocessing, resolveEfficiency: () => 0.5,
        getStockRow: (_stock, _station, id) => ({ quantity: id === ore.typeID ? 250 : 0 }) }, 1000);
      assert.equal(runs.length, 1, `${factionID}: ${ore.name}`);
      assert.equal(runs[0].oreUnits, 200, "50 raw units stay as an actual sub-portion");
      assert.equal(runs[0].reason, "refine-all-delivered-ore");
      assert.deepEqual(runs[0].outputs.map(row => ({ materialTypeID: row.typeID, quantity: row.quantity }))
        .sort((a, b) => a.materialTypeID - b.materialTypeID),
        reprocessing.getTypeMaterials(ore.typeID).map(row => ({ ...row })).sort((a, b) => a.materialTypeID - b.materialTypeID),
        `${factionID}: ${ore.name} keeps every native co-product`);
      combinations++;
    }
  }
  assert.equal(combinations, 540);
  t.diagnostic(`${combinations} faction/grade combinations use native refining vectors at 50% yield`);
});
