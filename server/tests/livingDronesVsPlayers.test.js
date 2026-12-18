"use strict";

// A Living Universe hull's drones may go at a player ship, exactly when the hull's guns may.
//
// b19 (old defect): every transient NPC drone task goes through assignDroneCombatTask and the
// drone combat tick, and both exempt only NPC-vs-NPC assignments from the player-companion
// check. A player target fell to canPlayerCompanionActOnTarget, which refuses any ship
// controller without a session -- so an LU Gila, Vexor or Warrior II escort that a player shot
// spawned its drones and lost every one of them to DRONE_INVALID_COMBAT_ASSIGNMENT.
// Spec: internal-docs/reviewers/combat-logic/SPEC-npc-drones-vs-players-20261103.md (rows U1-U4).
//
// The hull's admission (npcBehaviorLoop.admitsCombatTarget, the answer its guns get) is stubbed
// here so each row can say yes or no and count the calls; the world rows exercise the real one.
// `space/runtime` is stubbed for the same reason as managedNpcDroneRuntime.test.js: it is the one
// dependency that would drag a real scene in, and all the drones want from it is a spawner.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const HOBGOBLIN_TYPE_ID = 2454;
const VEXOR_TYPE_ID = 626;
const RIFTER_TYPE_ID = 587;
const CAPSULE_TYPE_ID = 670;
const CAPSULE_GROUP_ID = 29;
const PLAYER_CHARACTER_ID = 90_000_001;

let activeScene = null;
let nextSpawnedItemID = 900_000;
function plant(relativeId, exports) {
  const resolved = require.resolve(path.join(__dirname, relativeId));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
plant("../src/space/runtime", {
  spawnDynamicShip(systemID, descriptor) {
    nextSpawnedItemID += 1;
    const entity = {
      ...descriptor,
      itemID: nextSpawnedItemID,
      systemID,
      position: { x: 0, y: 0, z: 0 },
      ...(descriptor.spaceState || {}),
    };
    activeScene.dynamicEntities.set(entity.itemID, entity);
    return { success: true, data: { entity } };
  },
});
// The hull's own target admission. `allow` is what the guns would be told; every call is logged.
const admission = { allow: true, calls: [] };
plant("../src/space/npc/npcBehaviorLoop", {
  admitsCombatTarget(entity, target) {
    admission.calls.push({ entityID: entity && entity.itemID, targetID: target && target.itemID });
    return admission.allow;
  },
});

const droneRuntime = require(path.join(__dirname, "../src/services/drone/droneRuntime"));

function createScene() {
  const dynamicEntities = new Map();
  const scene = {
    systemID: 30002813,
    simTimeMs: 1_000_000,
    dynamicEntities,
    droneEntityIDs: new Set(),
    getEntityByID(entityID) {
      return dynamicEntities.get(Number(entityID)) || null;
    },
    removeDynamicEntity(entityID) {
      dynamicEntities.delete(Number(entityID));
      scene.droneEntityIDs.delete(Number(entityID));
      return true;
    },
    broadcastAddBalls() {},
    orbitShipEntity() { return { success: true }; },
    followShipEntity() { return { success: true }; },
    gotoDirection() { return { success: true }; },
    stopShipEntity() { return { success: true }; },
    getCurrentSimTimeMs() { return scene.simTimeMs; },
    getCurrentDestinyStamp() { return 1; },
    sendDestinyUpdates() {},
    flushDirectDestinyNotificationBatchIfIdle() {},
    broadcastSpecialFx() {},
    buildModeUpdates() { return []; },
    sendRemoveBallsToSession() {},
    getAllVisibleEntities() { return [...dynamicEntities.values()]; },
    clearOutgoingTargetLocksExcept() {},
    resolveDungeonInstanceVisibilityForSession() { return true; },
    // Every real scene has this gate, and with it canPlayerCompanionActOnTarget refuses a ship
    // controller without a session -- the defect. Without it the companion check passes.
    canSessionSeeDungeonScopedEntity() { return true; },
  };
  return scene;
}

const health = () => ({
  shieldCapacity: 400,
  armorHP: 400,
  structureHP: 400,
  conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
});

// A materialized LU hull: native NPC, flown by a flight. Non-LU native NPCs lack the flight ID.
function createLivingHull(overrides = {}) {
  return {
    itemID: 71_001,
    typeID: VEXOR_TYPE_ID,
    kind: "ship",
    nativeNpc: true,
    nativeNpcOccupied: true,
    livingUniverseFlightID: "lu-flight:test:1",
    ownerID: 1_000_127,
    npcPilotCharacterID: 2_120_000_001,
    radius: 150,
    position: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    ...health(),
    ...overrides,
  };
}

function createPlayerShip(overrides = {}) {
  return {
    itemID: 99_001,
    typeID: RIFTER_TYPE_ID,
    groupID: 25,
    kind: "ship",
    characterID: PLAYER_CHARACTER_ID,
    pilotCharacterID: PLAYER_CHARACTER_ID,
    ownerID: PLAYER_CHARACTER_ID,
    session: { characterID: PLAYER_CHARACTER_ID },
    mode: "STOP",
    radius: 40,
    position: { x: 3_000, y: 0, z: 0 },
    ...health(),
    ...overrides,
  };
}

function setUp({ hull = {}, player = {} } = {}) {
  activeScene = createScene();
  admission.allow = true;
  admission.calls.length = 0;
  const controller = createLivingHull(hull);
  const target = createPlayerShip(player);
  activeScene.dynamicEntities.set(controller.itemID, controller);
  activeScene.dynamicEntities.set(target.itemID, target);
  return { scene: activeScene, controller, target };
}

function launch(scene, controller, target, quantity = 5) {
  return droneRuntime.spawnTransientNpcDroneWing(
    scene, controller, target, [{ typeID: HOBGOBLIN_TYPE_ID, quantity }], { nowMs: scene.simTimeMs },
  );
}

function engagedOn(scene, droneIDs, targetID) {
  return droneIDs
    .map((id) => scene.getEntityByID(id))
    .filter((drone) => drone &&
      drone.droneCommand === droneRuntime.DRONE_COMMAND_ENGAGE &&
      Number(drone.droneCombat && drone.droneCombat.targetID) === targetID);
}

function tickFor(scene, ms, stepMs = 250) {
  for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
    scene.simTimeMs += stepMs;
    droneRuntime.tickScene(scene, scene.simTimeMs);
  }
}

test("U1: an LU hull's drones go at a player its guns may shoot, and the tick keeps them on him", { skip }, () => {
  const { scene, controller, target } = setUp();
  const launched = launch(scene, controller, target);
  assert.equal(launched.success, true, JSON.stringify(launched));
  assert.equal(launched.droneEntityIDs.length, 5, JSON.stringify(launched));
  assert.equal(engagedOn(scene, launched.droneEntityIDs, target.itemID).length, 5);
  tickFor(scene, 500);
  assert.equal(engagedOn(scene, launched.droneEntityIDs, target.itemID).length, 5,
    "the combat tick keeps the task while the admission says yes");
});

test("U2: no drone goes at a player the hull may not shoot, out of scope, in a capsule, or for a non-LU hull", { skip }, () => {
  {
    const { scene, controller, target } = setUp();
    admission.allow = false;
    const launched = launch(scene, controller, target);
    assert.equal(launched.droneEntityIDs.length, 0, "admission no: no hostility / friendly standing");
    assert.match(String(launched.errorMsg), /DRONE_INVALID_COMBAT_ASSIGNMENT/);
  }
  {
    const { scene, controller, target } = setUp({ player: { abyssalRunID: 777 } });
    const launched = launch(scene, controller, target);
    assert.equal(launched.droneEntityIDs.length, 0, "a target in another instance scope");
    assert.equal(admission.calls.length, 0, "scope is refused before the admission is asked");
  }
  {
    const { scene, controller, target } = setUp({
      player: { typeID: CAPSULE_TYPE_ID, groupID: CAPSULE_GROUP_ID },
    });
    const launched = launch(scene, controller, target);
    assert.equal(launched.droneEntityIDs.length, 0, "a capsule is never a drone target");
  }
  {
    const { scene, controller, target } = setUp({ hull: { livingUniverseFlightID: undefined } });
    const launched = launch(scene, controller, target);
    assert.equal(launched.droneEntityIDs.length, 0, "a non-LU native NPC hull is refused as before");
    assert.equal(admission.calls.length, 0);
  }
  {
    // NPC-vs-NPC governed assignments are untouched and never ask the player admission.
    const { scene, controller } = setUp();
    const rat = createLivingHull({ itemID: 71_500, livingUniverseFlightID: "lu-flight:test:rat" });
    scene.dynamicEntities.set(rat.itemID, rat);
    const launched = launch(scene, controller, rat);
    assert.equal(launched.droneEntityIDs.length, 5, JSON.stringify(launched));
    assert.equal(admission.calls.length, 0);
  }
});

test("U3: a running task drops back to idle once the admission says no", { skip }, () => {
  const { scene, controller, target } = setUp();
  const launched = launch(scene, controller, target);
  assert.equal(engagedOn(scene, launched.droneEntityIDs, target.itemID).length, 5);
  admission.allow = false; // hostility ends, or he warps / cloaks
  tickFor(scene, 1_250);
  assert.equal(engagedOn(scene, launched.droneEntityIDs, target.itemID).length, 0,
    "within the 1 s admission cache every drone has let go");
  for (const id of launched.droneEntityIDs) {
    const drone = scene.getEntityByID(id);
    assert.ok(drone, "the drone stays in space for the sweep to recall");
    assert.notEqual(drone.droneCommand, droneRuntime.DRONE_COMMAND_ENGAGE);
  }
});

test("U4: five drones on one player for 3 s ask the hull's admission at most 4 times", { skip }, () => {
  const { scene, controller, target } = setUp();
  const launched = launch(scene, controller, target);
  assert.equal(launched.droneEntityIDs.length, 5);
  tickFor(scene, 3_000);
  assert.equal(engagedOn(scene, launched.droneEntityIDs, target.itemID).length, 5);
  assert.ok(admission.calls.length >= 1 && admission.calls.length <= 4,
    `admission calls ${admission.calls.length}`);
  assert.ok(admission.calls.every((call) => call.entityID === controller.itemID &&
    call.targetID === target.itemID));
});
