"use strict";

// The fight shape the spacing baseline has to measure.
//
// The harness's mutual-duel priming gives 165 hulls 165 different targets, so
// the one-shell clump the fleet-movement effort exists to fix never appears
// and shell occupancy reads near zero for the wrong reason. A fleet-vs-fleet
// plan reproduces the real disease: two sides, every hull on a side shooting
// the same called target, the sides closing on each other -- many hulls, one
// orbit ball, and a genuine arrival to measure lateral spread against.
//
// The plan is pure and deterministic: same entities in, same sides out, so a
// before/after comparison is of behaviour, not of dice.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { planFleetVersusFleet } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetVsFleetScenario"),
);

function hull(itemID, x, y = 0, z = 0) {
  return { itemID, kind: "ship", position: { x, y, z } };
}

// Three hulls near the origin, three 60 km down the x axis, listed shuffled
// to prove ordering comes from itemID, not from Map insertion order.
const FLEET = [
  hull(104, 60_000, 500),
  hull(101, 0, 0),
  hull(106, 60_000, -500),
  hull(103, 200, 300),
  hull(102, 100, -200),
  hull(105, 60_000, 0),
];

test("the split is deterministic halves by itemID", () => {
  const plan = planFleetVersusFleet(FLEET);
  assert.deepEqual(plan.sides[0].memberIDs, [101, 102, 103]);
  assert.deepEqual(plan.sides[1].memberIDs, [104, 105, 106]);
  assert.deepEqual(plan, planFleetVersusFleet([...FLEET].reverse()));
});

test("every hull on a side shoots the same called target", () => {
  const plan = planFleetVersusFleet(FLEET);
  assert.equal(plan.sides[0].calledTargetID, 104, "side A calls the enemy line");
  assert.equal(plan.sides[1].calledTargetID, 101, "side B calls back");
});

test("each side gets arrival geometry pointing down the engagement axis", () => {
  const plan = planFleetVersusFleet(FLEET);
  const sideA = plan.sides[0];
  assert.deepEqual(sideA.arrival.targetPosition, { x: 60_000, y: 500, z: 0 });
  const axis = sideA.arrival.axis;
  const length = Math.sqrt((axis.x ** 2) + (axis.y ** 2) + (axis.z ** 2));
  assert.ok(Math.abs(length - 1) < 1e-6, "the axis is a unit vector");
  assert.ok(Math.abs(axis.x) > 0.99, "the fight runs down the x axis here");
});

test("an odd hull count still fields two sides", () => {
  const plan = planFleetVersusFleet(FLEET.slice(0, 5));
  assert.equal(
    plan.sides[0].memberIDs.length + plan.sides[1].memberIDs.length,
    5,
  );
  assert.ok(plan.sides[1].memberIDs.length >= 2, "no side fights alone");
});

test("fewer than four hulls is no fleet fight at all", () => {
  assert.equal(planFleetVersusFleet(FLEET.slice(0, 3)), null);
  assert.equal(planFleetVersusFleet([]), null);
});
