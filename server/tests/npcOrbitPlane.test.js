"use strict";

// Orbiting in an assigned plane, under orders.
//
// The Carbon orbit path picks every hull's orbit plane from the low bits of
// its itemID, which leaves most of a batch circling in near-shared planes --
// one mechanical half of the fleet-fight clump. The movement doctrine already
// computes well-separated planes per hull; this is the engine seam that lets
// an order deliver one: `orbitPlaneNormal` and `orbitDirection` ride the
// order, the movement sync hands them to scene.orbit as options, and the
// Carbon planner uses the supplied plane instead of its own pick.
//
// What has to hold at this seam:
//
//   an order carries a usable plane through normalization, or carries null
//   the directive hands plane and direction to the movement sync
//   the sync passes them to scene.orbit as options
//   an order with no plane orbits exactly as it always did
//
// The stock client may simulate NPC orbits locally from the itemID-derived
// plane; whether a server-side override reads smooth or rubber-bands is a
// live-client question these tests cannot answer. They pin the server side.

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

const TARGET_ID = 9_200_003;
const PLANE = { x: 0, y: 1, z: 0 };

function orbitOrder(extra = {}) {
  return normalizeManualOrder({
    type: "attack",
    targetID: TARGET_ID,
    movementMode: "orbit",
    orbitDistanceMeters: 8_000,
    orbitPlaneNormal: { ...PLANE },
    orbitDirection: -1,
    ...extra,
  });
}

test("an order carries its orbit plane and direction through normalization", () => {
  const order = orbitOrder();
  assert.deepEqual(order.orbitPlaneNormal, PLANE);
  assert.equal(order.orbitDirection, -1);
});

test("a plane that is not one reads as no plane at all", () => {
  assert.equal(orbitOrder({ orbitPlaneNormal: undefined }).orbitPlaneNormal, null);
  assert.equal(orbitOrder({ orbitPlaneNormal: "up" }).orbitPlaneNormal, null);
  assert.equal(
    orbitOrder({ orbitPlaneNormal: { x: 0, y: NaN, z: 1 } }).orbitPlaneNormal,
    null,
  );
});

test("a direction is a sign, nothing else", () => {
  assert.equal(orbitOrder({ orbitDirection: 1 }).orbitDirection, 1);
  assert.equal(orbitOrder({ orbitDirection: -3 }).orbitDirection, -1);
  assert.equal(orbitOrder({ orbitDirection: undefined }).orbitDirection, 0);
  assert.equal(orbitOrder({ orbitDirection: "widdershins" }).orbitDirection, 0);
});

const HULL_ID = 9_200_001;

function makeOrbitScene() {
  const calls = { orbit: [], followBall: [] };
  return {
    calls,
    orbit(_session, targetID, distanceMeters, options) {
      calls.orbit.push({ targetID, distanceMeters, options });
    },
    followBall(_session, targetID, rangeMeters, options) {
      calls.followBall.push({ targetID, rangeMeters, options });
    },
  };
}

// A hull already inside the orbit band, so the sync issues a real orbit
// command rather than the close-the-gap follow.
function makeOrbitingPair() {
  return {
    hull: {
      itemID: HULL_ID,
      kind: "ship",
      mode: "STOP",
      position: { x: 0, y: 0, z: 0 },
      radius: 10,
    },
    target: {
      itemID: TARGET_ID,
      kind: "ship",
      position: { x: 9_000, y: 0, z: 0 },
      radius: 10,
    },
  };
}

test("an orbit directive delivers its plane to the grid", () => {
  const scene = makeOrbitScene();
  const { hull, target } = makeOrbitingPair();
  syncNpcMovement(scene, hull, target, {
    movementMode: "orbit",
    orbitDistanceMeters: 8_000,
    orbitPlaneNormal: { ...PLANE },
    orbitDirection: -1,
  });
  assert.equal(scene.calls.orbit.length, 1);
  assert.deepEqual(scene.calls.orbit[0].options.orbitPlaneNormal, PLANE);
  assert.equal(scene.calls.orbit[0].options.orbitDirection, -1);
});

test("an orbit with no plane asks the grid for exactly what it always asked", () => {
  const scene = makeOrbitScene();
  const { hull, target } = makeOrbitingPair();
  syncNpcMovement(scene, hull, target, {
    movementMode: "orbit",
    orbitDistanceMeters: 8_000,
  });
  assert.equal(scene.calls.orbit.length, 1);
  assert.ok(
    !("orbitPlaneNormal" in scene.calls.orbit[0].options),
    "absence must stay distinguishable from a plane of null downstream",
  );
  assert.ok(!("orbitDirection" in scene.calls.orbit[0].options));
});

test("the directive hands plane and direction to movement", () => {
  const directive = resolveMovementDirective(orbitOrder(), {});
  assert.deepEqual(directive.orbitPlaneNormal, PLANE);
  assert.equal(directive.orbitDirection, -1);
});

test("an order with no plane directs movement as it always did", () => {
  const directive = resolveMovementDirective(
    normalizeManualOrder({
      type: "attack",
      targetID: TARGET_ID,
      movementMode: "orbit",
      orbitDistanceMeters: 8_000,
    }),
    {},
  );
  assert.equal(directive.orbitPlaneNormal, null);
  assert.equal(directive.orbitDirection, 0);
  assert.equal(directive.movementMode, "orbit");
});
