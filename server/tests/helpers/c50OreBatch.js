"use strict";

// C50b: NPC miners on a fake scene, mined through the real cycle, mining journal, native store and
// ore custody on a throw-away store. Require testEnv and linkReferenceData BEFORE this file.
//
// Nothing here looks at how a delivery is saved, except to count: ore is read back as state.

const assert = require("node:assert/strict");

const store = require("../../src/gameStore");
const nativeStore = require("../../src/space/npc/nativeNpcStore");
const commits = require("../../src/services/mining/miningCargoCommits");
const miningRuntime = require("../../src/services/mining/miningRuntime");
const miningState = require("../../src/services/mining/miningRuntimeState");
const npcCargo = require("../../src/services/mining/npcMiningCargo");
const custodyModule = require("../../src/services/mining/miningOreCustody");
require("../../src/services/mining/miningNpcOperations"); // wires the custody store
const ledger = require("../../src/utils/mainThreadBlockLedger");

const SYSTEM = 30000162;
const ORE = 1230; // Veldspar, 0.1 m3 a unit
const BELT = 40000001;
const SHIP_TYPE = 17478;
const MODULE_TYPE = 17912;
const MODULE_FLAG = 27;
const DURATION = 180000;
const T0 = 1800000000000;
const OWNER = 9000101;
const ORIGINAL = 1000000;

const custody = () => custodyModule.getDefaultOreCustodyService();

function rockState(rockID, remaining, original) {
  return { entityID: rockID, beltID: BELT, yieldTypeID: ORE, yieldKind: "ore", unitVolume: 0.1,
    originalQuantity: original, remainingQuantity: remaining, lastCargoCommit: null };
}

// One scene. Every rock has a saved row, as a seeded belt does.
function buildScene(rocks = []) {
  const entities = new Map();
  const scene = {
    systemID: SYSTEM,
    staticEntities: [],
    getEntityByID: id => entities.get(Number(id)) || null,
    getTargetsForEntity: () => [...entities.keys()],
    getEntitySurfaceDistance: () => 0,
    removeStaticEntity() {},
    clearAllTargetingForEntity() {},
    _miningRuntimeState: { version: 1, persistedByEntityID: {}, byEntityID: new Map() },
  };
  store.ensureTable("miningRuntimeState");
  scene.addRock = (rockID, remaining = ORIGINAL, original = remaining) => {
    entities.set(rockID, { itemID: rockID, kind: "asteroid", typeID: ORE, systemID: SYSTEM,
      position: { x: 0, y: 0, z: 0 }, radius: 0 });
    scene._miningRuntimeState.byEntityID.set(rockID, rockState(rockID, remaining, original));
    assert.equal(store.write("miningRuntimeState", `/systems/${SYSTEM}/entities/${rockID}`,
      rockState(rockID, remaining, original)).success, true);
  };
  for (const rock of rocks) scene.addRock(...[].concat(rock));
  return scene;
}

// A native NPC miner. `transient` hulls have no saved ship row, as every flight in view has.
function buildMiner(shipID, { kind = "livingUniverse", transient = true, issued = null } = {}) {
  const record = { entityID: shipID, systemID: SYSTEM, ownerID: OWNER, operatorKind: kind, transient,
    ...(kind === "livingUniverse" && !transient ? { livingUniverseActorID: `actor-${shipID}` } : {}) };
  assert.equal(nativeStore.upsertNativeEntity(record, { transient }).success, true);
  const entity = { itemID: shipID, kind: "ship", typeID: SHIP_TYPE, systemID: SYSTEM, nativeNpc: true,
    transient, operatorKind: kind, ownerID: OWNER, characterID: OWNER, position: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, radius: 0,
    activeModuleEffects: new Map(), nativeCargoItems: [] };
  if (issued) entity.corpIssuedMiningHull = issued;
  return entity;
}

// One laser cycle of `units` ore (no waste, no critical unless asked).
function mine(scene, entity, rockID, cycle = 1, { units = 1000, module = 1, paid = null, waste = 0,
  crit = 0 } = {}) {
  const moduleID = entity.itemID * 10 + module;
  const at = T0 + cycle * DURATION;
  const effectState = entity.activeModuleEffects.get(moduleID) ||
    { moduleID, targetID: rockID, miningEffect: true, durationMs: DURATION, chargeTypeID: 0 };
  effectState.targetID = rockID;
  if (paid) effectState.corpPaidMining = paid;
  entity.activeModuleEffects.set(moduleID, effectState);
  return miningRuntime.executeMiningCycle(scene, entity, effectState, at, { preparedCycle: {
    moduleItem: { itemID: moduleID, typeID: MODULE_TYPE, flagID: MODULE_FLAG, online: true,
      moduleState: { online: true } },
    snapshot: { family: "ore", moduleID, moduleTypeID: MODULE_TYPE, durationMs: DURATION,
      miningAmountM3: units / 10, wasteVolumeMultiplier: 1, wasteProbability: waste, critChance: crit,
      critQuantityMultiplier: crit ? 1 : 0 },
    cycleBoundaryMs: at } });
}

const rows = shipID => nativeStore.listNativeCargoForEntity(shipID).filter(row => !row.moduleID);
const held = shipID => rows(shipID).reduce((sum, row) => sum + row.quantity, 0);
const rockLeft = (scene, rockID) => miningState.getMineableState(scene, rockID)?.remainingQuantity ?? 0;

// Every waiting save asked for while `work` runs: the store's sync flushes, and the waits on the worker.
function countSaves(work) {
  const calls = [];
  let waits = 0;
  const originals = {};
  for (const name of ["flushTableSync", "flushTablesSync", "flushAllSync"]) {
    originals[name] = store[name];
    store[name] = function counted(table, options) {
      calls.push(`${name}:${options?.caller || [].concat(table).join("+")}`);
      return originals[name].apply(this, arguments);
    };
  }
  const originalPhase = ledger.recordPhase;
  ledger.recordPhase = function recordPhase(phase, ...rest) {
    if (phase === "waitDirect") waits += 1;
    return originalPhase.call(this, phase, ...rest);
  };
  let value;
  try { value = work(); } finally {
    Object.assign(store, originals);
    ledger.recordPhase = originalPhase;
  }
  return { calls, waits, value };
}

module.exports = { store, nativeStore, commits, miningRuntime, miningState, npcCargo, custody, ledger,
  buildScene, buildMiner, mine, rows, held, rockLeft, countSaves, rockState,
  SYSTEM, ORE, BELT, T0, DURATION, OWNER, ORIGINAL, MODULE_TYPE, MODULE_FLAG };
