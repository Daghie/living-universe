"use strict";

// Fighter abilities ordered beyond their range, as stock EveJS 261223.2 does it
// (LU's own approach orders and warp chase were dropped in the port): the order
// stays pending while the squadron closes in and the ability starts inside its
// optimal range. Everything the runtime reaches for is stood in for at the seam
// it already has, so no world data or live scene is needed.

// The stock distribution has no testEnv helper. Keep this fixture runnable
// there with the same disposable-store attestation, before product imports.
const fs = require("node:fs");
if (fs.existsSync(require("node:path").join(__dirname, "helpers/testEnv.js"))) {
  require("./helpers/testEnv")();
} else {
  const stockPath = require("node:path");
  const storeRoot = fs.mkdtempSync(stockPath.join(require("node:os").tmpdir(), "fighter-test-"));
  const dataDir = stockPath.join(storeRoot, "data");
  fs.mkdirSync(dataDir);
  fs.writeFileSync(stockPath.join(storeRoot, ".evejs-test-store-attestation.json"), JSON.stringify({
    schemaVersion: 1, kind: "evejs-test-store",
    createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot, dataDir,
  }));
  Object.assign(process.env, {
    EVEJS_SPACE_RUNTIME_AUTOSTART: "0", EVEJS_SKIP_NPC_STARTUP: "1",
    EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: storeRoot,
    EVEJS_GAMESTORE_DATA_DIR: dataDir,
    EVEJS_DATA_ROOT: process.env.EVEJS_DATA_ROOT || stockPath.join(storeRoot, "runtime"),
  });
  process.on("exit", () => {
    const workerFile = require.resolve("../src/gameStore/persistenceWorker");
    const worker = require.cache[workerFile]?.exports;
    if (worker?.isActive()) { worker.waitForStartup(5000); worker.drain(5000); }
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });
}

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const srcRoot = path.join(__dirname, "..", "src");
const fighterDir = path.join(srcRoot, "services/fighter");

const SHIP_ID = 9001;
const FIGHTER_ID = 9002;
const TARGET_ID = 9003;
const RANGE = 5000;
const FALLOFF = 1000;

const state = { meta: null, metas: null, safetyAllowed: true };
const calls = { follow: [], orbit: [], aggression: 0, shots: 0, deactivated: [], warp: [], stop: 0 };

const { FIGHTER_TUBE_FLAGS } = require(path.join(fighterDir, "fighterInventory"));
const fighterDogma = require(path.join(fighterDir, "fighterDogma"));
fighterDogma.resolveFighterAbilitySnapshot = (_fighter, _controller, slot) => state.metas?.[slot] || state.meta;

const rangeDecision = require(path.join(srcRoot, "space/destiny/authority/sceneRangeDecision"));
rangeDecision.getSceneSurfaceDistance = (scene, a, b) => {
  const dx = a.position.x - b.position.x;
  return Math.max(0, Math.abs(dx) - (a.radius || 0) - (b.radius || 0));
};

const crimewatchState = require(path.join(srcRoot, "services/security/crimewatchState"));
crimewatchState.evaluateOffensiveAggression = () => ({ success: state.safetyAllowed, data: {} });
crimewatchState.recordHighSecCriminalAggression = () => {
  calls.aggression += 1;
  return { success: true };
};

const scene = {
  systemID: 30000142,
  dynamicEntities: new Map(),
  entities: new Map(),
  nowMs: 1000,
  getCurrentSimTimeMs() { return this.nowMs; },
  getEntityByID(id) { return this.entities.get(Number(id)) || null; },
  // EveJS 261028: a warp order waits in the scene's movement queue until the next Destiny tick.
  queuedWarps: new Set(),
  hasQueuedWarpOrder(entity) { return this.queuedWarps.has(entity); },
  followShipEntity(entity, targetID, range) {
    calls.follow.push([entity.itemID, targetID, range]);
    Object.assign(entity, { mode: "FOLLOW", targetEntityID: targetID, followRange: range });
    return true;
  },
  stopShipEntity(entity) { calls.stop += 1; entity.mode = "STOP"; return true; },
  orbitShipEntity(entity, targetID, range) {
    calls.orbit.push([entity.itemID, targetID, range]);
    Object.assign(entity, { mode: "ORBIT", targetEntityID: targetID, orbitDistance: range });
    return true;
  },
  warpDynamicEntityToPoint(entity, point, options) {
    calls.warp.push({ fighterID: entity.itemID, point: { ...point }, options });
    // EveJS 261028: a warp is a Ball in mode WARP, past its align once effectStamp >= 0.
    entity.mode = "WARP";
    entity.effectStamp = 0;
    entity.warpDestination = { targetPoint: { ...point } };
    return { success: true };
  },
  broadcastSpecialFx() {},
  scheduleWatcherMovementAnchor() {},
};

const owner = {
  characterID: 77,
  _space: { systemID: 30000142 },
  sendNotification(name, _client, payload) {
    if (name === "OnFighterAbilitySlotDeactivated") calls.deactivated.push(payload);
  },
};

const runtimeStub = {
  ensureScene: () => scene,
  getSceneForSession: () => scene,
  droneInterop: {
    resolveTurretShot() { calls.shots += 1; return { hit: false, shotDamage: null }; },
    getCombatMessageHitQuality: () => 0,
    applyWeaponDamageToTarget: () => null,
    getAppliedDamageAmount: () => 0,
    noteKillmailDamage() {},
    recordKillmailFromDestruction() {},
    notifyWeaponDamageMessages() {},
  },
};
const runtimePath = require.resolve(path.join(srcRoot, "space/runtime"));
require.cache[runtimePath] = { id: runtimePath, filename: runtimePath, loaded: true, exports: runtimeStub };

const characterState = require(path.join(srcRoot, "services/character/characterState"));
characterState.getActiveShipRecord = () => ({ itemID: SHIP_ID, ownerID: owner.characterID, typeID: 23919 });

// 261108.1 bounds fighter orders by the fighter's targeting range around the carrier (F2 below).
// Pin it here, before fighterRuntime destructures the reader, so the rows do not need SDE data.
const CONTROL_RANGE_METERS = 60_000;
const liveFittingState = require(path.join(srcRoot, "services/fitting/liveFittingState"));
const readTypeAttribute = liveFittingState.getTypeAttributeValue;
liveFittingState.getTypeAttributeValue = (typeID, name) =>
  name === "maxTargetRange" ? CONTROL_RANGE_METERS : readTypeAttribute(typeID, name);

const sessionRegistry = require(path.join(srcRoot, "services/chat/sessionRegistry"));
// EWAR removal is watched at the seam; the HUD icons are stood in for before
// fighterRuntime destructures them.
const hudIconStates = require(path.join(srcRoot, "space/runtime/hudIconStates"));
hudIconStates.removeHostileHudState = () => {};
const hostileModuleRuntime = require(path.join(srcRoot, "space/modules/hostileModuleRuntime"));
const removedEwar = [];
hostileModuleRuntime.removeHostileModuleState = ({ targetEntity, sourceEntity }) => {
  removedEwar.push([sourceEntity.itemID, targetEntity.itemID]);
  return { success: true, data: { aggregateChanged: false, removedRecord: true } };
};
const fighterRuntime = require(path.join(fighterDir, "fighterRuntime"));

function baseMeta(overrides = {}) {
  return {
    slotID: 0,
    targetMode: "itemTargeted",
    isOffensive: true,
    offensiveKind: "turret",
    rangeMeters: RANGE,
    falloffMeters: FALLOFF,
    durationMs: 6000,
    chargeCount: null,
    cooldownMs: null,
    rearmTimeMs: null,
    ...overrides,
  };
}

function reset(meta) {
  state.meta = meta;
  state.metas = null;
  state.safetyAllowed = true;
  owner._space = { systemID: scene.systemID };
  calls.warp.length = 0;
  calls.stop = 0;
  calls.follow.length = 0;
  calls.orbit.length = 0;
  calls.deactivated.length = 0;
  calls.aggression = 0;
  calls.shots = 0;
  scene.nowMs = 1000;
  scene.queuedWarps.clear();
  scene.entities.clear();
  scene.dynamicEntities.clear();
  const ship = { itemID: SHIP_ID, kind: "ship", position: { x: 0, y: 0, z: 0 }, radius: 0, systemID: 30000142, session: owner };
  const fighter = {
    itemID: FIGHTER_ID, kind: "fighter", typeID: 40362, controllerID: SHIP_ID,
    controllerOwnerID: owner.characterID, position: { x: 0, y: 0, z: 0 }, radius: 0, systemID: 30000142,
    fighterAbilityStates: {}, tubeFlagID: FIGHTER_TUBE_FLAGS[0], squadronSize: 1,
    shieldCapacity: 100, armorHP: 100, structureHP: 100,
  };
  const target = { itemID: TARGET_ID, kind: "ship", shieldCapacity: 1000, armorHP: 1000, structureHP: 1000, position: { x: 50000, y: 0, z: 0 }, radius: 0, systemID: 30000142 };
  for (const e of [ship, fighter, target]) scene.entities.set(e.itemID, e);
  scene.dynamicEntities.set(FIGHTER_ID, fighter);
  return { ship, fighter, target };
}

sessionRegistry.register(owner);
test.after(() => sessionRegistry.unregister(owner));

function state0(fighter) {
  return fighter.fighterAbilityStates[0] || null;
}

function tickAt(nowMs) {
  scene.nowMs = nowMs;
  fighterRuntime.tickScene(scene, nowMs);
}

function assertNotStarted(fighter) {
  assert.equal(state0(fighter), null, "no charge, cooldown or duration spent");
  assert.equal(calls.shots, 0);
  // Stock records the aggression once when the order is given.
  assert.equal(calls.aggression, 1);
}

test("out-of-range order is accepted, stays pending, and starts inside optimal range", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3, rearmTimeMs: 20000 }));
  const result = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(result.success, true, JSON.stringify(result.errors));
  assert.deepEqual(fighter.pendingAbilityActivation, { slotID: 0, targetID: TARGET_ID });
  assert.equal(calls.orbit.length, 1, "squadron is sent toward the target");
  assert.equal(calls.orbit[0][1], TARGET_ID);
  assertNotStarted(fighter);

  tickAt(2000);
  assertNotStarted(fighter);

  target.position.x = RANGE - 10;
  tickAt(3000);
  const active = state0(fighter);
  assert.ok(active && active.activeUntilMs === 3000 + 6000, "duration starts on arrival");
  assert.equal(active.remainingChargeCount, 2, "charge spent on arrival");
  assert.equal(active.targetID, TARGET_ID);
  assert.equal(fighter.pendingAbilityActivation, undefined);
  assert.equal(calls.aggression, 2, "recorded at the order and again at the start");
  assert.equal(calls.shots, 1, "fires once on arrival");
});

test("falloff does not count as in range: the order waits for optimal", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  target.position.x = RANGE + FALLOFF - 10;
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  tickAt(2000);
  assert.ok(fighter.pendingAbilityActivation);
  assertNotStarted(fighter);
});

test("a continuous attack first shoots one cycle after it starts", () => {
  const { fighter, target } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  target.position.x = RANGE - 10;
  tickAt(2000);
  assert.equal(state0(fighter).activeUntilMs, 8000);
  assert.equal(calls.shots, 0);
  tickAt(8000);
  assert.equal(calls.shots, 1);
});

test("target leaving the scene ends the pending order, with no automatic recall", () => {
  const { fighter } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  scene.entities.delete(TARGET_ID);
  tickAt(2000);
  assert.equal(fighter.pendingAbilityActivation, undefined);
  assert.notEqual(fighter.fighterCommand, "RECALL_TUBE");
  assert.equal(calls.deactivated.length, 1, "client slot goes back to idle");
  assertNotStarted(fighter);
});

test("deactivating a pending order cancels it and tells the client once", async () => {
  const { fighter, target } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  fighterRuntime.deactivateAbilitySlots(owner, [FIGHTER_ID], 0);
  assert.equal(fighter.pendingAbilityActivation, undefined);
  // The notice is queued with setImmediate; left unread it would arrive in a later row.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.deactivated, [[FIGHTER_ID, 0, null]]);
  target.position.x = RANGE - 10;
  tickAt(2000);
  assertNotStarted(fighter);
});

test("a far target is not warped to and the order has no expiry", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  target.position.x = 1000000000;
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  tickAt(2000);
  tickAt(24 * 60 * 60 * 1000);
  assert.equal(calls.warp.length, 0);
  assert.ok(fighter.pendingAbilityActivation);
  assertNotStarted(fighter);
});

test("point-targeted abilities keep their range refusal", () => {
  const { fighter } = reset(baseMeta({ targetMode: "pointTargeted", offensiveKind: null, isOffensive: false }));
  const result = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, { x: 90000, y: 0, z: 0 });
  assert.equal(result.success, false);
  assert.match(String(JSON.stringify(result.errors)), /outside fighter ability range/);
  assert.equal(state0(fighter), null);
});

function assertOrderCancelled(fighter) {
  assert.equal(fighter.pendingAbilityActivation, undefined);
  assert.deepEqual(calls.deactivated, [[FIGHTER_ID, 0, null]], "client slot goes back to idle");
}

test("a recall cancels the pending order", () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.ok(fighter.pendingAbilityActivation);
  assert.equal(fighterRuntime.recallFightersToTubes(owner, [FIGHTER_ID]).success, true);
  assertOrderCancelled(fighter);
  assert.equal(fighter.fighterCommand, "RECALL_TUBE");
});

test("a manual move cancels the pending order", () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.ok(fighter.pendingAbilityActivation);
  fighterRuntime.executeMovementCommandOnFighters(owner, [FIGHTER_ID], "STOP");
  assertOrderCancelled(fighter);
});

test("another slot's order replaces the pending one and switches its slot off", async () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  state.metas = { 1: baseMeta({ slotID: 1, chargeCount: 3 }) };
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 1, TARGET_ID).success, true);
  assert.deepEqual(fighter.pendingAbilityActivation, { slotID: 1, targetID: TARGET_ID });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.deactivated, [[FIGHTER_ID, 0, null]]);
});

test("a destroyed squadron's EWAR is switched off", () => {
  const { fighter } = reset(baseMeta({
    offensiveKind: null, isOffensive: false, effectFamily: "fighterAbilityTackle",
  }));
  fighter.fighterAbilityStates = { 0: { targetID: TARGET_ID } };
  fighter.controllerID = 0;
  fighter.tubeFlagID = 0;
  removedEwar.length = 0;
  fighterRuntime.handleFighterDestroyed(scene, fighter);
  assert.deepEqual(removedEwar, [[FIGHTER_ID, TARGET_ID]]);
});
