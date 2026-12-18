"use strict";

// Flying relative to one ship while shooting another.
//
// The behaviour loop resolves exactly one target per think and hands it to
// movement, propulsion and weapons alike. That is why an NPC could anchor on a
// friend (no targets at all) or be thrown at an enemy, and never both -- and
// why a fleet under orders read as ten ships all pointing the same way instead
// of a formation around its commander.
//
// `movementAnchorID` on a manual order splits the two. What has to hold:
//
//   an order with no anchor behaves exactly as it always did
//   an anchor that resolves turns movement into keep-at-range on the anchor
//   an anchor that is dead, missing, a wreck, or the hull itself is ignored
//   nothing about targeting, locking or weapons moves
//
// allianceFcFleet is the caller that needs it; allianceFcFleet.test.js covers
// the fleet-level shape. This covers the seam.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  normalizeManualOrder,
  resolveMovementDirective,
  resolveMovementAnchorEntity,
  resolveMovementAnchorDirective,
} = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop")).__testing;

const HULL_ID = 9_000_001;
const ANCHOR_ID = 9_000_002;
const TARGET_ID = 9_000_003;

function makeScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  return { getEntityByID: (entityID) => byID.get(Number(entityID) || 0) || null };
}

const hull = { itemID: HULL_ID, kind: "ship" };
const anchor = { itemID: ANCHOR_ID, kind: "ship" };
const target = { itemID: TARGET_ID, kind: "ship" };
const scene = makeScene([hull, anchor, target]);

function attackOrder(extra = {}) {
  return normalizeManualOrder({
    type: "attack",
    targetID: TARGET_ID,
    movementMode: "orbit",
    orbitDistanceMeters: 8_000,
    allowWeapons: true,
    keepLock: true,
    ...extra,
  });
}

test("an order carries the anchor fields through normalization", () => {
  const order = attackOrder({ movementAnchorID: ANCHOR_ID, movementAnchorRangeMeters: 500 });
  assert.equal(order.movementAnchorID, ANCHOR_ID);
  assert.equal(order.movementAnchorRangeMeters, 500);
  assert.equal(order.targetID, TARGET_ID, "the target is untouched");
  assert.equal(order.allowWeapons, true);
  assert.equal(order.keepLock, true);
});

test("an order with no anchor names none, and reads as it always did", () => {
  const order = attackOrder();
  assert.equal(order.movementAnchorID, 0);
  assert.equal(order.movementAnchorRangeMeters, 0);
  assert.equal(resolveMovementAnchorEntity(scene, hull, order), null);

  const directive = resolveMovementDirective(order, {});
  assert.equal(directive.movementMode, "orbit");
  assert.equal(directive.orbitDistanceMeters, 8_000);
});

test("a live anchor resolves, and turns movement into keep-at-range on it", () => {
  const order = attackOrder({ movementAnchorID: ANCHOR_ID, movementAnchorRangeMeters: 500 });
  const resolved = resolveMovementAnchorEntity(scene, hull, order);
  assert.equal(resolved, anchor, "movement answers to the anchor");

  const directive = resolveMovementAnchorDirective(
    order,
    resolveMovementDirective(order, {}),
  );
  assert.equal(directive.movementMode, "follow", "keep at range, not orbit");
  assert.equal(directive.followRangeMeters, 500);
});

test("an anchor that is gone leaves the order flying at its target", () => {
  const order = attackOrder({ movementAnchorID: 9_000_999, movementAnchorRangeMeters: 500 });
  assert.equal(
    resolveMovementAnchorEntity(scene, hull, order),
    null,
    "a dead commander is not something to hold station on",
  );
});

test("a hull cannot anchor on itself", () => {
  const order = attackOrder({ movementAnchorID: HULL_ID, movementAnchorRangeMeters: 500 });
  assert.equal(resolveMovementAnchorEntity(scene, hull, order), null);
});

test("only a ship is an anchor", () => {
  const wreckScene = makeScene([hull, { itemID: ANCHOR_ID, kind: "wreck" }]);
  const order = attackOrder({ movementAnchorID: ANCHOR_ID, movementAnchorRangeMeters: 500 });
  assert.equal(
    resolveMovementAnchorEntity(wreckScene, hull, order),
    null,
    "the commander's wreck is not the commander",
  );
});

test("a nonsense anchor range is clamped rather than trusted", () => {
  const order = attackOrder({ movementAnchorID: ANCHOR_ID, movementAnchorRangeMeters: -500 });
  assert.equal(order.movementAnchorRangeMeters, 0);

  const directive = resolveMovementAnchorDirective(
    order,
    resolveMovementDirective(order, {}),
  );
  assert.equal(directive.followRangeMeters, 0);
  assert.equal(directive.movementMode, "follow");
});
