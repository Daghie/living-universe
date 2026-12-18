"use strict";

// An item-targeted fighter ability ordered on a target that is out of range is
// no longer refused: the squadron flies in and the ability is activated for
// real (charge, cooldown, duration, damage) once it is inside optimal +
// falloff, the same gate the fire cycle uses. Point-targeted abilities keep
// their range refusal. Everything the runtime reaches for is stood in for at
// the seam it already has (module exports patched before fighterRuntime
// destructures them), so no world data or live scene is needed.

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

test("out-of-range order is accepted, flies in, and fires only on arrival", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3, rearmTimeMs: 20000 }));
  const result = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(result.success, true, JSON.stringify(result.errors));
  assert.equal(state0(fighter), null, "no charge/cooldown/duration burned at the click");
  assert.equal(calls.aggression, 0);
  assert.equal(calls.follow.length, 1, "squadron is sent toward the target");
  assert.equal(calls.follow[0][1], TARGET_ID);

  scene.nowMs = 2000;
  fighterRuntime.tickScene(scene, scene.nowMs);
  assert.equal(state0(fighter), null, "still flying in");
  assert.equal(calls.shots, 0);

  target.position.x = RANGE + FALLOFF - 10;
  scene.nowMs = 3000;
  fighterRuntime.tickScene(scene, scene.nowMs);
  const active = state0(fighter);
  assert.ok(active && active.activeUntilMs === 3000 + 6000, "duration starts on arrival");
  assert.equal(active.remainingChargeCount, 2, "charge spent on arrival");
  assert.equal(active.targetID, TARGET_ID);
  assert.equal(calls.aggression, 1);
  assert.equal(calls.shots, 1, "fires once in range");
});

test("target leaving the scene during the approach ends the order cleanly", () => {
  const { fighter } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  scene.entities.delete(TARGET_ID);
  scene.nowMs = 2000;
  fighterRuntime.tickScene(scene, scene.nowMs);
  assert.equal(state0(fighter), null);
  assert.equal(fighter.fighterApproachOrders, null, "invalid target clears all deferred state");
  assert.equal(fighter.fighterCommand, "RECALL_TUBE");
  assert.deepEqual(calls.deactivated, [[FIGHTER_ID, 0, null]], "client slot goes back to idle");
  assert.equal(calls.shots, 0);
  assert.equal(calls.aggression, 0);
});

test("in-range order still activates at once, falloff counts as in range", () => {
  const { fighter, target } = reset(baseMeta());
  target.position.x = RANGE + FALLOFF - 10;
  const result = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(result.success, true);
  assert.ok(state0(fighter).activeUntilMs > 0);
  assert.equal(calls.follow.length, 0);
});

test("deactivating a pending approach cancels it; a manual move command cancels it too", () => {
  const { fighter } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.ok(fighter.fighterApproachOrders[0]);
  const result = fighterRuntime.deactivateAbilitySlots(owner, [FIGHTER_ID], 0);
  assert.equal(result.success, true);
  assert.equal(fighter.fighterApproachOrders[0], undefined);

  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  fighterRuntime.executeMovementCommandOnFighters(owner, [FIGHTER_ID], "STOP");
  assert.equal(fighter.fighterApproachOrders, null);
});

test("point-targeted abilities keep their range refusal", () => {
  const { fighter } = reset(baseMeta({ targetMode: "pointTargeted", offensiveKind: null, isOffensive: false }));
  const result = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, { x: 90000, y: 0, z: 0 });
  assert.equal(result.success, false);
  assert.match(String(JSON.stringify(result.errors)), /outside fighter ability range/);
  assert.equal(state0(fighter), null);
  assert.equal(fighter.fighterApproachOrders, undefined);
});

function tickAt(nowMs) {
  scene.nowMs = nowMs;
  fighterRuntime.tickScene(scene, nowMs);
}

function assertPendingCleared(fighter) {
  assert.equal(Object.values(fighter.fighterApproachOrders || {}).length, 0);
}

function assertNoAttack(fighter) {
  assert.equal(state0(fighter), null, "no charge, duration or cooldown consumed");
  assert.equal(calls.shots, 0);
  assert.equal(calls.aggression, 0);
}

for (const automatic of [false, true]) {
  test((automatic ? "automatic" : "explicit") + " recall cancels the pending attack before a target enters range", () => {
    const { ship, fighter, target } = reset(baseMeta({ chargeCount: 3 }));
    fighter.position.x = -20000;
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    const recalled = automatic
      ? fighterRuntime.queueControlledFightersReturnToTubes(scene, ship, {
          shipRecord: { itemID: SHIP_ID, ownerID: owner.characterID }, ownerSession: owner,
        })
      : fighterRuntime.recallFightersToTubes(owner, [FIGHTER_ID]);
    assert.equal(recalled.success, true);
    assertPendingCleared(fighter);
    assert.equal(fighter.fighterCommand, "RECALL_TUBE");
    assert.equal(calls.follow.at(-1)[1], SHIP_ID);
    target.position.x = fighter.position.x + RANGE;
    tickAt(2000);
    assertNoAttack(fighter);
    assert.equal(fighter.fighterCommand, "RECALL_TUBE");
  });
}

test("an in-range cross-slot order replaces every pending approach", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  const replacement = { ...target, itemID: TARGET_ID + 1, position: { x: 1000, y: 0, z: 0 } };
  scene.entities.set(replacement.itemID, replacement);
  assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 1, replacement.itemID).success, true);
  assertPendingCleared(fighter);
  assert.equal(fighter.fighterAbilityStates[1].targetID, replacement.itemID);
  target.position.x = RANGE;
  tickAt(2000);
  assert.equal(state0(fighter), null);
  assert.equal(calls.shots, 1, "only the replacement fires");
});

test("an untargeted cross-slot ability replaces a pending attack", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  state.metas = { 1: baseMeta({ slotID: 1, targetMode: "untargeted", isOffensive: false, offensiveKind: null }) };
  assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 1).success, true);
  assertPendingCleared(fighter);
  target.position.x = RANGE;
  tickAt(2000);
  assertNoAttack(fighter);
});

for (const inRange of [false, true]) {
  test("same-slot retarget replaces a pending order with an " + (inRange ? "in-range" : "out-of-range") + " target", () => {
    const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
    const replacement = { ...target, itemID: TARGET_ID + 1, position: { x: inRange ? 1000 : 60000, y: 0, z: 0 } };
    scene.entities.set(replacement.itemID, replacement);
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, replacement.itemID).success, true);
    target.position.x = RANGE;
    tickAt(2000);
    if (!inRange) {
      assertNoAttack(fighter);
      replacement.position.x = RANGE;
      tickAt(3000);
    }
    assert.equal(state0(fighter).targetID, replacement.itemID);
    assert.equal(calls.shots, 1);
  });
}

for (const [name, invalidate] of [
  ["removed from the scene", ({ target }) => scene.entities.delete(target.itemID)],
  ["destroyed but retained", ({ target }) => { target.destroyed = true; }],
  ["fully damaged but retained", ({ target }) => { target.conditionState = { damage: 1 }; }],
  ["docked but retained", ({ target }) => { target.session = { _space: null }; }],
  ["left the solar system but retained", ({ target }) => { target.systemID += 1; }],
  ["session jumped before scene removal", ({ target }) => { target.session = { _space: { systemID: scene.systemID + 1 } }; }],
]) {
  test("target " + name + " cancels and returns fighters to the carrier", () => {
    const entities = reset(baseMeta({ chargeCount: 3 }));
    entities.fighter.position.x = -20000;
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    invalidate(entities);
    tickAt(2000);
    assertPendingCleared(entities.fighter);
    assertNoAttack(entities.fighter);
    assert.equal(entities.fighter.fighterCommand, "RECALL_TUBE");
    assert.equal(calls.follow.at(-1)[1], SHIP_ID);
  });
}

for (const [name, invalidate] of [
  ["removed", ({ ship }) => scene.entities.delete(ship.itemID)],
  ["destroyed", ({ ship }) => { ship.destroyed = true; }],
  ["docked", () => { owner._space = null; }],
  ["left system", ({ ship }) => { ship.systemID += 1; }],
]) {
  test("carrier " + name + " clears pending attacks", () => {
    const entities = reset(baseMeta({ chargeCount: 3 }));
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    invalidate(entities);
    entities.target.position.x = RANGE;
    tickAt(2000);
    assertPendingCleared(entities.fighter);
    assertNoAttack(entities.fighter);
  });
}

for (const destroyedHook of [false, true]) {
  test("destroyed squadron clears pending attacks" + (destroyedHook ? " through the destruction handler" : " on tick"), () => {
    const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    fighter.destroyed = true;
    if (destroyedHook) fighterRuntime.handleFighterDestroyed(scene, fighter);
    else tickAt(2000);
    assertPendingCleared(fighter);
    target.position.x = RANGE;
    tickAt(3000);
    assertNoAttack(fighter);
  });
}

for (const typeID of [40362, 40559]) {
  test("fighter type " + typeID + " chases a warping target across the system and attacks only after both land", () => {
    const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
    fighter.typeID = typeID;
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    target.mode = "WARP";
    target.effectStamp = 5;
    target.warpDestination = { targetPoint: { x: 1000000000, y: 0, z: 0 } };
    target.position.x = RANGE;
    tickAt(2000);
    assertNoAttack(fighter);
    assert.ok(fighter.fighterApproachOrders[0], "warp retains a same-system target");
    target.position.x = 1000000000;
    tickAt(3000);
    assert.equal(calls.warp.length, 0, "wait for a stable landing position");
    target.mode = "STOP";
    target.effectStamp = -1;
    target.warpDestination = null;
    tickAt(4000);
    assert.equal(calls.warp.length, 1);
    assert.deepEqual(calls.warp[0].point, target.position);
    assert.equal(calls.warp[0].options.warpSpeedAU, 3);
    fighter.position.x = target.position.x - RANGE;
    tickAt(5000);
    assertNoAttack(fighter);
    fighter.mode = "STOP";
    fighter.effectStamp = -1;
    fighter.warpDestination = null;
    tickAt(6000);
    assert.equal(calls.shots, 1);
    assert.equal(state0(fighter).activeSinceMs, 6000);
    assert.equal(state0(fighter).remainingChargeCount, 2);
  });
}

test("a squadron whose warp order still waits in the movement queue is given no other order", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  target.position.x = 1000000000;
  scene.queuedWarps.add(fighter);
  tickAt(2000);
  tickAt(3000);
  tickAt(4000);
  assert.equal(calls.warp.length, 0, "the queued warp is the squadron's order until the next Destiny tick");
  scene.queuedWarps.clear();
  tickAt(5000);
  assert.equal(calls.warp.length, 1, "with the queue empty the chase warps as usual");
});

test("a valid same-system chase has no fixed expiry", () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  tickAt(24 * 60 * 60 * 1000);
  assert.ok(fighter.fighterApproachOrders[0]);
  assertNoAttack(fighter);
});

test("continuous primary attack shoots on arrival and once per later cycle", () => {
  const { fighter, target } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  target.position.x = RANGE;
  tickAt(2000);
  assert.equal(calls.shots, 1, "first shot at arrival");
  assert.equal(state0(fighter).activeSinceMs, 2000);
  tickAt(7999);
  assert.equal(calls.shots, 1);
  tickAt(8000);
  assert.equal(calls.shots, 2, "one additional shot at the cycle boundary");
  assert.equal(state0(fighter).activeUntilMs, 14000);
});

test("a refused replacement does not discard a valid pending order", () => {
  const { fighter } = reset(baseMeta());
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 1, 0).success, false);
  assert.equal(fighter.fighterApproachOrders[0].targetID, TARGET_ID);
});


test("active continuous attack waits through target warp, warps after it and resumes fire", () => {
  const { fighter, target } = reset(baseMeta());
  target.position.x = RANGE;
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.equal(calls.shots, 1);
  target.mode = "WARP";
  target.effectStamp = 5;
  target.warpDestination = { targetPoint: { x: 1000000000, y: 0, z: 0 } };
  tickAt(7000);
  assert.equal(calls.shots, 1, "no attack during target warp");
  target.mode = "STOP";
  target.effectStamp = -1;
  target.warpDestination = null;
  target.position.x = 1000000000;
  tickAt(13000);
  assert.equal(calls.warp.length, 1);
  assert.equal(calls.shots, 1);
  fighter.position.x = target.position.x - RANGE;
  tickAt(19000);
  assert.equal(calls.shots, 1, "no attack during fighter warp");
  fighter.mode = "STOP";
  fighter.effectStamp = -1;
  fighter.warpDestination = null;
  tickAt(25000);
  assert.equal(calls.shots, 2);
});

for (const departed of [false, true]) {
  test("active attack returns to carrier when target " + (departed ? "leaves system" : "docks"), () => {
    const { fighter, target } = reset(baseMeta());
    target.position.x = RANGE;
    fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    if (departed) target.systemID += 1;
    else target.session = { _space: null };
    tickAt(2000);
    assert.equal(fighter.fighterCommand, "RECALL_TUBE");
    assert.equal(calls.shots, 1);
    assert.equal(calls.follow.at(-1)[1], SHIP_ID);
  });
}

test("approach movement is not broadcast again while the same follow remains current", () => {
  reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  for (let i = 0; i < 100; i += 1) tickAt(1100 + i * 100);
  assert.equal(calls.follow.length, 1);
});

test("a short-range ability approaches inside its fire gate even when preferred orbit is larger", () => {
  const { fighter, target } = reset(baseMeta({ rangeMeters: 100, falloffMeters: 0, chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.ok(calls.follow.at(-1)[2] <= 100, "follow can actually arrive in ability range");
  fighter.position.x = target.position.x - calls.follow.at(-1)[2];
  tickAt(2000);
  assert.equal(calls.shots, 1);
});

test("zero-size retained squadron drops its pending order", () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  fighter.squadronSize = 0;
  tickAt(2000);
  assertPendingCleared(fighter);
  assertNoAttack(fighter);
});


test("native movement physically follows a target through warp and fires on landing", (t) => {
  // Stock 261115.2 builds every solar-system scene with its in-space agent scenery
  // (services/agent/inSpaceAgentScene.js), which reads the dungeon authority. This
  // fixture carries no world data, so the scenery is stood in for as empty.
  t.mock.method(require("../src/services/agent/inSpaceAgentScene"), "getStaticEntitiesForSystem", () => []);
  const { ship, fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  const originalCache = require.cache[runtimePath];
  delete require.cache[runtimePath];
  const nativeRuntime = require(runtimePath);
  const nativeScene = nativeRuntime.ensureScene(scene.systemID, {
    reconcileUniverseSites: false, refreshStargates: false,
  });
  const originalEnsure = runtimeStub.ensureScene;
  const originalSessionScene = runtimeStub.getSceneForSession;
  const originalClock = nativeScene.getCurrentSimTimeMs;
  const originalSimTime = nativeScene.simTimeMs;
  const originalWallclock = nativeScene.lastWallclockTickAt;
  nativeScene.simTimeMs = nativeScene.lastWallclockTickAt = scene.nowMs;
  nativeScene.getCurrentSimTimeMs = () => scene.nowMs;
  runtimeStub.ensureScene = runtimeStub.getSceneForSession = () => nativeScene;
  const bodies = [ship, fighter, target];
  for (const body of bodies) {
    Object.assign(body, {
      mode: "STOP", velocity: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
      targetPoint: { ...body.position }, targetEntityID: 0, speedFraction: 0,
      maxVelocity: 3000, mass: 1000000, inertia: 0.1, agility: 0.1,
      alignTime: 0.14, warpSpeedAU: 3, movementSerial: 1, movementEpoch: 1,
      lockedTargets: new Map(), pendingTargetLocks: new Map(), targetedBy: new Set(),
      activeModuleEffects: new Map(), moduleReactivationLocks: new Map(),
    });
    nativeScene.dynamicEntities.set(body.itemID, body);
  }
  try {
    assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID).success, true);
    assert.equal(calls.shots, 0);
    const destination = { x: 1000000000, y: 0, z: 0 };
    const warp = nativeScene.warpDynamicEntityToPoint(target, destination, { warpSpeedAU: 3 });
    assert.equal(warp.success, true, warp.errorMsg);
    let observedFighterWarp = false;
    let observedFighterDisplacement = false;
    for (let elapsed = 100; elapsed <= 120000 && calls.shots === 0; elapsed += 100) {
      scene.nowMs = 1000 + elapsed;
      nativeScene.tick(scene.nowMs);
      observedFighterWarp ||= fighter.mode === "WARP";
      observedFighterDisplacement ||= fighter.position.x > 1000000;
      if (fighter.mode === "WARP" || target.mode === "WARP") assert.equal(calls.shots, 0);
    }
    assert.equal(target.mode, "STOP");
    assert.equal(observedFighterWarp, true);
    assert.equal(observedFighterDisplacement, true);
    assert.equal(calls.shots, 1, "real native warp/subwarp travel reaches the firing gate");
    assert.ok(Math.abs(fighter.position.x - target.position.x) <= RANGE + FALLOFF);
    assert.equal(state0(fighter).remainingChargeCount, 2);
  } finally {
    for (const body of bodies) nativeScene.dynamicEntities.delete(body.itemID);
    nativeScene.getCurrentSimTimeMs = originalClock;
    nativeScene.simTimeMs = originalSimTime;
    nativeScene.lastWallclockTickAt = originalWallclock;
    runtimeStub.ensureScene = originalEnsure;
    runtimeStub.getSceneForSession = originalSessionScene;
    require.cache[runtimePath] = originalCache;
  }
});


for (const handler of [false, true]) {
  test("destroyed fighter removes EWAR before discarding slot state " + (handler ? "in handler" : "on tick"), () => {
    const { fighter } = reset(baseMeta({ effectFamily: "fighterAbilityStasisWebifier" }));
    const hostile = require(path.join(srcRoot, "space/modules/hostileModuleRuntime"));
    const originalDefinition = hostile.resolveHostileDefinition;
    const originalRemove = hostile.removeHostileModuleState;
    let removed = 0;
    hostile.resolveHostileDefinition = () => ({ family: "web" });
    hostile.removeHostileModuleState = () => { removed += 1; return { success: true, data: { removedRecord: true } }; };
    fighter.fighterAbilityStates[0] = { targetID: TARGET_ID, activeUntilMs: 10000 };
    fighter.destroyed = true;
    try {
      if (handler) fighterRuntime.handleFighterDestroyed(scene, fighter);
      else tickAt(2000);
      assert.equal(removed, 1);
      assertNoAttack(fighter);
    } finally {
      hostile.resolveHostileDefinition = originalDefinition;
      hostile.removeHostileModuleState = originalRemove;
    }
  });
}

// Port 261108.1 rows (CPL G4 review, TO gate F1-F3). Stock 261108.1 added its own fly-in path
// (pendingAbilityActivation) and a carrier control range (the fighter's targeting range). LU keeps
// its approach order; the stock pending path must stay unused. Stock 261115.2 dropped the carrier
// control range again ("Fighter commands have no carrier-distance limit"), and LU follows it (F2).
const controlRangeMeters = CONTROL_RANGE_METERS;

test("F1: beyond ability range -> LU approach order, no stock pendingAbilityActivation, fires once in the gate", () => {
  const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
  assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID).success, true);
  assert.ok(fighter.fighterApproachOrders && fighter.fighterApproachOrders[0], "LU approach order");
  assert.equal(fighter.pendingAbilityActivation, undefined, "stock pending path unused");
  tickAt(2000);
  assert.equal(calls.shots, 0);
  fighter.position.x = target.position.x - RANGE;
  tickAt(3000);
  assert.equal(calls.shots, 1, "fires once inside optimal + falloff");
  assert.equal(fighter.pendingAbilityActivation, undefined);
});

test("F2: a target beyond the old carrier control range is approached, not refused; a same-system warping target is chased",
  () => {
    const { fighter, target } = reset(baseMeta({ chargeCount: 3 }));
    target.position.x = controlRangeMeters + 10_000;
    const accepted = fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
    assert.equal(accepted.success, true, JSON.stringify(accepted.errors));
    assert.doesNotMatch(JSON.stringify(accepted.errors || []), /out of fighter control range/);
    assert.ok(fighter.fighterApproachOrders[0], "no carrier-distance limit: the squadron flies in");
    assert.equal(fighter.pendingAbilityActivation, undefined, "stock pending path unused");
    // The same distance, but the target is in warp inside the system -> still chased.
    delete fighter.fighterApproachOrders[0];
    target.mode = "WARP";
    target.effectStamp = 5;
    target.warpDestination = { targetPoint: { x: 1000000000, y: 0, z: 0 } };
    assert.equal(fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID).success, true);
    assert.ok(fighter.fighterApproachOrders[0], "warp chase keeps its approach order");
  });

test("F3: a recall mid-approach clears the approach order and leaves no pending stock slot", () => {
  const { fighter } = reset(baseMeta({ chargeCount: 3 }));
  fighterRuntime.activateAbilitySlots(owner, [FIGHTER_ID], 0, TARGET_ID);
  assert.ok(fighter.fighterApproachOrders[0]);
  assert.equal(fighterRuntime.recallFightersToTubes(owner, [FIGHTER_ID]).success, true);
  assertPendingCleared(fighter);
  assert.equal(fighter.pendingAbilityActivation, undefined);
  assert.equal(fighter.fighterCommand, "RECALL_TUBE");
});
