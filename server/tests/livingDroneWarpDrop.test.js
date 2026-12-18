"use strict";

// A drone lets go of a target that warps away, then comes back and orbits its owner (b20).
// Spec: internal-docs/reviewers/fights/SPEC-drone-drop-warping-target-20261104.md (FROZEN 04 Nov 2026).
//
// Owner, b19 played world: his drones kept chasing targets that had left the grid, a recall did
// not seem to reach the bay, and idle drones did not come back to orbit him. Stock tickDroneCombat
// drops a target only when it is gone; a hull that WARPS stays in the scene, so the drones pursue
// it far off grid, and LU hulls warp off inside the system all the time.
//
// Everything here runs on the real native scene (space/runtime ensureScene + scene.tick, as
// fighterApproachOrder.test.js does for the fighter warp chase): real warp requests, real align,
// real warp start, real drone movement and the real drone tick. Only the player's item records,
// the crimewatch verdict and the bay custody write are stood in for at their seams, because the
// throwaway store holds no character.
//
// The first two rows answer the spec's red-phase question (which field marks "in warp"). 261028: a
// warp REQUEST only waits in the movement queue (scene.hasQueuedWarpOrder) until the next Destiny
// tick; that tick sets mode WARP with a negative effectStamp while the ship aligns; only the warp
// START makes effectStamp >= 0. That is the stock predicate warpPhase.isEntityInActiveWarp.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const srcRoot = path.join(__dirname, "..", "src");
const SYSTEM_ID = 30000142;
const PLAYER_CHARACTER_ID = 90_000_101;
const HOBGOBLIN_TYPE_ID = 2454;
const VEXOR_TYPE_ID = 626;
const DRONE_BAY_FLAG = 87;
const DESTINY_TICK_MS = 1000;
const FAR_POINT = { x: 10_000_000_000, y: 0, z: 0 };

// The player's ship and drones are item records the drone runtime reads (dogma, recall). The
// throwaway store has no character to own them, so they answer from here. Installed before any
// module that destructures the projection is loaded.
const projection = require(path.join(srcRoot, "services/inventory/simulationInventoryProjection"));
const fakeItems = new Map();
{
  const findItemById = projection.findItemById;
  const findShipItemById = projection.findShipItemById;
  projection.findItemById = (itemID, ...rest) =>
    fakeItems.get(Number(itemID)) || findItemById(itemID, ...rest);
  projection.findShipItemById = (itemID, ...rest) => {
    const record = fakeItems.get(Number(itemID));
    return record && record.categoryID === 6 ? record : findShipItemById(itemID, ...rest);
  };
}

const runtime = require(path.join(srcRoot, "space/runtime"));
const { isEntityInActiveWarp } = require(path.join(srcRoot, "space/destiny/simulation/warpPhase"));
const droneRuntime = require(path.join(srcRoot, "services/drone/droneRuntime"));
const npcBehaviorLoop = require(path.join(srcRoot, "space/npc/npcBehaviorLoop"));
const characterState = require(path.join(srcRoot, "services/character/characterState"));
const crimewatchState = require(path.join(srcRoot, "services/security/crimewatchState"));
const itemCustody = require(path.join(srcRoot, "services/inventory/itemCustody"));
const logger = require(path.join(srcRoot, "utils/logger"));

function body(itemID, overrides = {}) {
  return {
    itemID,
    kind: "ship",
    typeID: 587,
    groupID: 25,
    categoryID: 6,
    radius: 40,
    systemID: SYSTEM_ID,
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    mode: "STOP",
    targetEntityID: 0,
    speedFraction: 0,
    maxVelocity: 300,
    mass: 1_000_000,
    inertia: 3,
    agility: 3,
    alignTime: 4,
    warpSpeedAU: 3,
    movementSerial: 1,
    movementEpoch: 1,
    // 261115.2: a pilot's warp spends capacitor (retail rule, driveCapacitor); a ship with no
    // capacitor cannot reach the minimum warp distance and the warp is refused when applied.
    capacitorCapacity: 250,
    capacitorChargeRatio: 1,
    shieldCapacity: 4000,
    armorHP: 4000,
    structureHP: 4000,
    conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
    lockedTargets: new Map(),
    pendingTargetLocks: new Map(),
    targetedBy: new Set(),
    activeModuleEffects: new Map(),
    moduleReactivationLocks: new Map(),
    ...overrides,
  };
}

function warpFields(scene, entity) {
  return {
    mode: entity.mode,
    queued: scene.hasQueuedWarpOrder(entity),
    effectStampSet: Number(entity.effectStamp) >= 0,
    inWarp: isEntityInActiveWarp(entity),
  };
}

// Request a warp, step to the Destiny tick that applies it, then to the warp start.
function observeWarp(stage, entity) {
  const atRequest = warpFields(stage.scene, entity);
  let aligning = null;
  let atStart = null;
  for (let elapsed = 100; elapsed <= 60_000 && !atStart; elapsed += 100) {
    stage.step();
    const fields = warpFields(stage.scene, entity);
    if (!aligning && !fields.queued) aligning = { ...fields, afterMs: elapsed, effectStamp: entity.effectStamp };
    if (fields.effectStampSet) atStart = { ...fields, afterMs: elapsed };
  }
  return { atRequest, aligning, atStart };
}

function surfaceDistance(a, b) {
  const dx = a.position.x - b.position.x;
  const dy = a.position.y - b.position.y;
  const dz = a.position.z - b.position.z;
  return Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - (a.radius || 0) - (b.radius || 0));
}

// One real scene, its clock under test control, every body this test added removed afterwards.
//
// 261028: a movement order (engage, orbit, warp) waits in the movement queue and a Ball moves only
// on a Destiny tick, one per 1000 ms of sim time, while gameplay (the drone tick) runs every 100 ms
// step. The scene is shared by every row and its tick driver never runs backwards, so the clock
// starts on the driver's whole-second phase (a Destiny tick falls on every tenth step, the same in
// every row) and is left where it ended instead of being put back.
function stageScene(t) {
  const scene = runtime.ensureScene(SYSTEM_ID, { reconcileUniverseSites: false, refreshStargates: false });
  let start = Math.max(1_000_000, Number(scene.simTimeMs) || 0);
  const lastDestinyTickAt = scene.destinyTickDriver.lastTickSimTimeMs;
  if (lastDestinyTickAt !== null) {
    start = lastDestinyTickAt + Math.ceil((start - lastDestinyTickAt) / DESTINY_TICK_MS) * DESTINY_TICK_MS;
  }
  const clock = { now: start };
  const originalClock = scene.getCurrentSimTimeMs;
  scene.simTimeMs = scene.lastWallclockTickAt = clock.now;
  scene.getCurrentSimTimeMs = () => clock.now;
  const added = new Set();
  const add = (entity) => {
    scene.dynamicEntities.set(entity.itemID, entity);
    if (entity.kind === "drone" && scene.droneEntityIDs instanceof Set) scene.droneEntityIDs.add(entity.itemID);
    added.add(entity.itemID);
    return entity;
  };
  const originalShipForSession = scene.getShipEntityForSession;
  const shipsBySession = new Map();
  scene.getShipEntityForSession = (session) =>
    shipsBySession.get(session) || originalShipForSession.call(scene, session);
  t.after(() => {
    for (const entity of [...scene.dynamicEntities.values()]) {
      if (added.has(entity.itemID) || added.has(Number(entity.controllerID))) {
        scene.dynamicEntities.delete(entity.itemID);
        if (scene.droneEntityIDs instanceof Set) scene.droneEntityIDs.delete(entity.itemID);
      }
    }
    if (typeof scene.markDroneControlledCombatIndexDirty === "function") scene.markDroneControlledCombatIndexDirty();
    scene.droneControlledCombatIndexDirty = true;
    scene.getShipEntityForSession = originalShipForSession;
    scene.getCurrentSimTimeMs = originalClock;
    scene.simTimeMs = scene.lastWallclockTickAt = clock.now;
    fakeItems.clear();
  });
  const tickTo = (ms) => {
    clock.now = ms;
    scene.tick(ms);
  };
  const step = (ms = 100) => tickTo(clock.now + ms);
  return { scene, clock, add, tickTo, step, shipsBySession };
}

function sessionFor(characterID, shipID) {
  return {
    characterID,
    charid: characterID,
    _space: { systemID: SYSTEM_ID, shipID },
    sendNotification() {},
  };
}

// A player Vexor with `count` Hobgoblins out next to it, and the seams the drone runtime reads.
function stagePlayer(t, stage, { shipID = 99_301, count = 3 } = {}) {
  const { scene, add, shipsBySession } = stage;
  const session = sessionFor(PLAYER_CHARACTER_ID, shipID);
  const ship = add(body(shipID, {
    typeID: VEXOR_TYPE_ID, groupID: 26, radius: 150,
    characterID: PLAYER_CHARACTER_ID, pilotCharacterID: PLAYER_CHARACTER_ID, ownerID: PLAYER_CHARACTER_ID, session,
  }));
  shipsBySession.set(session, ship);
  const shipRecord = {
    itemID: shipID, typeID: VEXOR_TYPE_ID, groupID: 26, categoryID: 6, ownerID: PLAYER_CHARACTER_ID,
    locationID: SYSTEM_ID, flagID: 0, singleton: 1, quantity: 1, itemName: "Vexor",
  };
  fakeItems.set(shipID, shipRecord);
  t.mock.method(characterState, "getActiveShipRecord",
    (characterID) => (Number(characterID) === PLAYER_CHARACTER_ID ? shipRecord : null));
  t.mock.method(runtime, "getSceneForSession", (s) => (s === session ? scene : null));
  t.mock.method(crimewatchState, "evaluateOffensiveAggression", () => ({ success: true, data: {} }));
  const crimewatchCommits = [];
  t.mock.method(crimewatchState, "recordHighSecCriminalAggression", (...args) => {
    crimewatchCommits.push(args);
    return { success: true, data: {} };
  });
  const bayTransfers = [];
  t.mock.method(itemCustody, "transfer", (command) => {
    const itemID = Number(command && command.items && command.items.itemID);
    bayTransfers.push({ itemID, to: command.to });
    const record = fakeItems.get(itemID);
    if (record) Object.assign(record, { locationID: command.to.locationID, flagID: command.to.flagID });
    return { success: true, data: { changes: [] } };
  });
  const drones = [];
  for (let index = 0; index < count; index += 1) {
    const droneID = shipID * 10 + index + 1;
    fakeItems.set(droneID, {
      itemID: droneID, typeID: HOBGOBLIN_TYPE_ID, groupID: 100, categoryID: 18, ownerID: PLAYER_CHARACTER_ID,
      locationID: SYSTEM_ID, flagID: 0, singleton: 1, quantity: 1,
    });
    const drone = add(body(droneID, {
      kind: "drone", typeID: HOBGOBLIN_TYPE_ID, groupID: 100, categoryID: 18, radius: 15,
      position: { x: 0, y: 600 + index * 50, z: 0 },
      maxVelocity: 3000, mass: 3000, inertia: 0.1, agility: 0.1, alignTime: 0.2,
      ownerID: PLAYER_CHARACTER_ID, characterID: PLAYER_CHARACTER_ID, controllerOwnerID: PLAYER_CHARACTER_ID,
      controllerID: shipID, launcherID: shipID, droneCommand: null, activityState: 0,
    }));
    droneRuntime.applyDroneOperationalEntityAttributes(drone, ship);
    drones.push(drone);
  }
  scene.droneControlledCombatIndexDirty = true;
  return { session, ship, shipRecord, drones, crimewatchCommits, bayTransfers };
}

function stageHull(stage, { itemID = 71_301, x = 8_000, y = 0, ...overrides } = {}) {
  return stage.add(body(itemID, {
    typeID: VEXOR_TYPE_ID, groupID: 26, radius: 150, nativeNpc: true, ownerID: 1_000_127,
    position: { x, y, z: 0 }, ...overrides,
  }));
}

// Every drone turret cycle, by target, with the scene time it fired at.
function countShots(t, clock) {
  const shots = [];
  const interop = runtime.droneInterop;
  const resolve = interop.resolveTurretShot;
  t.mock.method(interop, "resolveTurretShot", function (options = {}) {
    shots.push({
      droneID: options.attackerEntity && options.attackerEntity.itemID,
      targetID: options.targetEntity && options.targetEntity.itemID,
      atMs: clock.now,
    });
    return resolve.apply(this, arguments);
  });
  return shots;
}

// 261028: the drone tick drops a target at once, but its go-home order (orbit its controller) waits
// in the movement queue for the next Destiny tick, so the mode is read once that tick has run.
function stepUntil(stage, done, maxMs = 2 * DESTINY_TICK_MS) {
  for (let elapsed = 0; elapsed < maxMs && !done(); elapsed += 100) stage.step();
  return done();
}

const targetOf = (drone) => Number(drone && drone.droneCombat && drone.droneCombat.targetID) || 0;

// The player's drones are on the hull and shooting; the hull then asks for a warp.
function engageThenWarp(t, stage, { hullOverrides = {} } = {}) {
  const shots = countShots(t, stage.clock);
  const player = stagePlayer(t, stage);
  const hull = stageHull(stage, hullOverrides);
  droneRuntime.commandEngage(player.session, player.drones.map((d) => d.itemID), hull.itemID);
  assert.deepEqual(player.drones.map(targetOf), player.drones.map(() => hull.itemID),
    "the engage order puts every drone on the hull");
  // 261028: the drones fly to the hull on Destiny ticks (their order waits in the queue for the
  // first), so they are given time to arrive and fire rather than a fixed 4 s.
  for (let i = 0; i < 300 && !shots.some((s) => s.targetID === hull.itemID); i += 1) stage.step();
  for (let i = 0; i < 40; i += 1) stage.step();
  assert.ok(shots.some((s) => s.targetID === hull.itemID), "the drones are shooting the hull before it warps");
  const warp = stage.scene.warpDynamicEntityToPoint(hull, { ...FAR_POINT }, { warpSpeedAU: 3 });
  assert.equal(warp.success, true, warp.errorMsg);
  const requestedAt = stage.clock.now;
  // Align: from the request (queued, then mode WARP with effectStamp < 0) until the warp start
  // (effectStamp >= 0), the drones are still on it and still shoot.
  assert.ok(stage.scene.hasQueuedWarpOrder(hull), "the warp order waits in the movement queue");
  let alignTicks = 0;
  let alignTicksEngaged = 0;
  let targetsBeforeStart = player.drones.map(targetOf);
  while (!isEntityInActiveWarp(hull) && stage.clock.now - requestedAt < 60_000) {
    targetsBeforeStart = player.drones.map(targetOf);
    stage.step();
    if (isEntityInActiveWarp(hull)) break;
    alignTicks += 1;
    if (player.drones.every((d) => targetOf(d) === hull.itemID)) alignTicksEngaged += 1;
  }
  const startedAt = stage.clock.now;
  assert.ok(isEntityInActiveWarp(hull) && hull.mode === "WARP", "the hull left on its warp");
  const alignShots = shots.filter((s) => s.targetID === hull.itemID && s.atMs > requestedAt && s.atMs < startedAt);
  // The Destiny tick that starts the warp runs first in a scene tick, so the drone tick of that same
  // step may already have let go: targetsBeforeStart is what they held going into it.
  return { shots, player, hull, requestedAt, startedAt, alignTicks, alignTicksEngaged, alignShots, targetsBeforeStart };
}

test("warp fields: an NPC hull's warp order is queued, the next Destiny tick aligns it (mode WARP, effectStamp < 0), only the warp start sets effectStamp >= 0", { skip }, (t) => {
  const stage = stageScene(t);
  const hull = stageHull(stage, { itemID: 71_201, x: 0 });
  const result = stage.scene.warpDynamicEntityToPoint(hull, { ...FAR_POINT }, { warpSpeedAU: 3 });
  assert.equal(result.success, true, result.errorMsg);
  const { atRequest, aligning, atStart } = observeWarp(stage, hull);
  t.diagnostic(`NPC hull at request ${JSON.stringify(atRequest)}; aligning ${JSON.stringify(aligning)}; at warp start ${JSON.stringify(atStart)}`);
  assert.deepEqual(atRequest, { mode: "STOP", queued: true, effectStampSet: false, inWarp: false },
    "requested: the order waits in the movement queue and the ball has not moved on");
  assert.ok(aligning, "the next Destiny tick applies the order");
  assert.ok(aligning.afterMs <= 2 * DESTINY_TICK_MS, `applied within a Destiny tick or two (${aligning.afterMs} ms)`);
  assert.deepEqual({ mode: aligning.mode, queued: aligning.queued, effectStampSet: aligning.effectStampSet, inWarp: aligning.inWarp },
    { mode: "WARP", queued: false, effectStampSet: false, inWarp: false }, "aligning: mode WARP, effectStamp < 0, not in warp");
  assert.ok(aligning.effectStamp < 0, `the align counts effectStamp down from below zero (${aligning.effectStamp})`);
  assert.ok(atStart, "the hull leaves on its warp");
  assert.deepEqual({ mode: atStart.mode, queued: atStart.queued, effectStampSet: atStart.effectStampSet, inWarp: atStart.inWarp },
    { mode: "WARP", queued: false, effectStampSet: true, inWarp: true }, "in warp: effectStamp >= 0");
});

test("warp fields: a player ship's warp order goes through the same queued, aligning and in-warp phases", { skip }, (t) => {
  const stage = stageScene(t);
  const session = sessionFor(PLAYER_CHARACTER_ID, 99_201);
  const ship = stage.add(body(99_201, {
    characterID: PLAYER_CHARACTER_ID, pilotCharacterID: PLAYER_CHARACTER_ID, ownerID: PLAYER_CHARACTER_ID, session,
  }));
  stage.shipsBySession.set(session, ship);
  const result = stage.scene.warpToPoint(session, { ...FAR_POINT }, { warpSpeedAU: 3 });
  assert.equal(result.success, true, result.errorMsg);
  const { atRequest, aligning, atStart } = observeWarp(stage, ship);
  t.diagnostic(`player ship at request ${JSON.stringify(atRequest)}; aligning ${JSON.stringify(aligning)}; at warp start ${JSON.stringify(atStart)}`);
  assert.deepEqual(atRequest, { mode: "STOP", queued: true, effectStampSet: false, inWarp: false });
  assert.ok(aligning, "the next Destiny tick applies the order");
  assert.deepEqual({ mode: aligning.mode, queued: aligning.queued, effectStampSet: aligning.effectStampSet, inWarp: aligning.inWarp },
    { mode: "WARP", queued: false, effectStampSet: false, inWarp: false });
  assert.ok(atStart, "the ship leaves on its warp");
  assert.deepEqual({ mode: atStart.mode, queued: atStart.queued, effectStampSet: atStart.effectStampSet, inWarp: atStart.inWarp },
    { mode: "WARP", queued: false, effectStampSet: true, inWarp: true });
});

test("W1 + W3: player drones keep shooting an aligning hull, drop it within one tick of its warp start and orbit him", { skip }, (t) => {
  const stage = stageScene(t);
  const run = engageThenWarp(t, stage);
  // W3: aligning is not warping.
  assert.ok(run.alignTicks > 0 && run.alignTicksEngaged === run.alignTicks,
    `every drone stays on the hull through its align (${run.alignTicksEngaged}/${run.alignTicks} ticks)`);
  assert.ok(run.alignShots.length > 0, `the drones keep shooting while it aligns (${run.alignShots.length} cycles)`);
  // W1: one drone combat tick after the warp start.
  stage.step();
  const after = run.player.drones.map((d) => ({
    target: targetOf(d), targetID: d.targetID || null, state: d.activityState, command: d.droneCommand || null,
    mode: d.mode, around: Number(d.targetEntityID) || 0,
  }));
  t.diagnostic(`W1 align ${run.alignTicks} ticks, ${run.alignShots.length} align cycles; one tick after the warp start ${JSON.stringify(after)}`);
  for (const drone of after) {
    assert.equal(drone.target, 0, "no combat task on the warping hull");
    assert.equal(drone.targetID, null, "targetID null");
    assert.equal(drone.state, 0, "activityState idle");
  }
  assert.ok(stepUntil(stage, () => run.player.drones.every((d) =>
    d.mode === "ORBIT" && Number(d.targetEntityID) === run.player.ship.itemID)),
    "the go-home order is applied by the next Destiny tick");
  for (const drone of run.player.drones) {
    assert.equal(drone.mode, "ORBIT", "the drone orbits");
    assert.equal(Number(drone.targetEntityID), run.player.ship.itemID, "around its controller");
  }
  for (let i = 0; i < 100; i += 1) stage.step();
  const lateShots = run.shots.filter((s) => s.targetID === run.hull.itemID && s.atMs > run.startedAt);
  assert.equal(lateShots.length, 0, `damage cycles on the hull after its warp start: ${JSON.stringify(lateShots)}`);
});

test("W4: a target past control range that is not warping is still chased, as in stock", { skip }, (t) => {
  const stage = stageScene(t);
  const player = stagePlayer(t, stage);
  const hull = stageHull(stage, { x: 12_000 });
  droneRuntime.commandEngage(player.session, player.drones.map((d) => d.itemID), hull.itemID);
  for (let i = 0; i < 10; i += 1) stage.step();
  // It is now 45 km from him, past the 20 km control range, and not warping.
  Object.assign(hull, { position: { x: 45_000, y: 0, z: 0 }, mode: "STOP", speedFraction: 0 });
  stage.step();
  assert.ok(surfaceDistance(hull, player.ship) >= 30_000, `the hull is past control range (${Math.round(surfaceDistance(hull, player.ship))} m)`);
  assert.equal(isEntityInActiveWarp(hull) || stage.scene.hasQueuedWarpOrder(hull), false, "the hull is not warping");
  for (let i = 0; i < 20; i += 1) stage.step();
  for (const drone of player.drones) {
    assert.equal(targetOf(drone), hull.itemID, "the drone keeps its task past control range");
    assert.equal(Number(drone.targetEntityID), hull.itemID, "it pursues the hull rather than going home");
  }
});

test("W5: after a warp drop, a recall to the drone bay brings every drone into the bay in time", { skip }, (t) => {
  const stage = stageScene(t);
  const run = engageThenWarp(t, stage);
  stage.step();
  const farthest = Math.max(...run.player.drones.map((d) => surfaceDistance(d, run.player.ship)));
  const maxSpeed = Math.min(...run.player.drones.map((d) => Number(d.maxVelocity) || 0));
  const boundMs = (farthest / maxSpeed + 10) * 1000;
  const recalledAt = stage.clock.now;
  droneRuntime.commandReturnBay(run.player.session, run.player.drones.map((d) => d.itemID));
  while (run.player.drones.some((d) => stage.scene.getEntityByID(d.itemID)) && stage.clock.now - recalledAt < boundMs + 5_000) {
    stage.step();
  }
  const tookMs = stage.clock.now - recalledAt;
  t.diagnostic(`W5 farthest ${Math.round(farthest)} m at ${maxSpeed} m/s: bound ${Math.round(boundMs)} ms, took ${tookMs} ms`);
  assert.equal(run.player.drones.filter((d) => stage.scene.getEntityByID(d.itemID)).length, 0, "every drone left space");
  assert.ok(tookMs <= boundMs, `in the bay within distance/speed + 10 s (${tookMs} <= ${Math.round(boundMs)})`);
  for (const drone of run.player.drones) {
    const transfer = run.player.bayTransfers.find((x) => x.itemID === drone.itemID);
    assert.ok(transfer, `drone ${drone.itemID} went through the bay custody write`);
    assert.equal(transfer.to.locationID, run.player.ship.itemID);
    assert.equal(transfer.to.flagID, DRONE_BAY_FLAG, "inventory flag DRONE_BAY");
  }
});

test("W6: after a warp drop with nothing else to shoot, the drones orbit him within orbit distance + 500 m in 30 s", { skip }, (t) => {
  const stage = stageScene(t);
  const run = engageThenWarp(t, stage);
  const flyBackAt = stage.clock.now;
  const orbitDistance = Math.max(...run.player.drones.map((d) => droneRuntime.resolveDroneOrbitDistance(d)));
  let settledAt = null;
  while (stage.clock.now - flyBackAt <= 30_000) {
    stage.step();
    if (run.player.drones.every((d) => surfaceDistance(d, run.player.ship) <= orbitDistance + 500 &&
        d.mode === "ORBIT" && Number(d.targetEntityID) === run.player.ship.itemID)) {
      settledAt = stage.clock.now;
      break;
    }
  }
  t.diagnostic(`W6 orbit distance ${orbitDistance} m; settled ${settledAt === null ? "never" : `${settledAt - flyBackAt} ms`} after the drop; ` +
    `distances ${run.player.drones.map((d) => Math.round(surfaceDistance(d, run.player.ship))).join(",")}`);
  assert.notEqual(settledAt, null, "every drone orbits its controller within orbit distance + 500 m inside 30 s");
});

test("W7: after a drop, aggressive drones take a new aggressor only inside control range", { skip }, (t) => {
  const stage = stageScene(t);
  const run = engageThenWarp(t, stage);
  stage.step();
  const far = stageHull(stage, { itemID: 71_401, x: 0, y: 40_000 });
  const near = stageHull(stage, { itemID: 71_402, x: 0, y: 9_000 });
  droneRuntime.noteIncomingAggression(far, run.player.ship, stage.clock.now);
  stage.step();
  assert.ok(run.player.drones.every((d) => targetOf(d) !== far.itemID), "an aggressor 40 km out is not taken");
  droneRuntime.noteIncomingAggression(near, run.player.ship, stage.clock.now);
  stage.step();
  assert.ok(run.player.drones.some((d) => targetOf(d) === near.itemID), "an aggressor 9 km out is taken");
  assert.ok(run.player.drones.every((d) => targetOf(d) !== run.hull.itemID && targetOf(d) !== far.itemID));
});

test("W8: a hull in warp for 10 s is dropped once per drone and never re-tasked by aggression or a manual order", { skip }, (t) => {
  const stage = stageScene(t);
  const lines = [];
  for (const level of ["info", "warn", "debug", "error"]) {
    if (typeof logger[level] === "function") {
      const original = logger[level];
      t.mock.method(logger, level, function (...args) {
        lines.push(String(args[0]));
        return original.apply(this, args);
      });
    }
  }
  const run = engageThenWarp(t, stage);
  // The drop can land in the step that starts the warp, so it is counted from what they held before it.
  const drops = new Map(run.player.drones.map((d, i) =>
    [d.itemID, run.targetsBeforeStart[i] === run.hull.itemID && targetOf(d) !== run.hull.itemID ? 1 : 0]));
  const was = new Map(run.player.drones.map((d) => [d.itemID, targetOf(d)]));
  let reassignTicks = 0;
  const linesBefore = lines.length;
  const manual = [];
  for (let elapsed = 100; elapsed <= 10_000; elapsed += 100) {
    // The hull is still in the scene and still in his threat memory: aggression keeps arriving.
    if (elapsed % 1_000 === 0) droneRuntime.noteIncomingAggression(run.hull, run.player.ship, stage.clock.now);
    if (elapsed === 3_000) {
      manual.push(droneRuntime.commandEngage(run.player.session, run.player.drones.map((d) => d.itemID), run.hull.itemID));
    }
    stage.step();
    for (const drone of run.player.drones) {
      const now = targetOf(drone);
      if (was.get(drone.itemID) === run.hull.itemID && now !== run.hull.itemID) drops.set(drone.itemID, drops.get(drone.itemID) + 1);
      if (was.get(drone.itemID) !== run.hull.itemID && now === run.hull.itemID) reassignTicks += 1;
      was.set(drone.itemID, now);
    }
  }
  const droneLines = lines.slice(linesBefore).filter((line) => /drone/i.test(line));
  t.diagnostic(`W8 drops ${JSON.stringify([...drops])}; re-assigns ${reassignTicks}; drone log lines ${droneLines.length}; hull mode ${run.hull.mode}`);
  assert.ok(run.hull.mode === "WARP" || run.hull.mode === "STOP");
  for (const [droneID, count] of drops) assert.ok(count <= 1, `drone ${droneID} dropped ${count} times`);
  assert.equal([...drops.values()].reduce((a, b) => a + b, 0), run.player.drones.length, "every drone dropped it");
  assert.equal(reassignTicks, 0, "no re-assignment to the warping hull");
  assert.ok(run.player.drones.every((d) => targetOf(d) !== run.hull.itemID));
  assert.ok(droneLines.length <= 1, `no per-tick drone log line: ${JSON.stringify(droneLines.slice(0, 5))}`);
  assert.equal(run.player.crimewatchCommits.length, 1, "the manual order on the warping hull commits no new aggression");
  assert.equal(manual.length, 1);
  const refusal = JSON.stringify(manual[0], (key, value) => (typeof value === "bigint" ? String(value) : value));
  assert.match(refusal, /warping/, `the manual order is refused for every drone: ${refusal.slice(0, 300)}`);
});

test("W8b: 3 s after the drop, aggressive drones take a DIFFERENT non-warping aggressor, never the warping hull", { skip }, (t) => {
  const stage = stageScene(t);
  const run = engageThenWarp(t, stage);
  const other = stageHull(stage, { itemID: 71_501, x: 0, y: 7_000 });
  droneRuntime.noteIncomingAggression(other, run.player.ship, stage.clock.now);
  let onHull = 0;
  for (let elapsed = 100; elapsed <= 3_000; elapsed += 100) {
    if (elapsed % 500 === 0) {
      droneRuntime.noteIncomingAggression(run.hull, run.player.ship, stage.clock.now);
      droneRuntime.noteIncomingAggression(other, run.player.ship, stage.clock.now);
    }
    stage.step();
    onHull += run.player.drones.filter((d) => targetOf(d) === run.hull.itemID).length;
  }
  assert.equal(onHull, 0, "0 re-assigns to the warping hull");
  assert.ok(run.player.drones.every((d) => targetOf(d) === other.itemID || targetOf(d) === 0),
    `drones idle or on the other aggressor: ${run.player.drones.map(targetOf).join(",")}`);
  assert.ok(run.player.drones.some((d) => targetOf(d) === other.itemID), "the other aggressor is taken");
});

test("C1: a target removed from the scene is dropped as before: idle and orbit", { skip }, (t) => {
  const stage = stageScene(t);
  const player = stagePlayer(t, stage);
  const hull = stageHull(stage);
  droneRuntime.commandEngage(player.session, player.drones.map((d) => d.itemID), hull.itemID);
  for (let i = 0; i < 20; i += 1) stage.step();
  assert.ok(player.drones.every((d) => targetOf(d) === hull.itemID));
  stage.scene.dynamicEntities.delete(hull.itemID);
  stage.step();
  for (const drone of player.drones) {
    assert.equal(targetOf(drone), 0);
    assert.equal(drone.activityState, 0);
  }
  assert.ok(stepUntil(stage, () => player.drones.every((d) =>
    d.mode === "ORBIT" && Number(d.targetEntityID) === player.ship.itemID)), "the go-home order is applied by the next Destiny tick");
  for (const drone of player.drones) {
    assert.equal(drone.mode, "ORBIT");
    assert.equal(Number(drone.targetEntityID), player.ship.itemID);
  }
});

test("W2: an LU hull's drones on a player let go within one drone tick of his warp start and orbit their hull", { skip }, (t) => {
  const stage = stageScene(t);
  t.mock.method(npcBehaviorLoop, "admitsCombatTarget", () => true);
  const session = sessionFor(PLAYER_CHARACTER_ID, 99_202);
  const player = stage.add(body(99_202, {
    position: { x: 3_000, y: 0, z: 0 },
    characterID: PLAYER_CHARACTER_ID, pilotCharacterID: PLAYER_CHARACTER_ID, ownerID: PLAYER_CHARACTER_ID, session,
  }));
  stage.shipsBySession.set(session, player);
  const hull = stageHull(stage, {
    itemID: 71_202, x: 0, nativeNpcOccupied: true,
    livingUniverseFlightID: "lu-flight:test:warp-drop", npcPilotCharacterID: 2_120_000_101,
  });
  const launched = droneRuntime.spawnTransientNpcDroneWing(
    stage.scene, hull, player, [{ typeID: HOBGOBLIN_TYPE_ID, quantity: 3 }], { nowMs: stage.clock.now },
  );
  assert.equal(launched.success, true, JSON.stringify(launched));
  const drones = () => launched.droneEntityIDs.map((id) => stage.scene.getEntityByID(id)).filter(Boolean);
  const onPlayer = () => drones().filter((d) => targetOf(d) === player.itemID);
  for (let i = 0; i < 10; i += 1) stage.step();
  assert.equal(onPlayer().length, 3, "the wing is on the player before he warps");

  assert.equal(stage.scene.warpToPoint(session, { ...FAR_POINT }, { warpSpeedAU: 3 }).success, true);
  let alignTicksEngaged = 0;
  let alignTicks = 0;
  while (!isEntityInActiveWarp(player) && alignTicks < 600) {
    stage.step();
    if (isEntityInActiveWarp(player)) break;
    alignTicks += 1;
    if (onPlayer().length === 3) alignTicksEngaged += 1;
  }
  assert.ok(isEntityInActiveWarp(player), "the player left on his warp");
  stage.step();
  const after = { engaged: onPlayer().length, states: drones().map((d) => d.activityState),
    modes: drones().map((d) => d.mode), around: drones().map((d) => Number(d.targetEntityID) || 0) };
  t.diagnostic(`W2 ${alignTicksEngaged}/${alignTicks} align ticks engaged; one tick after the warp start ${JSON.stringify(after)}`);
  assert.ok(alignTicks > 0 && alignTicksEngaged === alignTicks, "aligning is not warping: the wing keeps him while he aligns");
  assert.equal(after.engaged, 0, "within one drone tick of the warp start no drone is on him");
  assert.ok(stepUntil(stage, () => drones().every((d) => d.mode === "ORBIT" && Number(d.targetEntityID) === hull.itemID)),
    "the go-home order is applied by the next Destiny tick");
  for (const drone of drones()) {
    assert.equal(drone.mode, "ORBIT", "the drone orbits");
    assert.equal(Number(drone.targetEntityID), hull.itemID, "around its own hull");
  }
});

// W9 (CPL): an LU hull's wing after a warp drop is not left idle-orbiting for minutes. The hull's own
// target admission refuses a ship in active warp (npcCombatTargetAdmission: !isEntityInActiveWarp),
// so the hull is left with no target, which the stand-in controller shows by clearing it at the
// warp start. The b20 idle-drones scoop (60 s, no hull target AND no drone still on a valid target)
// then has to see the wing as idle: a drone still tasked on the warping player keeps it out forever.
test("W9: an LU hull's wing whose player warped off is scooped by the idle-drones rule within 60-70 s", { skip }, (t) => {
  const stage = stageScene(t);
  t.mock.method(npcBehaviorLoop, "admitsCombatTarget", () => true);
  const { createLivingUniverseRuntime } = require(path.join(srcRoot, "space/npc/ambientTraffic/livingUniverseRuntime"));
  const world = require("./helpers/livingWorld");
  const session = sessionFor(PLAYER_CHARACTER_ID, 99_209);
  const player = stage.add(body(99_209, {
    groupID: 26, position: { x: 3_000, y: 0, z: 0 },
    characterID: PLAYER_CHARACTER_ID, pilotCharacterID: PLAYER_CHARACTER_ID, ownerID: PLAYER_CHARACTER_ID, session,
  }));
  stage.shipsBySession.set(session, player);
  const hull = stageHull(stage, {
    itemID: 71_209, x: 0, nativeNpcOccupied: true,
    livingUniverseFlightID: "flight-warp-drop", npcPilotCharacterID: 2_120_000_109,
  });
  const controller = { entityID: hull.itemID, runtimeKind: "nativeCombat",
    currentTargetID: player.itemID, preferredTargetID: player.itemID };
  const logLines = [];
  const universe = createLivingUniverseRuntime({
    droneRuntime,
    npcService: {
      getControllerByEntityID: (entityID) => (Number(entityID) === hull.itemID ? controller : null),
      setBehaviorOverrides() {},
      wakeNpcController() {},
      destroyNpcControllerByEntityID() { return { success: true }; },
    },
    log: Object.fromEntries(["info", "warn", "debug", "error"].map((level) => [level, (line) => logLines.push(line)])),
  });
  const actor = world.actor("living_actor_vexor", {
    role: "hauler", currentSystemID: SYSTEM_ID, liveEntityID: hull.itemID,
    droneBay: [{ typeID: HOBGOBLIN_TYPE_ID, quantity: 3 }],
  });
  world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-warp-drop", [actor], {
      family: "freight", currentSystemID: SYSTEM_ID, phase: "gate_dwell", materialized: true,
      entityIDs: [hull.itemID], leadEntityID: hull.itemID,
    })],
    runtime: universe,
  });
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, stage.scene]]) };
  const sweep = () => universe.machines.syncFlightDroneEngagement(spaceRuntime, stage.clock.now);

  sweep();
  const wing = [...(actor.liveDroneEntityIDs || [])];
  assert.equal(wing.length, 3, "the hull's wing is out on the player");
  for (let i = 0; i < 10; i += 1) stage.step();
  assert.ok(wing.every((id) => targetOf(stage.scene.getEntityByID(id)) === player.itemID));

  assert.equal(stage.scene.warpToPoint(session, { ...FAR_POINT }, { warpSpeedAU: 3 }).success, true);
  let sinceSweep = 0;
  while (!isEntityInActiveWarp(player) && sinceSweep < 60_000) {
    stage.step();
    sinceSweep += 100;
    if (sinceSweep % 5_000 === 0) sweep();
  }
  assert.ok(isEntityInActiveWarp(player), "the player left on his warp");
  controller.currentTargetID = 0;
  controller.preferredTargetID = 0;
  const warpStartAt = stage.clock.now;
  let scoopedAt = null;
  for (let elapsed = 100; elapsed <= 90_000 && scoopedAt === null; elapsed += 100) {
    stage.step();
    if (elapsed % 5_000 === 0) {
      sweep();
      if (wing.every((id) => !stage.scene.getEntityByID(id))) scoopedAt = stage.clock.now;
    }
  }
  const idleMs = scoopedAt === null ? null : scoopedAt - warpStartAt;
  t.diagnostic(`W9 wing scooped ${idleMs === null ? "never (90 s)" : `${idleMs} ms after the warp start`}; ` +
    `drone targets ${wing.map((id) => targetOf(stage.scene.getEntityByID(id))).join(",")}; log ${JSON.stringify(logLines.filter((l) => /idle wing/.test(l)))}`);
  assert.notEqual(idleMs, null, "the idle wing is scooped");
  assert.ok(idleMs >= 60_000 && idleMs <= 70_000, `idle at most 60-70 s (${idleMs} ms)`);
  assert.equal(logLines.filter((l) => /idle wing scooped/.test(l)).length, 1, "one scoop line");
});
