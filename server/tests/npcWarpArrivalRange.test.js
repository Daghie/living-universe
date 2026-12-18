"use strict";
// Bundle-17 integration (heavy help-call wings): a follow order may name where its warp lands (warpArrivalRangeMeters). Without it the
// warp lands beside the target as it always did; with it the hull lands that far off, on the side it came from. The live-scene
// version of this is livingCallHeavyWarpInWorld.test.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const npcOrders = require("../src/space/npc/npcOrders");
const npcBehaviorLoop = require("../src/space/npc/npcBehaviorLoop");
const { createNpcOrderDispatch } = require("../src/space/npc/npcOrderDispatch");

const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
const KM = 1000;
const order = extra => ({ type: "follow", targetID: 9, movementMode: "follow", followRangeMeters: 90 * KM, warpFollowRangeMeters: 250 * KM, ...extra });
const hull = { itemID: 7000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
const target = { itemID: 9, kind: "ship", position: { x: 400 * KM, y: 0, z: 0 } };
const apart = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

test("the order shape keeps warpArrivalRangeMeters and defaults it to 0", () => {
  assert.equal(npcOrders.normalizeOrder(order()).warpArrivalRangeMeters, 0);
  assert.equal(npcOrders.normalizeOrder(order({ warpArrivalRangeMeters: 90 * KM })).warpArrivalRangeMeters, 90 * KM);
  assert.equal(npcOrders.normalizeOrder(order({ warpArrivalRangeMeters: -5 })).warpArrivalRangeMeters, 0);
});

test("a warp-follow without an arrival range lands beside the target, as before", () => {
  const where = resolveManualFollowWarpDestination(hull, order(), target);
  assert.ok(apart(where, target.position) < 10 * KM, `landed ${Math.round(apart(where, target.position))} m off`);
});

test("a warp-follow with an arrival range lands that far off the target, on the side the hull comes from", () => {
  const where = resolveManualFollowWarpDestination(hull, order({ warpArrivalRangeMeters: 90 * KM }), target);
  assert.ok(Math.abs(apart(where, target.position) - 90 * KM) < 5 * KM, `landed ${Math.round(apart(where, target.position) / KM)} km off`);
  assert.ok(where.x < target.position.x, "short of the target, on the hull's side");
});

test("a hull already inside the warp-follow range does not warp, arrival range or not", () => {
  const near = { ...target, position: { x: 200 * KM, y: 0, z: 0 } };
  assert.equal(resolveManualFollowWarpDestination(hull, order({ warpArrivalRangeMeters: 90 * KM }), near), null);
});

test("the dispatch passes an arrival range only with a warp-follow range", () => {
  const issued = [];
  const dispatch = createNpcOrderDispatch({ npc: () => ({ getControllerByEntityID: () => null,
    issueManualOrder: (id, o) => { issued.push(o); return { success: true, orderID: `o${issued.length}` }; } }) });
  dispatch.followOne("a", 1, 9, 6000, 250 * KM);
  dispatch.followOne("a", 2, 9, 90 * KM, 250 * KM, 90 * KM);
  dispatch.followOne("a", 3, 9, 90 * KM, 0, 90 * KM);
  assert.equal("warpArrivalRangeMeters" in issued[0], false);
  assert.equal(issued[1].warpArrivalRangeMeters, 90 * KM);
  assert.equal("warpArrivalRangeMeters" in issued[2], false);
});
