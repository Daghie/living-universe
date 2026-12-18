"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHuntMovement, offset } = require("../src/space/npc/pirateHuntMovement");
const orders = require("../src/space/npc/pirateHuntOrders");

test("only two designated scouts in a four-ship gang search; backup waits for confirmed tackle", () => {
  orders.reset({ flights: {} }, null); orders.enable(true);
  const flight = { flightID: "gang", missionJourney: { stage: "holding" } };
  const hulls = [1, 2, 3, 4].map(itemID => ({ itemID, livingUniversePirate: true, livingUniverseFlightID: "gang" }));
  orders.set(flight, { mode: "stalking", scoutIDs: [1, 2] });
  assert.deepEqual(hulls.map(e => orders.get(e, 1).mode), ["stalking", "stalking", "staging", "staging"]);
  orders.set(flight, { mode: "committed", tackleIDs: [1, 2], attackReleased: false });
  assert.deepEqual(hulls.map(e => orders.get(e, 1).mode), ["committed", "committed", "staging", "staging"]);
  orders.set(flight, { mode: "committed", tackleIDs: [1, 2], attackReleased: true });
  assert.ok(hulls.every(e => orders.get(e, 1).mode === "committed"));
  orders.reset(null, null);
});

function fixture() {
  const prey = { itemID: 99, position: { x: 0, y: 0, z: 0 } };
  const entity = { position: { x: 100000, y: 0, z: 0 } }, controller = {}, warps = [];
  let visible = true, allowed = true;
  const movement = createPirateHuntMovement({ canSee: () => visible, pointRange: () => 7000,
    warp(_scene, _entity, _controller, point) { warps.push({ ...point }); return { success: allowed, handled: allowed }; } });
  const order = { role: "tackle", huntID: "hunt", targetID: 99 };
  // EveJS 261028: a warp order waits in the scene's movement queue until the next Destiny tick.
  const scene = { getEntityByID: () => prey, queuedWarp: false };
  scene.hasQueuedWarpOrder = () => scene.queuedWarp;
  return { entity, prey, controller, warps, order, scene, visible: value => { visible = value; },
    allowed: value => { allowed = value; },
    tick: (now, engaged = null) =>
      movement.committed(scene, entity, controller, order, now, engaged) };
}

test("a scout warps out once, returns to its sighting, then stays and fights", () => {
  const f = fixture(); assert.equal(f.tick(1), true);
  assert.equal(f.warps[0].x, 1000000);
  f.scene.queuedWarp = true; f.tick(2); assert.equal(f.warps.length, 1, "alignment must finish before issuing the return");
  f.scene.queuedWarp = false;
  f.entity.mode = "WARP"; f.tick(2); assert.equal(f.warps.length, 1);
  f.entity.mode = "STOP"; f.entity.position = f.warps[0]; f.visible(false);
  // Moving unseen prey must not silently update the return destination.
  f.prey.position.x = 50000;
  assert.equal(f.tick(10000), true); assert.equal(f.warps[1].x, 1000);
  f.entity.position = f.warps[1];
  for (let n = 0; n < 10; n++) assert.equal(f.tick(20000 + n), false);
  assert.equal(f.warps.length, 2);
});

test("a tackled scout fights instead of repeatedly attempting to leave", () => {
  const f = fixture(); f.allowed(false);
  assert.equal(f.tick(1), false);
  assert.equal(f.tick(2), false);
  assert.equal(f.warps.length, 1);
});

test("a scout already in point range starts fighting without a warp", () => {
  const f = fixture(); f.entity.position.x = 1000;
  assert.equal(f.tick(1), false); assert.equal(f.warps.length, 0);
});

test("response ships warp to the tackle report, then fight without repeating the warp", () => {
  const f = fixture(); f.order.role = "response"; f.visible(false);
  f.order.rendezvous = { position: { x: 1000000, y: 0, z: 0 }, observedAtMs: 1 };
  assert.equal(f.tick(1000), true);
  assert.deepEqual(f.warps[0], f.order.rendezvous.position);
  f.entity.position = f.warps[0]; assert.equal(f.tick(2000), false);
  f.entity.position.x = 0; assert.equal(f.tick(61002), false, "expired tackle reports cannot supply a warp");
});

// A WARP AWAY FROM A FIGHT IS A WARP AWAY FROM A FIGHT, WHATEVER IT IS FOR.
//
// Both legs below abandon whatever is shooting the hull right now: the tackle
// run flies a million kilometres past its mark, and the response leg goes back
// to the staging point. Neither knew there was anything on the grid to abandon,
// which is one of the ways a gang "warped off while I was shooting them".
test("a hull already fighting somebody else does not start a tackle run", () => {
  const f = fixture();
  const other = { itemID: 4_242 };
  assert.equal(f.tick(1, other), false, "no outbound leg while another fight is live");
  assert.equal(f.warps.length, 0);
  // The hunt's own mark is not "somebody else" -- closing on it is the job.
  assert.equal(f.tick(2, f.prey), true);
  assert.equal(f.warps[0].x, 1000000);
});

test("a response ship on a live grid stays instead of returning to the rendezvous", () => {
  const f = fixture(); f.order.role = "response"; f.visible(false);
  f.order.rendezvous = { position: { x: 1000000, y: 0, z: 0 }, observedAtMs: 1 };
  assert.equal(f.tick(1000, { itemID: 4_242 }), false);
  assert.equal(f.warps.length, 0);
  assert.equal(f.tick(1000), true, "and it still regroups once the grid is clear");
});

test("a public search lands exactly 100 km from its landmark", () => {
  const anchor = { x: 9e9, y: 3e8, z: -2e9 };
  const p = offset(anchor, { x: 0, y: 0, z: 0 }, 100000);
  assert.ok(Math.abs(Math.hypot(p.x - anchor.x, p.y - anchor.y, p.z - anchor.z) - 100000) < 0.001);
});
