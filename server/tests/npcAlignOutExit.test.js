"use strict";

// #85: a hull that has decided to leave flies AT its exit, with its guns live.
//
// "flee" flies away from the threat. "alignout" is the same mode with a destination: the order's
// gotoPoint (a mining fleet's origin anchor). It is "fleeing" for every purpose the tick already
// has for that word -- the flee propulsion lane, the align-then-warp, guns and EWAR left live --
// but it points at the exit instead of away from whatever is shooting, and the warp lands on the
// exit. A hull that is held (warp scrambled) cannot take the warp, so it stays pointed at its
// exit and keeps fighting.
//
// The file loads on a tree that lacks the mode: the new names are read defensively so the
// non-regression rows stay green there and only the align-out rows fail.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const behaviorLoop = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop"));
const npcRuntime = require(path.join(repoRoot, "server/src/space/npc/npcRuntime"));

const {
  isFleeingMovementDirective,
  tryNpcFleeWarp,
  clearNpcFleeState,
  syncNpcMovement,
  NPC_FLEE_WARP_DELAY_MS,
} = behaviorLoop.__testing;

const EXIT = { x: 4_000_000, y: 0, z: -2_000_000 };
// 104 is warpScrambleStatus; the derived-attribute read is the same shortcut the mining split test uses.
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;

function makeRecordingScene() {
  const calls = { gotoPoint: [], followBall: [], orbit: [] };
  return {
    calls,
    gotoPoint(_session, point) {
      calls.gotoPoint.push({ point: { ...point } });
    },
    followBall(_session, targetID, rangeMeters) {
      calls.followBall.push({ targetID, rangeMeters });
    },
    orbit(_session, targetID, distanceMeters) {
      calls.orbit.push({ targetID, distanceMeters });
    },
  };
}

// A scene for the warp rows: the movement calls record, every other port command (lock clears, module cuts) is a no-op.
function makeWarpScene() {
  const scene = makeRecordingScene();
  return new Proxy(scene, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
  });
}

function buildHull(extra = {}) {
  return {
    itemID: 9_510_010,
    kind: "ship",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 10,
    ...extra,
  };
}

const THREAT = {
  itemID: 9_510_011,
  kind: "ship",
  position: { x: 20_000, y: 0, z: 0 },
  radius: 10,
};

test("an align-out is a fleeing directive, a plain orbit is not", () => {
  assert.equal(isFleeingMovementDirective({ movementMode: "alignout" }), true);
  assert.equal(isFleeingMovementDirective({ movementMode: "flee" }), true);
  assert.equal(isFleeingMovementDirective({ movementMode: "orbit" }), false);
});

test("an align-out hull is flown at its exit point, not away from the threat and not in a circle", () => {
  const scene = makeRecordingScene();
  syncNpcMovement(scene, buildHull(), THREAT, { movementMode: "alignout", gotoPoint: EXIT });
  assert.equal(scene.calls.gotoPoint.length, 1);
  assert.deepEqual(scene.calls.gotoPoint[0].point, EXIT);
  assert.equal(scene.calls.orbit.length, 0, "it is not orbiting the thing that holds it");
  assert.equal(scene.calls.followBall.length, 0, "it is not closing range");
});

test("an align-out hull already pointed at its exit is not re-commanded every think", () => {
  const scene = makeRecordingScene();
  const hull = buildHull({ mode: "GOTO", targetPoint: { ...EXIT } });
  syncNpcMovement(scene, hull, THREAT, { movementMode: "alignout", gotoPoint: EXIT });
  assert.equal(scene.calls.gotoPoint.length, 0);
});

test("an align-out hull that is already warping is not re-ordered (a goto would cancel the warp)", () => {
  const scene = makeRecordingScene();
  const hull = buildHull({ mode: "WARP" });
  syncNpcMovement(scene, hull, THREAT, { movementMode: "alignout", gotoPoint: EXIT });
  assert.equal(scene.calls.gotoPoint.length, 0);
  assert.equal(scene.calls.orbit.length, 0);
});

test("an align-out that names no usable exit flies as a plain flee, away from the threat", () => {
  const scene = makeRecordingScene();
  syncNpcMovement(scene, buildHull(), THREAT, { movementMode: "alignout", gotoPoint: null });
  assert.equal(scene.calls.gotoPoint.length, 1);
  assert.ok(scene.calls.gotoPoint[0].point.x < 0, "the far side of the hull from the threat");
});

test("the align-out warp lands on the exit, after the align delay, and a held hull never gets it", () => {
  const nowMs = 1_800_000_000_000;
  const original = npcRuntime.warpToPoint;
  const warps = [];
  npcRuntime.warpToPoint = (entityID, destination) => {
    warps.push({ entityID, destination: { ...destination } });
    return { success: true, data: { ingressCompleteAtMs: nowMs + 9_000 } };
  };
  try {
    const hull = buildHull();
    const controller = { entityID: hull.itemID };
    const scene = makeWarpScene();

    const first = tryNpcFleeWarp(scene, hull, controller, THREAT, nowMs, "nbl-flee", EXIT);
    assert.equal(first.handled, false, "still aligning");
    assert.equal(first.nextThinkAtMs, nowMs + NPC_FLEE_WARP_DELAY_MS);
    assert.equal(warps.length, 0);

    const go = tryNpcFleeWarp(scene, hull, controller, THREAT, nowMs + NPC_FLEE_WARP_DELAY_MS + 1, "nbl-flee", EXIT);
    assert.equal(go.handled, true);
    assert.equal(warps.length, 1);
    assert.deepEqual(warps[0].destination, EXIT, "the warp goes to the named exit, not 10,000,000 km away from the threat");

    // A held hull: same call, no warp, so the loop carries on fighting.
    clearNpcFleeState(controller);
    const held = buildHull({
      passiveDerivedState: { attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: 2 } },
    });
    const heldController = { entityID: held.itemID };
    tryNpcFleeWarp(scene, held, heldController, THREAT, nowMs, "nbl-flee", EXIT);
    const heldGo = tryNpcFleeWarp(scene, held, heldController, THREAT, nowMs + NPC_FLEE_WARP_DELAY_MS + 1, "nbl-flee", EXIT);
    assert.equal(heldGo.handled, false);
    assert.equal(warps.length, 1, "a scrambled hull is not given a warp it cannot obey");
  } finally {
    npcRuntime.warpToPoint = original;
  }
});

test("a plain flee still warps away from the threat, not to an exit (non-regression)", () => {
  const nowMs = 1_800_000_000_000;
  const original = npcRuntime.warpToPoint;
  const warps = [];
  npcRuntime.warpToPoint = (entityID, destination) => {
    warps.push({ entityID, destination: { ...destination } });
    return { success: true, data: { ingressCompleteAtMs: nowMs + 9_000 } };
  };
  try {
    const hull = buildHull();
    const controller = { entityID: hull.itemID };
    const scene = makeWarpScene();
    tryNpcFleeWarp(scene, hull, controller, THREAT, nowMs);
    const go = tryNpcFleeWarp(scene, hull, controller, THREAT, nowMs + NPC_FLEE_WARP_DELAY_MS + 1);
    assert.equal(go.handled, true);
    assert.ok(warps[0].destination.x < 0, "directly away from the threat");
  } finally {
    npcRuntime.warpToPoint = original;
  }
});

// The tick is the only place the exit reaches the warp: tickControllerBehavior hands
// resolveNpcAlignOutPoint(directive) to tryNpcFleeWarp. The rows above call tryNpcFleeWarp with EXIT
// themselves, so they cannot see that argument go missing -- without it a free hull in the real tick
// warps 10,000,000 km away from the threat instead of to its exit.
test("the real tick warps an align-out hull to its exit, not away from the threat", () => {
  const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));
  const HULL_ID = 9_520_010;
  const TARGET_ID = 9_520_011;
  const SYSTEM_ID = 30_000_142;
  const nowMs = 1_800_000_000_000;
  const hull = buildHull({
    itemID: HULL_ID,
    nativeNpc: true,
    systemID: SYSTEM_ID,
    activeModuleEffects: new Map(),
    lockedTargets: new Map(),
  });
  const target = {
    ...THREAT,
    itemID: TARGET_ID,
    systemID: SYSTEM_ID,
    ownerID: 4_242,
    session: { characterID: 4_242 },
  };
  const byID = new Map([[HULL_ID, hull], [TARGET_ID, target]]);
  const base = makeWarpScene();
  const scene = new Proxy(base, {
    get: (t, key) => {
      if (key === "systemID") return SYSTEM_ID;
      if (key === "getEntityByID") return (id) => byID.get(Number(id) || 0) || null;
      if (key === "dynamicEntities") return byID;
      if (key === "getTargetsForEntity" || key === "getSortedPendingTargetLocks") return () => [];
      if (key === "getDynamicEntities") return () => [...byID.values()];
      if (key === "getCurrentSimTimeMs") return () => nowMs;
      return key in t ? t[key] : () => undefined;
    },
  });
  const original = npcRuntime.warpToPoint;
  const originalResolve = npcRuntime.resolveNpcContext;
  const warps = [];
  npcRuntime.warpToPoint = (entityID, destination) => {
    warps.push({ entityID, destination: { ...destination } });
    return { success: true, data: { ingressCompleteAtMs: nowMs + 9_000 } };
  };
  // The loop resolves the hull's scene through the space runtime; hand it the fixture scene instead.
  npcRuntime.resolveNpcContext = (entityID) => ({
    success: true,
    data: { scene, entity: byID.get(Number(entityID) || 0) || null },
  });
  try {
    npcRegistry.unregisterController(HULL_ID);
    const controller = npcRegistry.registerController({
      entityID: HULL_ID,
      systemID: SYSTEM_ID,
      runtimeKind: "nativeCombat",
      operatorKind: "living_universe",
    });
    controller.manualOrder = {
      type: "attack",
      targetID: TARGET_ID,
      allowWeapons: true,
      keepLock: true,
      movementMode: "alignout",
      gotoPoint: { ...EXIT },
      orbitDistanceMeters: 2_500,
    };
    // First think starts the align clock; a later one, past the delay, takes the warp.
    for (const at of [nowMs, nowMs + NPC_FLEE_WARP_DELAY_MS + 1_000, nowMs + 2 * NPC_FLEE_WARP_DELAY_MS]) {
      controller.nextThinkAtMs = 0;
      behaviorLoop.tickControllersByEntityID(scene, [HULL_ID], at);
      if (warps.length > 0) break;
    }
    assert.equal(warps.length, 1, "the free align-out hull took its warp in the real tick");
    assert.deepEqual(warps[0].destination, EXIT, "to the named exit, not 10,000,000 km away from the threat");
  } finally {
    npcRuntime.warpToPoint = original;
    npcRuntime.resolveNpcContext = originalResolve;
    npcRegistry.unregisterController(HULL_ID);
  }
});
