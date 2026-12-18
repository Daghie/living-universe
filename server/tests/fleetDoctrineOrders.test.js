"use strict";

// Doctrine-shaped orders for the harness's fleet-vs-fleet fight.
//
// The baseline run pokes controller target fields -- no orders, no doctrine,
// which is exactly what a baseline should measure. The after-run needs the
// same fight flown the way the alliance FC fleet flies it, and this planner is
// how: scene and plan in, per-hull orders out, pure data the harness maps onto
// issueManualOrder. What is worth pinning is the order shape -- goto stations
// for the line, banded per-hull orbits on a wing target for brawlers -- and its
// determinism, because before/after runs compare behaviour, not dice.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { planDoctrineFightOrders, rosterFor, HARNESS_ENGAGEMENT_RANGE_METERS } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetDoctrineOrders"),
);

function makeScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  return {
    getEntityByID: (entityID) => byID.get(Number(entityID) || 0) || null,
  };
}

function hull(itemID, x) {
  return { itemID, kind: "ship", position: { x, y: 0, z: 0 } };
}

function distance(a, b) {
  return Math.sqrt(((a.x - b.x) ** 2) + ((a.y - b.y) ** 2) + ((a.z - b.z) ** 2));
}

// Two sides of five, 100 km apart. No readable guns on any of them, so they
// are brawlers by derivation on the doctrine's default 10 km envelope -- band
// 4.5 km to 9.5 km -- until a behaviour profile says otherwise.
const LEFT_IDS = [201, 202, 203, 204, 205];
const RIGHT_IDS = [301, 302, 303, 304, 305];

function makeFight() {
  return makeScene([
    ...LEFT_IDS.map((itemID, index) => hull(itemID, -50_000 + (index * 200))),
    ...RIGHT_IDS.map((itemID, index) => hull(itemID, 50_000 + (index * 200))),
  ]);
}

const PLAN = Object.freeze({
  sides: [
    { memberIDs: LEFT_IDS, calledTargetID: RIGHT_IDS[0] },
    { memberIDs: RIGHT_IDS, calledTargetID: LEFT_IDS[0] },
  ],
});

const snipers = () => ({ fleetRole: "sniper" });

test("a brawler side orbits its wing's target at its own banded radius", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN);

  const left = plan.orders.filter(({ entityID }) => LEFT_IDS.includes(entityID));
  assert.equal(left.length, LEFT_IDS.length);
  const radii = left.map(({ role, order }) => {
    assert.equal(role, "brawler");
    assert.equal(order.type, "attack");
    assert.equal(order.movementMode, "orbit");
    assert.ok(RIGHT_IDS.includes(order.targetID), "a wing shoots the enemy in front of it");
    assert.ok(order.orbitPlaneNormal, "each hull flies its own plane");
    assert.ok(
      order.orbitDistanceMeters >= 4_500 && order.orbitDistanceMeters <= 9_500,
      `${order.orbitDistanceMeters} m is outside the brawler band`,
    );
    return order.orbitDistanceMeters;
  });
  assert.equal(new Set(radii).size, radii.length, "no shared shell");
});

test("a five-hull side is one wing, and one wing calls one target", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN);
  const called = new Set(
    plan.orders
      .filter(({ entityID }) => LEFT_IDS.includes(entityID))
      .map(({ order }) => order.targetID),
  );
  assert.equal(called.size, 1, "five brawlers, one wing, one ship");
  assert.equal(plan.sides[0].wingCount, 1);
});

test("a sniper side gets goto stations spread across a line", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN, snipers);

  const left = plan.orders.filter(({ entityID }) => LEFT_IDS.includes(entityID));
  const points = left.map(({ role, order }) => {
    assert.equal(role, "sniper");
    assert.equal(order.movementMode, "goto");
    assert.equal(order.targetID, RIGHT_IDS[0], "guns stay on the call");
    assert.ok(order.gotoPoint, "a station is a point in space");
    assert.ok(!order.orbitPlaneNormal, "a hull holding a line is not orbiting");
    return order.gotoPoint;
  });
  assert.equal(
    new Set(points.map((point) => `${point.x}/${point.y}/${point.z}`)).size,
    points.length,
    "no two hulls share a station",
  );
  assert.equal(plan.sides[0].sniperCount, LEFT_IDS.length);
});

test("an all-brawler side reports no line to measure straightness against", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN);
  assert.equal(plan.sides[0].lineCenter, null);
  assert.equal(plan.sides[0].sniperCount, 0);
  assert.deepEqual(
    Object.keys(plan.sides[0].wingIndexByEntityID).map(Number),
    LEFT_IDS,
    "the wings are still reported, so wing focus is measurable",
  );
});

test("the two sniper lines land the intended distance apart", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN, snipers);
  const [left, right] = plan.sides;
  assert.equal(left.separationMeters, HARNESS_ENGAGEMENT_RANGE_METERS);
  assert.ok(
    Math.abs(distance(left.lineCenter, right.lineCenter) - left.separationMeters) < 1,
    "both sides computed the same midpoint and each stood back from it",
  );
});

test("both sides sail the same world axis", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN, snipers);
  assert.deepEqual(plan.sides[0].axis, plan.sides[1].axis);
});

// The movement lane's fight is bloodless on purpose: the baseline priming
// never fires a shot, so a doctrine run that kills its own called target is
// measuring deaths, not movement. Live callers keep the default.
test("the harness's movement-lane orders can hold fire", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN, () => ({}), { allowWeapons: false });
  for (const { order } of plan.orders) {
    assert.equal(order.allowWeapons, false);
    assert.equal(order.keepLock, true, "locks stay, so combat radii stay measurable");
  }
});

test("the same fight always plans the same orders", () => {
  assert.deepEqual(
    planDoctrineFightOrders(makeFight(), PLAN),
    planDoctrineFightOrders(makeFight(), PLAN),
  );
});

test("a hull missing from the scene is skipped, not planned for", () => {
  const scene = makeScene([
    ...LEFT_IDS.slice(1).map((itemID, index) => hull(itemID, -50_000 + (index * 200))),
    ...RIGHT_IDS.map((itemID, index) => hull(itemID, 50_000 + (index * 200))),
  ]);
  const plan = planDoctrineFightOrders(scene, PLAN);
  assert.ok(plan.orders.every(({ entityID }) => entityID !== LEFT_IDS[0]));
  assert.equal(plan.sides[0].brawlerCount, LEFT_IDS.length - 1);
});

test("half a fight is no fight", () => {
  assert.deepEqual(
    planDoctrineFightOrders(makeFight(), { sides: [PLAN.sides[0]] }),
    { sides: [], orders: [] },
  );
});

// ---------------------------------------------------------------------------
// The shape, not the numbers
// ---------------------------------------------------------------------------
//
// Everything above asserts computed values for the formations it knows about,
// and that is precisely how a whole formation vanished without a red run: the
// heavy-brawler "van" took `vanIDs`, `vanPlan`, `vanCenter`,
// `vanSeparationMeters`, `vanAxis`, `vanCount`, `meleeCount`, `vanStraightness`
// and a profiler report line with it, and all 29 tests across this file and
// fleetSpacingMetrics.test.js passed before the deletion, midway through it and
// after. Nothing asserted what the planner's output *is*.
//
// So: one fixture, the full key set. A formation cannot appear or disappear
// without this test naming it.

const SIDE_REPORT_FIELDS = Object.freeze([
  "axis",
  "brawlerCount",
  "lineCenter",
  "logiCount",
  "separationMeters",
  "sniperCount",
  "sniperIDs",
  "wingCount",
  "wingIndexByEntityID",
]);

// The three the metrics module reads off a side by name, with nothing between
// the two files that would notice a rename. See fleetSpacingMetrics
// captureFleetSpacingReport's `options.line`.
const METRICS_LINE_FIELDS = Object.freeze(["lineCenter", "axis", "sniperIDs"]);

test("the planner's per-side report carries exactly the fields it promises", () => {
  const plan = planDoctrineFightOrders(makeFight(), PLAN, snipers);
  assert.equal(plan.sides.length, 2);
  for (const side of plan.sides) {
    assert.deepEqual(
      Object.keys(side).sort(),
      [...SIDE_REPORT_FIELDS],
      "a field appeared or vanished -- if that was deliberate, say so here",
    );
  }
});

test("the fields fleetSpacingMetrics reads off a side are all present", () => {
  const [side] = planDoctrineFightOrders(makeFight(), PLAN, snipers).sides;
  for (const field of METRICS_LINE_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(side, field),
      `fleetSpacingMetrics reads side.${field} and the planner no longer answers it`,
    );
  }
});

test("every hull lands in exactly one role bucket", () => {
  const scene = makeFight();
  const roster = rosterFor(scene, PLAN.sides[0], () => ({}));

  assert.deepEqual(roster.memberIDs, LEFT_IDS);
  assert.deepEqual(
    [...roster.sniperIDs, ...roster.brawlerIDs, ...roster.logiIDs].sort(),
    [...LEFT_IDS].sort(),
    "the role split must partition the members -- no hull in two buckets, none in none",
  );
  assert.equal(roster.plans.size, LEFT_IDS.length, "every member gets a movement plan");
});

test("the roster splits on the doctrine, not on a hand-kept mirror of it", () => {
  const scene = makeFight();
  // Same members, one profile away from a different answer. If this file ever
  // grew its own copy of the sniper/brawler rule, this is the case that would
  // keep passing while the live supervisor disagreed.
  const asBrawlers = rosterFor(scene, PLAN.sides[0], () => ({}));
  const asSnipers = rosterFor(scene, PLAN.sides[0], snipers);
  const asLogi = rosterFor(scene, PLAN.sides[0], () => ({ fleetRole: "logi" }));

  assert.deepEqual(asBrawlers.brawlerIDs, LEFT_IDS);
  assert.deepEqual(asSnipers.sniperIDs, LEFT_IDS);
  assert.deepEqual(asLogi.logiIDs, LEFT_IDS);
});
