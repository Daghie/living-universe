"use strict";

// b20-idle-drones: an awake LU hull scoops a drone wing that has had nothing to shoot for 60 s.
//
// Spec: internal-docs/reviewers/combat-logic/SPEC-idle-drones-scoop-20261103.md (FROZEN 03 Nov 2026).
// Finding (LU Fights, live d07d6958): a Guristas gang kept its drones out next to a pod. Pods are
// never valid targets, so the hull sat awake with no target, and syncFlightDroneEngagement's
// 'no target' branch leaves a wing out on purpose (no churn across a one-tick gap) -- forever.
//
// Rule: no hull target AND no drone of the wing still fighting a valid target for 60 s of SCENE
// time -> the same recall path, bay kept. A new target inside the 60 s keeps the wing out.
// LU Perf conditions: memory-only stamp, no new timers, <= 1 recall per actor per 60 s, no
// relaunch without a target, <= 1 log line per scoop.
//
// The scene clock runs here and the wall clock passed to the sweep stands still, so a fix that
// timed the 60 s off the wall clock would never scoop and R1 stays red.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");

const SYSTEM_ID = 30_000_142;
const GILA_ENTITY_ID = 7_101;
const PLAYER_ENTITY_ID = 9_500;
const POD_ENTITY_ID = 9_501;
const SECOND_PLAYER_ENTITY_ID = 9_600;
const RAT_ENTITY_ID = 8_800;
const WALL_NOW_MS = 1_800_000_000_000;
const SCENE_START_MS = 50_000_000;
const SWEEP_MS = 5_000;
const GROUP_CAPSULE_ID = 29;

const DRONE_BAY = [
  { typeID: 2_185, quantity: 2 },
  { typeID: 2_454, quantity: 3 },
];

// The real launcher sets droneCombat.targetID on every drone it sends (droneRuntime
// assignDroneCombat); the stub does the same so "still fighting" is readable.
function buildDroneRuntime() {
  const launches = [];
  let nextDroneEntityID = 60_000;
  return {
    launches,
    spawnTransientNpcDroneWing(scene, controllerEntity, targetEntity, entries) {
      const droneEntityIDs = (Array.isArray(entries) ? entries : []).flatMap((entry) =>
        Array.from({ length: entry.quantity }, () => {
          nextDroneEntityID += 1;
          scene.addStubEntity({
            itemID: nextDroneEntityID,
            kind: "drone",
            typeID: entry.typeID,
            controllerID: controllerEntity.itemID,
            droneCombat: { targetID: targetEntity && targetEntity.itemID },
          });
          return nextDroneEntityID;
        }));
      launches.push({ targetID: targetEntity && targetEntity.itemID, droneEntityIDs });
      return { success: true, droneEntityIDs };
    },
  };
}

function buildNpcService(controllersByEntityID) {
  return {
    getControllerByEntityID: (entityID) => controllersByEntityID.get(Number(entityID) || 0) || null,
    setBehaviorOverrides() {},
    wakeNpcController() {},
    destroyNpcControllerByEntityID(entityID) {
      controllersByEntityID.delete(Number(entityID) || 0);
      return { success: true };
    },
  };
}

// A scene with its own sim clock. `recalls` groups removals by sweep so "one recall" is countable.
function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  const scene = {
    systemID: SYSTEM_ID,
    simMs: SCENE_START_MS,
    removed: [],
    sessions: new Map(),
    getCurrentSimTimeMs: () => scene.simMs,
    getEntityByID: (itemID) => byID.get(Number(itemID) || 0) || null,
    getDynamicEntities: () => [...byID.values()],
    addStubEntity(entity) { byID.set(entity.itemID, entity); },
    deleteStubEntity(itemID) { byID.delete(itemID); },
    removeDynamicEntity(entityID) {
      scene.removed.push(Number(entityID) || 0);
      byID.delete(Number(entityID) || 0);
      return { success: true };
    },
  };
  return scene;
}

function buildHull() {
  return {
    itemID: GILA_ENTITY_ID,
    kind: "ship",
    nativeNpc: true,
    systemID: SYSTEM_ID,
    livingUniverseFlightID: "flight-under-test",
  };
}

function playerShip(itemID = PLAYER_ENTITY_ID) {
  return { itemID, kind: "ship", ownerID: 4_242, groupID: 26 };
}

function setup({ flightOverrides = {} } = {}) {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const logLines = [];
  const logger = Object.fromEntries(["info", "warn", "debug", "error"].map(level =>
    [level, (line) => logLines.push(`${level}: ${line}`)]));
  const universe = createLivingUniverseRuntime({
    droneRuntime,
    npcService: buildNpcService(controllers),
    log: logger,
  });
  const actor = world.actor("living_actor_gila", {
    role: "hauler",
    currentSystemID: SYSTEM_ID,
    liveEntityID: GILA_ENTITY_ID,
    droneBay: DRONE_BAY,
  });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flight-under-test", [actor], {
      family: "freight",
      currentSystemID: SYSTEM_ID,
      phase: "gate_dwell",
      materialized: true,
      entityIDs: [GILA_ENTITY_ID],
      leadEntityID: GILA_ENTITY_ID,
      ...flightOverrides,
    })],
    runtime: universe,
  });
  const controller = {
    entityID: GILA_ENTITY_ID,
    runtimeKind: "nativeCombat",
    currentTargetID: PLAYER_ENTITY_ID,
    preferredTargetID: PLAYER_ENTITY_ID,
  };
  controllers.set(GILA_ENTITY_ID, controller);
  const scene = buildScene([buildHull(), playerShip()]);
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };
  // One sweep at scene offset `atMs` from the start; the wall clock never moves.
  const sweepAt = (atMs) => {
    scene.simMs = SCENE_START_MS + atMs;
    universe.machines.syncFlightDroneEngagement(spaceRuntime, WALL_NOW_MS);
  };
  const setTarget = (targetID) => {
    controller.currentTargetID = targetID;
    controller.preferredTargetID = targetID;
  };
  const bayCount = () => (actor.remainingDroneBay || actor.droneBay || [])
    .reduce((total, entry) => total + Number(entry.quantity || 0), 0);
  return { droneRuntime, universe, actor, flight, controller, scene, sweepAt, setTarget, bayCount, logLines };
}

// The player's ship dies and leaves a pod. The hull drops its target (a pod is never one) and its
// drones' target is gone from the grid.
function killPlayerShipLeavePod(ctx) {
  ctx.scene.deleteStubEntity(PLAYER_ENTITY_ID);
  ctx.scene.addStubEntity({ itemID: POD_ENTITY_ID, kind: "ship", groupID: GROUP_CAPSULE_ID, ownerID: 4_242 });
  ctx.setTarget(0);
}

test("R1: the player's ship dies, the pod is left -> the wing is scooped within 60-70 s, bay kept", () => {
  const ctx = setup();
  ctx.sweepAt(0);
  assert.equal(ctx.droneRuntime.launches.length, 1, "the fight starts with the wing out");
  const wing = [...ctx.actor.liveDroneEntityIDs];
  assert.equal(wing.length, 5);
  const bayBefore = ctx.bayCount();

  killPlayerShipLeavePod(ctx);
  let scoopedAtMs = null;
  for (let atMs = SWEEP_MS; atMs <= 70_000; atMs += SWEEP_MS) {
    ctx.sweepAt(atMs);
    if (scoopedAtMs === null && ctx.scene.removed.length > 0) scoopedAtMs = atMs - SWEEP_MS;
    if (atMs < SWEEP_MS + 60_000) {
      assert.equal(ctx.scene.removed.length, 0, `still out ${atMs - SWEEP_MS} ms after the target went`);
    }
  }
  assert.notEqual(scoopedAtMs, null, "an idle wing next to a pod is scooped by 70 s");
  assert.ok(scoopedAtMs >= 60_000 && scoopedAtMs <= 70_000, `scooped at ${scoopedAtMs} ms`);
  assert.deepEqual([...ctx.scene.removed].sort(), wing.sort(), "every drone of the wing comes in, nothing else");
  assert.deepEqual(ctx.actor.liveDroneEntityIDs, []);
  assert.equal(ctx.bayCount(), bayBefore, "a scoop is not a loss: the bay is unchanged");
  assert.ok(ctx.scene.getEntityByID(POD_ENTITY_ID), "the pod is left alone");
  assert.equal(ctx.droneRuntime.launches.length, 1, "no relaunch at the pod");
});

test("C1: a new valid target at +30 s keeps the wing out, and the 60 s restarts when it goes", () => {
  const ctx = setup();
  ctx.sweepAt(0);
  killPlayerShipLeavePod(ctx);
  for (let atMs = SWEEP_MS; atMs < 30_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  ctx.scene.addStubEntity(playerShip(SECOND_PLAYER_ENTITY_ID));
  ctx.setTarget(SECOND_PLAYER_ENTITY_ID);
  for (let atMs = 30_000; atMs <= 120_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 0, "a hull with a target again keeps its wing");
  assert.equal(ctx.droneRuntime.launches.length, 1, "and does not respawn it");

  // The second target goes at +120 s. The idle time before +30 s must not count again.
  ctx.scene.deleteStubEntity(SECOND_PLAYER_ENTITY_ID);
  ctx.setTarget(0);
  for (let atMs = 125_000; atMs < 125_000 + 60_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 0, "the clock restarted when the new target was seen");
  for (let atMs = 185_000; atMs <= 195_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 5, "then 60 s idle scoops it");
});

test("C2: a one-sweep gap between targets, over and over, recalls nothing", () => {
  const ctx = setup();
  for (let atMs = 0, sweep = 0; atMs <= 180_000; atMs += SWEEP_MS, sweep += 1) {
    ctx.setTarget(sweep % 2 === 0 ? PLAYER_ENTITY_ID : 0);
    ctx.sweepAt(atMs);
  }
  assert.equal(ctx.scene.removed.length, 0, "no churn across one-tick gaps");
  assert.equal(ctx.droneRuntime.launches.length, 1);
});

test("C3: an encounter hull's NPC-assigned wing is left to the encounter", () => {
  const ctx = setup({ flightOverrides: { encounterID: "encounter-under-test" } });
  ctx.scene.addStubEntity({ itemID: RAT_ENTITY_ID, kind: "ship", nativeNpc: true, groupID: 25 });
  // The encounter launched its wing at its NPC opponent (configureConflictCombat), not this sweep.
  const encounterWing = [70_001, 70_002, 70_003];
  for (const itemID of encounterWing) {
    ctx.scene.addStubEntity({
      itemID, kind: "drone", typeID: 2_185, controllerID: GILA_ENTITY_ID,
      droneCombat: { targetID: RAT_ENTITY_ID },
    });
  }
  ctx.actor.liveDroneEntityIDs = [...encounterWing];
  ctx.setTarget(0);
  for (let atMs = 0; atMs <= 300_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  // Even once the opponent is gone the encounter, not this sweep, decides.
  ctx.scene.deleteStubEntity(RAT_ENTITY_ID);
  for (let atMs = 305_000; atMs <= 600_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 0);
  assert.deepEqual(ctx.actor.liveDroneEntityIDs, encounterWing);
  assert.equal(ctx.droneRuntime.launches.length, 0);
});

test("C4: after the scoop, a new aggressor gets exactly one launch", () => {
  const ctx = setup();
  ctx.sweepAt(0);
  killPlayerShipLeavePod(ctx);
  for (let atMs = SWEEP_MS; atMs <= 70_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 5, "scooped");
  assert.equal(ctx.droneRuntime.launches.length, 1);

  ctx.scene.addStubEntity(playerShip(SECOND_PLAYER_ENTITY_ID));
  ctx.setTarget(SECOND_PLAYER_ENTITY_ID);
  for (let atMs = 75_000; atMs <= 120_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.droneRuntime.launches.length, 2, "one new launch, not one per sweep");
  assert.equal(ctx.droneRuntime.launches[1].targetID, SECOND_PLAYER_ENTITY_ID);
  assert.equal(ctx.actor.liveDroneEntityIDs.length, 5);
});

test("C5: drones still fighting a valid NPC aggressor are not scooped; once idle, 60 s", () => {
  const ctx = setup();
  ctx.scene.addStubEntity({ itemID: RAT_ENTITY_ID, kind: "ship", nativeNpc: true, groupID: 25 });
  ctx.sweepAt(0);
  // The hull loses its lock (range); its drones are fighting the rat that shot it.
  for (const id of ctx.actor.liveDroneEntityIDs) {
    ctx.scene.getEntityByID(id).droneCombat = { targetID: RAT_ENTITY_ID };
  }
  ctx.setTarget(0);
  for (let atMs = SWEEP_MS; atMs <= 120_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 0, "never scooped mid-fight");

  // The rat dies. Now the wing is idle and the 60 s starts.
  ctx.scene.deleteStubEntity(RAT_ENTITY_ID);
  for (let atMs = 125_000; atMs < 125_000 + 60_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 0, "the fighting time does not count as idle");
  for (let atMs = 185_000; atMs <= 195_000; atMs += SWEEP_MS) ctx.sweepAt(atMs);
  assert.equal(ctx.scene.removed.length, 5, "60 s after the drones went idle the wing is scooped");
});

test("W: 5 min with no target -> exactly 1 recall, 0 relaunch, 0 new timers, <= 1 log line", () => {
  const ctx = setup();
  ctx.sweepAt(0);
  killPlayerShipLeavePod(ctx);
  const linesBefore = ctx.logLines.length;
  const timerCalls = [];
  const saved = { setTimeout, setInterval, setImmediate };
  for (const name of Object.keys(saved)) {
    global[name] = (...args) => { timerCalls.push(name); return saved[name](...args); };
  }
  const recallSweeps = [];
  try {
    for (let atMs = SWEEP_MS; atMs <= 300_000; atMs += SWEEP_MS) {
      const before = ctx.scene.removed.length;
      ctx.sweepAt(atMs);
      if (ctx.scene.removed.length > before) recallSweeps.push(atMs);
    }
  } finally {
    Object.assign(global, saved);
  }
  assert.equal(recallSweeps.length, 1, `exactly one recall (at ${recallSweeps.join(",")})`);
  assert.equal(ctx.scene.removed.length, 5);
  assert.equal(ctx.droneRuntime.launches.length, 1, "no relaunch without a valid target");
  assert.deepEqual(timerCalls, [], "the sweep cadence does the work: no new timers");
  assert.ok(ctx.logLines.length - linesBefore <= 1,
    `<= 1 log line for the scoop, got ${ctx.logLines.slice(linesBefore).join(" | ")}`);
});

test("W2: a valid target seen 1 sweep every 50 s for 5 min -> 0 recalls", () => {
  const ctx = setup();
  for (let atMs = 0; atMs <= 300_000; atMs += SWEEP_MS) {
    ctx.setTarget(atMs % 50_000 === 0 ? PLAYER_ENTITY_ID : 0);
    // Between those sweeps the drones have nothing either: their target is out of the grid.
    for (const id of ctx.actor.liveDroneEntityIDs || []) {
      const drone = ctx.scene.getEntityByID(id);
      if (drone) drone.droneCombat = atMs % 50_000 === 0 ? { targetID: PLAYER_ENTITY_ID } : null;
    }
    ctx.sweepAt(atMs);
  }
  assert.equal(ctx.scene.removed.length, 0);
  assert.equal(ctx.droneRuntime.launches.length, 1);
});
