"use strict";

// Mining saves (C50): a loaded system full of NPC miners, driven through the real scene tick.
//
// One ship = one mining laser on one rock. Lasers that start on the same frame are due on the same
// tick, which is the shape of the freeze: every due laser is one ore delivery inside that tick.
// The store is the typed (v35) layout a played world has: one row per system in miningRuntimeState.
//
// The test file sets EVEJS_TEST_STORE_V35=1 and calls testEnv BEFORE requiring this.
//
// Nothing here reaches into how a delivery is saved, except to count: a fix may replace every
// save call, so ore, holds, rocks and lasers are read back as STATE.

const assert = require("node:assert/strict");

// 50 belts in the static data: more than enough rocks for one per laser. C50_SYSTEM is for the green control
// of the save-cost row only (a one-belt system, whose own row is small).
const SYSTEM = Number(process.env.C50_SYSTEM || 30003080);
const LASERS = 126;
const BASE_WALLCLOCK_MS = 1_800_000_000_000;
const DOCTRINE = "jita_miner_standard_venture_v1";
const PAD_ROCK_BASE = 6_900_000_000_000;

function padRock(entityID) {
  return { version: 1, revision: 0, entityID, visualTypeID: 1230, beltID: 40_000_001, fieldStyleID: null,
    siteInstanceID: 0, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000,
    remainingQuantity: 5000, originalRadius: 500, updatedAtMs: 1_793_264_961_992 };
}

// Grow one system's persisted row to about `bytes` of JSON with rocks no ship mines, then save it.
function padSystemRow(systemID, bytes) {
  const store = require("../../src/gameStore");
  const perRock = JSON.stringify(padRock(PAD_ROCK_BASE)).length + 18;
  const size = () => {
    const read = store.read("miningRuntimeState", `/systems/${systemID}`);
    return read.success && read.data ? JSON.stringify(read.data).length : 0;
  };
  const missing = Math.max(0, Math.ceil((bytes - size()) / perRock));
  for (let i = 0; i < missing; i += 1) {
    const id = PAD_ROCK_BASE + systemID * 100_000 + i;
    assert.equal(store.write("miningRuntimeState", `/systems/${systemID}/entities/${id}`, padRock(id)).success, true);
  }
  flushMining();
  return size();
}

// The first big save can pass the 5 s fence on a loaded disk; the batch stays queued, so wait again.
function flushMining() {
  const store = require("../../src/gameStore");
  let result = store.flushTableSync("miningRuntimeState");
  for (let i = 0; i < 12 && result && result.timedOut === true; i += 1) result = store.flushTableSync("miningRuntimeState");
  assert.equal(result.success, true, JSON.stringify(result));
}

// `operatorKind`: the faction of the ships (a fix may treat some kinds of AI miner differently); none = exact.
function buildFleet({ lasers = LASERS, sharedPairs = 0, system = SYSTEM, operatorKind = null } = {}) {
  const clock = { now: BASE_WALLCLOCK_MS };
  require("../../src/space/runtime/runtimeClock").setWallclockNowProvider(() => clock.now);
  const sqliteStore = require("../../src/gameStore/sqliteStore");
  const store = require("../../src/gameStore");
  const space = require("../../src/space/runtime");
  const npc = require("../../src/space/npc/npcService");
  const equipment = require("../../src/space/npc/npcEquipment");
  const fitting = require("../../src/services/fitting/liveFittingState");
  const miningDogma = require("../../src/services/mining/miningDogma");
  const miningRuntime = require("../../src/services/mining/miningRuntime");
  const miningState = require("../../src/services/mining/miningRuntimeState");
  const { getNpcCombatPort } = require("../../src/space/npc/npcScenePort");
  const { getLivingProfileID } = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");

  store.ensureTable("miningRuntimeState");
  assert.equal(sqliteStore.isSharedSchemaTable("miningRuntimeState"), true,
    "the store must be typed (one row per system), as a played world is");

  const scene = space.ensureScene(system);
  require("../../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const rocks = scene.staticEntities
    .filter(e => e.kind === "asteroid" && miningState.getMineableState(scene, e.itemID)?.yieldKind === "ore")
    .sort((a, b) => a.itemID - b.itemID);
  assert.ok(rocks.length >= lasers, `need ${lasers} ore rocks, system ${system} has ${rocks.length}`);

  const profileID = getLivingProfileID(DOCTRINE);
  const port = getNpcCombatPort(scene, "miningOperations");
  const miners = [];
  for (let i = 0; i < lasers; i += 1) {
    // The last `sharedPairs` x 2 ships mine one rock per pair; every other ship has its own rock.
    const paired = i >= lasers - sharedPairs * 2;
    const rock = rocks[paired ? i - Math.ceil((i - (lasers - sharedPairs * 2)) / 2) : i];
    const position = { x: rock.position.x + Number(rock.radius || 0) + 500, y: rock.position.y, z: rock.position.z };
    const spawned = npc.spawnNpcBatchInSystem(system, { amount: 1, runtimeKind: "nativeAmbient", profileID,
      ...(operatorKind ? { operatorKind, transient: true } : {}),
      position, radius: 0, spawnStateOverrides: [{ position, mode: "STOP", velocity: { x: 0, y: 0, z: 0 },
        direction: { x: 1, y: 0, z: 0 } }] });
    assert.equal(spawned.success, true, spawned.errorMsg);
    const entity = spawned.data.spawned[0].entity;
    const module = equipment.getNpcFittedModuleItems(entity).find(m =>
      fitting.getTypeEffectRecords(m.typeID).some(e => miningDogma.isMiningEffectRecord(e, m)));
    assert.ok(module, "the miner has a mining laser");
    const effect = fitting.getTypeEffectRecords(module.typeID).find(e => miningDogma.isMiningEffectRecord(e, module));
    miners.push({ index: i, entity, module, effectName: effect.name, rockID: rock.itemID });
  }

  // Every delivery gets the same roll whatever order a fix handles them in: no waste, no critical.
  const deliveries = [];
  const originalCycle = miningRuntime.executeMiningCycle;
  miningRuntime.executeMiningCycle = function executeMiningCycle(cycleScene, entity, effectState, boundaryMs, options) {
    const random = Math.random;
    Math.random = () => 0.999999;
    try {
      const result = originalCycle.call(this, cycleScene, entity, effectState, boundaryMs, options);
      deliveries.push({ entityID: entity.itemID, atMs: boundaryMs, success: result?.success === true,
        stopReason: result?.stopReason || null, transferred: result?.data?.transferredQuantity || 0,
        wasted: result?.data?.wastedQuantity || 0, critical: result?.data?.criticalHitQuantity || 0 });
      return result;
    } finally {
      Math.random = random;
    }
  };

  // Every mined rock gets its saved row before the first tick. A rock without one is sized again each time the
  // scene's rock cache is rebuilt (the first tick's moon-belt pass does that) and comes out 5 % smaller for some
  // ores: an old fault with its own red row. It is not the save fix's subject, and
  // it would break the ore balance here.
  for (const rockID of new Set(miners.map(miner => miner.rockID))) {
    const saved = miningState.updateMineableState(scene, scene.getEntityByID(rockID),
      miningState.getMineableState(scene, rockID));
    assert.equal(saved.success, true, JSON.stringify(saved));
  }
  flushMining();

  // All lasers start on one frame.
  scene.tick(clock.now);
  for (const miner of miners) {
    const rock = scene.getEntityByID(miner.rockID);
    const locked = scene.finalizeTargetLock(miner.entity, rock, { nowMs: scene.getCurrentSimTimeMs() });
    assert.equal(locked.success, true, JSON.stringify(locked));
  }
  for (const miner of miners) {
    const activated = port.activateGenericModule(miner.entity, miner.module, miner.effectName, { targetID: miner.rockID });
    assert.equal(activated.success, true, JSON.stringify(activated));
  }
  const effects = miners.map(miner => miner.entity.activeModuleEffects.get(miner.module.itemID));
  const durations = new Set(effects.map(effect => effect.durationMs));
  assert.equal(durations.size, 1, `one cycle length for the fleet: ${[...durations].join(",")}`);
  const durationMs = [...durations][0];
  assert.ok(durationMs > 2000, `a laser cycle of ${durationMs} ms`);
  const startMs = clock.now;

  const tickAt = offsetMs => {
    clock.now = startMs + offsetMs;
    scene.tick(clock.now);
  };
  // Ore rows only, told by their type (the drones in the bay are cargo rows too). Not by miningRevision: a fix may
  // stop stamping it for some ships.
  const oreTypes = new Set(miners.map(miner => miningState.getMineableState(scene, miner.rockID).yieldTypeID));
  const cargoRows = miner => require("../../src/space/npc/nativeNpcStore")
    .listNativeCargoForEntity(miner.entity.itemID).filter(row => !row.moduleID && oreTypes.has(row.typeID));
  const held = miner => cargoRows(miner).reduce((sum, row) => sum + row.quantity, 0);
  const rockLeft = rockID => miningState.getMineableState(scene, rockID)?.remainingQuantity ?? 0;
  const savedRockLeft = rockID => {
    const read = store.read("miningRuntimeState", `/systems/${system}/entities/${rockID}`);
    return read.success && read.data ? read.data.remainingQuantity : null;
  };

  return { systemID: system, scene, clock, miners, deliveries, durationMs, startMs, tickAt, cargoRows, held,
    rockLeft, savedRockLeft, miningState };
}

module.exports = { SYSTEM, LASERS, buildFleet, padSystemRow, flushMining, padRock };
