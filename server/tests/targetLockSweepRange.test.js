"use strict";

// Characterisation tests for the per-tick target-lock sweep.
//
// `validateAllTargetLocks` walks every entity holding a lock and re-runs the
// full lock gate against it, tearing down anything the ship is no longer
// allowed to hold. In a fleet fight that sweep is the single most expensive
// row in the tick profile, and 96 of its 130 seconds are one line: the range
// gate re-simulates the whole scene's movement, once per lock, as lag
// compensation for a command that -- in the sweep's case -- is not arriving.
//
// These tests pin the *reasons* a held lock drops, so the range gate can be
// made cheap without changing anything else about when ships lose their locks.
// Every case here passes both before and after that change; only the range
// gate's cost moves.

// Must precede every product import: runtime.js transitively reaches
// gameStore, which refuses to load in a node:test process that has not
// attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const OTOSELA = 30000196;

let bootedScene = null;
function runtimeScene() {
  if (!bootedScene) {
    bootedScene = require(path.join(repoRoot, "server/src/space/runtime")).ensureScene(OTOSELA);
  }
  return bootedScene;
}

// Entity IDs well outside anything the world hydrates into the scene, so a
// test never collides with a station, a belt or a gate.
let nextEntityID = 990_100_000_000;
function allocateEntityID() {
  nextEntityID += 1;
  return nextEntityID;
}

const LOCK_RANGE_METERS = 30_000;

function makeShip(scene, overrides = {}) {
  const itemID = allocateEntityID();
  const entity = {
    itemID,
    typeID: 24688,
    groupID: 27,
    categoryID: 6,
    kind: "ship",
    nativeNpc: true,
    npcEntityType: "npc",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 },
    targetEntityID: null,
    radius: 100,
    mass: 100_000_000,
    inertia: 1,
    maxVelocity: 120,
    speedFraction: 1,
    maxTargetRange: LOCK_RANGE_METERS,
    maxLockedTargets: 7,
    scanResolution: 100,
    shieldHP: 5000,
    armorHP: 5000,
    structureHP: 5000,
    lockedTargets: new Map(),
    pendingTargetLocks: new Map(),
    targetedBy: new Set(),
    activeModuleEffects: new Map(),
    moduleReactivationLocks: new Map(),
    ...overrides,
  };
  scene.dynamicEntities.set(String(itemID), entity);
  // getEntityByID normalizes through the canonical key; register under both the
  // string and numeric forms rather than guessing which one the scene uses.
  scene.dynamicEntities.set(itemID, entity);
  return entity;
}

function placeAt(entity, meters) {
  entity.position = { x: meters, y: 0, z: 0 };
}

// Install a held lock the way finalizeTargetLock does, without going through
// the acquisition gate -- these tests are about the sweep, not about locking.
function installLock(scene, sourceEntity, targetEntity) {
  sourceEntity.lockedTargets.set(Number(targetEntity.itemID), {
    targetID: Number(targetEntity.itemID),
    sequence: 1,
    acquiredAtMs: 0,
  });
  targetEntity.targetedBy.add(Number(sourceEntity.itemID));
}

function holdsLock(sourceEntity, targetEntity) {
  return sourceEntity.lockedTargets.has(Number(targetEntity.itemID));
}

// A source and a target, in range and locked, on a scene that has been told
// what time it is. Returns both plus the scene.
function makeLockedPair(overrides = {}) {
  const scene = runtimeScene();
  const source = makeShip(scene, overrides.source);
  const target = makeShip(scene, overrides.target);
  placeAt(target, overrides.rangeMeters === undefined ? 10_000 : overrides.rangeMeters);
  installLock(scene, source, target);
  return { scene, source, target };
}

function sweep(scene, source) {
  scene.validateEntityTargetLocks(source, scene.getCurrentSimTimeMs());
}

// ---------------------------------------------------------------------------
// The reasons a held lock survives or drops
// ---------------------------------------------------------------------------

test("a lock held inside range survives the sweep", { skip }, () => {
  const { scene, source, target } = makeLockedPair({ rangeMeters: 10_000 });
  sweep(scene, source);
  assert.equal(holdsLock(source, target), true);
});

test("a lock held beyond max target range is dropped", { skip }, () => {
  const { scene, source, target } = makeLockedPair({ rangeMeters: 50_000 });
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

test("a lock survives right up to the range boundary and drops past it", { skip }, () => {
  const inside = makeLockedPair({ rangeMeters: LOCK_RANGE_METERS - 5_000 });
  sweep(inside.scene, inside.source);
  assert.equal(holdsLock(inside.source, inside.target), true);

  const outside = makeLockedPair({ rangeMeters: LOCK_RANGE_METERS + 5_000 });
  sweep(outside.scene, outside.source);
  assert.equal(holdsLock(outside.source, outside.target), false);
});

test("a lock on a target that leaves the scene is dropped", { skip }, () => {
  const { scene, source, target } = makeLockedPair();
  scene.dynamicEntities.delete(String(target.itemID));
  scene.dynamicEntities.delete(target.itemID);
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

test("a lock on a cloaked target is dropped", { skip }, () => {
  const { scene, source, target } = makeLockedPair();
  target.cloaked = true;
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

test("a source that enters warp drops every lock it holds", { skip }, () => {
  const { scene, source, target } = makeLockedPair();
  // 261028: in warp is mode WARP past its align (effectStamp >= 0); there is
  // no warpState.
  source.mode = "WARP";
  source.effectStamp = 10;
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

test("a lock on a target in warp is dropped", { skip }, () => {
  const { scene, source, target } = makeLockedPair();
  target.mode = "WARP";
  target.effectStamp = 10;
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

test("a source with no lock range holds nothing", { skip }, () => {
  const { scene, source, target } = makeLockedPair();
  source.maxTargetRange = 0;
  scene._tickTargetingStatsCache = null;
  sweep(scene, source);
  assert.equal(holdsLock(source, target), false);
});

// ---------------------------------------------------------------------------
// The change itself
// ---------------------------------------------------------------------------

// 261028: the retail Destiny tick has no command-time projection (nothing
// re-simulates the scene to answer a range); every range is the live surface
// distance, the Balls as the last Evolve left them.
test("the sweep answers range from live geometry, with no command-time projection", { skip }, () => {
  const { scene, source, target } = makeLockedPair({ rangeMeters: 10_000 });

  assert.equal(
    scene.getCommandTimeEntitySurfaceDistance,
    undefined,
    "the projection API is gone",
  );
  const original = scene.getEntitySurfaceDistance;
  let liveCalls = 0;
  scene.getEntitySurfaceDistance = function countedCall(...args) {
    liveCalls += 1;
    return original.apply(this, args);
  };
  try {
    sweep(scene, source);
  } finally {
    delete scene.getEntitySurfaceDistance;
  }

  assert.equal(holdsLock(source, target), true);
  assert.ok(liveCalls > 0, "the sweep reads the live surface distance");
});

// 261028: skipped. Upstream's retail Destiny tick removed
// getCommandTimeEntitySurfaceDistance and lag compensation with it; acquisition
// reads the same live surface distance as the sweep (scene/targeting.js
// getTargetLockRangeDecision).
test.skip("acquiring a lock still runs the command-time projection", { skip }, () => {
  const scene = runtimeScene();
  const source = makeShip(scene);
  const target = makeShip(scene);
  placeAt(target, 10_000);

  const original = scene.getCommandTimeEntitySurfaceDistance;
  let projectionCalls = 0;
  scene.getCommandTimeEntitySurfaceDistance = function countedCall(...args) {
    projectionCalls += 1;
    return original.apply(this, args);
  };
  let result = null;
  try {
    result = scene.validateTargetLockRequest(null, source, target, {});
  } finally {
    scene.getCommandTimeEntitySurfaceDistance = original;
  }

  assert.equal(result.success, true);
  assert.ok(
    projectionCalls > 0,
    "lag compensation must stay on the acquisition path, where the command " +
    "genuinely lands later than it was issued",
  );
});
