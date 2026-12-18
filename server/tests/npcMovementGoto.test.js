"use strict";

// Flying to a point, under orders.
//
// Manual orders could name a ship to orbit or follow, never a place to be --
// so a fleet closing on an enemy had exactly one place to aim: the target
// itself, every hull on the same line. The arrival-fan doctrine hands each
// hull its own standoff point instead, and this is the engine seam that lets
// an order carry it: `movementMode: "goto"` with a `gotoPoint`, consumed by
// syncNpcMovement through the existing gotoPoint command, mirroring follow.
//
// What has to hold:
//
//   an order carries the point through normalization, or carries null
//   the movement directive hands mode and point to the movement sync
//   the sync issues gotoPoint once and does not chatter it every think
//   an order without a point behaves exactly as it always did
//
// allianceFcFleet's advancing posture is the caller; allianceFcFleet.test.js
// covers the fleet-level shape. This covers the seam, the way
// npcMovementAnchor.test.js covers the anchor one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  normalizeManualOrder,
  resolveMovementDirective,
  syncNpcMovement,
} = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop")).__testing;

const TARGET_ID = 9_100_003;
const POINT = { x: 1_000, y: -2_000, z: 3_000 };

function gotoOrder(extra = {}) {
  return normalizeManualOrder({
    type: "attack",
    targetID: TARGET_ID,
    movementMode: "goto",
    gotoPoint: { ...POINT },
    ...extra,
  });
}

test("an order carries its goto point through normalization", () => {
  const order = gotoOrder();
  assert.equal(order.movementMode, "goto");
  assert.deepEqual(order.gotoPoint, POINT);
  assert.equal(order.targetID, TARGET_ID, "the target is untouched");
});

test("the directive hands mode and point to movement", () => {
  const directive = resolveMovementDirective(gotoOrder(), {});
  assert.equal(directive.movementMode, "goto");
  assert.deepEqual(directive.gotoPoint, POINT);
});

test("an order without a point directs movement as it always did", () => {
  const directive = resolveMovementDirective(
    normalizeManualOrder({
      type: "attack",
      targetID: TARGET_ID,
      movementMode: "orbit",
      orbitDistanceMeters: 8_000,
    }),
    {},
  );
  assert.equal(directive.movementMode, "orbit");
  assert.equal(directive.orbitDistanceMeters, 8_000);
  assert.equal(directive.gotoPoint, null);
});

// A scene that records what movement asked of it, standing in for the grid
// the way npcMovementAnchor's fake does.
function makeRecordingScene() {
  const calls = { gotoPoint: [], followBall: [], orbit: [] };
  return {
    calls,
    gotoPoint(_session, point, options) {
      calls.gotoPoint.push({ point: { ...point }, options });
    },
    followBall(_session, targetID, rangeMeters) {
      calls.followBall.push({ targetID, rangeMeters });
    },
    orbit(_session, targetID, distanceMeters) {
      calls.orbit.push({ targetID, distanceMeters });
    },
  };
}

const HULL_ID = 9_100_001;

function makeHull(extra = {}) {
  return {
    itemID: HULL_ID,
    kind: "ship",
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 10,
    ...extra,
  };
}

function makeTarget() {
  return {
    itemID: TARGET_ID,
    kind: "ship",
    position: { x: 500_000, y: 0, z: 0 },
    radius: 10,
  };
}

test("a goto directive flies the hull at its point, not its target", () => {
  const scene = makeRecordingScene();
  const hull = makeHull();
  syncNpcMovement(scene, hull, makeTarget(), {
    movementMode: "goto",
    gotoPoint: { ...POINT },
  });
  assert.equal(scene.calls.gotoPoint.length, 1);
  assert.deepEqual(scene.calls.gotoPoint[0].point, POINT);
  assert.equal(scene.calls.followBall.length, 0, "no follow was asked for");
  assert.equal(scene.calls.orbit.length, 0, "no orbit was asked for");
});

test("a hull already flying at its point is not re-commanded every think", () => {
  const scene = makeRecordingScene();
  const hull = makeHull({ mode: "GOTO", targetPoint: { ...POINT } });
  syncNpcMovement(scene, hull, makeTarget(), {
    movementMode: "goto",
    gotoPoint: { ...POINT },
  });
  assert.equal(scene.calls.gotoPoint.length, 0, "the command would be a no-op");
});

test("a moved point is a fresh command", () => {
  const scene = makeRecordingScene();
  const hull = makeHull({ mode: "GOTO", targetPoint: { ...POINT } });
  syncNpcMovement(scene, hull, makeTarget(), {
    movementMode: "goto",
    gotoPoint: { x: POINT.x + 10_000, y: POINT.y, z: POINT.z },
  });
  assert.equal(scene.calls.gotoPoint.length, 1);
});

test("a goto directive with no point moves against the target as before", () => {
  const scene = makeRecordingScene();
  syncNpcMovement(scene, makeHull(), makeTarget(), {
    movementMode: "goto",
    gotoPoint: null,
    orbitDistanceMeters: 8_000,
  });
  assert.equal(scene.calls.gotoPoint.length, 0);
  assert.equal(
    scene.calls.followBall.length + scene.calls.orbit.length,
    1,
    "movement fell back to the ship-relative path",
  );
});

test("a point that is not one reads as no point at all", () => {
  assert.equal(gotoOrder({ gotoPoint: null }).gotoPoint, null);
  assert.equal(gotoOrder({ gotoPoint: "here" }).gotoPoint, null);
  assert.equal(
    gotoOrder({ gotoPoint: { x: 1, y: Infinity, z: 3 } }).gotoPoint,
    null,
    "a coordinate that is not finite poisons the whole point",
  );
});
