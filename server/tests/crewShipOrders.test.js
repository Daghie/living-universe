"use strict";

// Per-hull orders for a hired mining crew: who an order reaches, what the fleet
// tick does with it, and when it lapses. crewShipOrders keeps no state of its own;
// every order lives on the fleet record, so the tests build one by hand.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  SHIP_ORDER_KINDS,
  clearShipOrders,
  describeShipOrder,
  dropShipOrder,
  getShipOrder,
  hasShipOrders,
  normalizeShipOrder,
  runShipOrder,
  setShipOrders,
} = require(path.join(__dirname, "..", "src", "services", "mining", "crewShipOrders"));

// Two laser hulls (1, 2), a hull with no lasers (3) and a hauler (9). The hauler is
// also listed among the miners, the way the fleet record lists every crew hull.
function fleet(extra = {}) {
  return {
    fleetID: 4,
    minerEntityIDs: [1, 2, 3, 9],
    miningWorkerEntityIDs: [1, 2],
    haulerEntityIDs: [9],
    ...extra,
  };
}

const POINT = { x: 1000, y: 0, z: -2000 };

test("an order reaches the hulls that can take it and reports the rest as skipped", () => {
  const record = fleet();
  const result = setShipOrders(record, [1, 2, 9], { kind: "move", point: POINT }, 5000);
  assert.equal(result.success, true);
  assert.deepEqual(result.data, { kind: "move", entityIDs: [1, 2], skippedIDs: [9] });
  assert.deepEqual(getShipOrder(record, 1), {
    kind: "move", point: POINT, issuedAtMs: 5000, applied: false, attempts: 0,
  });
  assert.equal(getShipOrder(record, 9), null, "the hauler keeps running its own deliveries");
  assert.equal(hasShipOrders(record), true);
});

test("duplicate and junk ids collapse before the order is read", () => {
  const record = fleet();
  const result = setShipOrders(record, ["1", 1, 0, -4, "x", 2.9], { kind: "stop" });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.entityIDs, [1, 2]);
  assert.equal(setShipOrders(record, [], { kind: "stop" }).errorMsg, "NO_SHIPS");
  assert.equal(setShipOrders(record, "1", { kind: "stop" }).errorMsg, "NO_SHIPS");
  assert.equal(setShipOrders(null, [1], { kind: "stop" }).errorMsg, "FLEET_NOT_FOUND");
});

test("an on-grid crew's hauler takes movement orders and resume, never mine or unload", () => {
  const record = fleet({ onGridSupport: true });
  const moved = setShipOrders(record, [1, 9], { kind: "move", point: POINT });
  assert.deepEqual(moved.data.entityIDs, [1, 9]);
  assert.deepEqual(moved.data.skippedIDs, []);
  assert.equal(getShipOrder(record, 9).kind, "move");
  const stopped = setShipOrders(record, [9], { kind: "stop" });
  assert.deepEqual(stopped.data.entityIDs, [9]);
  const resumed = setShipOrders(record, [9], { kind: "resume" });
  assert.deepEqual(resumed.data, { kind: "resume", entityIDs: [9], skippedIDs: [] });
  assert.equal(getShipOrder(record, 9), null);
  const mined = setShipOrders(record, [1, 9], { kind: "mine", targetID: 50 });
  assert.deepEqual(mined.data.skippedIDs, [9], "a hauler has no lasers");
  assert.equal(setShipOrders(record, [9], { kind: "unload" }).errorMsg, "HAULER_RUNS_ITSELF",
    "a hauler's hold is the crew's delivery, not a jetcan");
});

test("an order that only haulers could take is refused", () => {
  const record = fleet();
  const result = setShipOrders(record, [9], { kind: "stop" });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "HAULER_RUNS_ITSELF");
  assert.equal(result.entityID, 9);
  assert.equal(hasShipOrders(record), false);
});

test("a hull outside the crew refuses the whole order", () => {
  const record = fleet();
  const result = setShipOrders(record, [1, 77], { kind: "stop" });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "NOT_IN_CREW");
  assert.equal(result.entityID, 77);
  assert.equal(getShipOrder(record, 1), null, "nothing was ordered");
});

test("a mine order skips hulls without lasers and is refused when none has any", () => {
  const record = fleet();
  const mixed = setShipOrders(record, [1, 3, 9], { kind: "mine", targetID: 50 });
  assert.equal(mixed.success, true);
  assert.deepEqual(mixed.data.entityIDs, [1]);
  assert.deepEqual(mixed.data.skippedIDs, [3, 9], "the laserless hull and the hauler are both reported");
  assert.equal(getShipOrder(record, 3), null);
  assert.equal(getShipOrder(record, 1).targetID, 50);

  const none = setShipOrders(record, [3], { kind: "mine", targetID: 50 });
  assert.equal(none.success, false);
  assert.equal(none.errorMsg, "NO_MINING_LASERS");
  assert.equal(getShipOrder(record, 3), null);
});

test("without a worker list every crew hull counts as a miner", () => {
  const record = { minerEntityIDs: [1, 3] };
  const result = setShipOrders(record, [1, 3], { kind: "mine", targetID: 50 });
  assert.deepEqual(result.data.entityIDs, [1, 3]);
});

test("a hull cannot approach or orbit itself", () => {
  const record = fleet();
  const mixed = setShipOrders(record, [1, 2], { kind: "approach", targetID: 2 });
  assert.equal(mixed.success, true);
  assert.deepEqual(mixed.data.entityIDs, [1]);
  assert.deepEqual(mixed.data.skippedIDs, [2], "the target itself is filtered, and reported");
  assert.equal(getShipOrder(record, 2), null);

  const alone = setShipOrders(record, [2], { kind: "orbit", targetID: 2 });
  assert.equal(alone.success, false);
  assert.equal(alone.errorMsg, "SHIP_ORDER_TARGETS_ITSELF");
});

test("resume hands hulls back to the crew and leaves the others' orders alone", () => {
  const record = fleet();
  setShipOrders(record, [1, 2], { kind: "stop" });
  const result = setShipOrders(record, [1, 9], { kind: "resume" });
  assert.equal(result.success, true);
  assert.deepEqual(result.data, { kind: "resume", entityIDs: [1], skippedIDs: [9] });
  assert.equal(getShipOrder(record, 1), null);
  assert.equal(getShipOrder(record, 2).kind, "stop");
  // Resume needs no further fields, but still refuses a stranger.
  assert.equal(setShipOrders(record, [77], { kind: "resume" }).errorMsg, "NOT_IN_CREW");
});

test("a new order replaces the hull's old one with fresh progress", () => {
  const record = fleet();
  setShipOrders(record, [1], { kind: "move", point: POINT }, 1000);
  getShipOrder(record, 1).applied = true;
  getShipOrder(record, 1).attempts = 3;
  setShipOrders(record, [1], { kind: "orbit", targetID: 50 }, 2000);
  const order = getShipOrder(record, 1);
  assert.equal(order.kind, "orbit");
  assert.equal(order.applied, false);
  assert.equal(order.attempts, 0);
  assert.equal(order.issuedAtMs, 2000);
});

test("bad orders say what is wrong with them", () => {
  const record = fleet();
  assert.equal(setShipOrders(record, [1], { kind: "dance" }).errorMsg, "UNKNOWN_SHIP_ORDER");
  assert.equal(setShipOrders(record, [1], {}).errorMsg, "UNKNOWN_SHIP_ORDER");
  assert.equal(setShipOrders(record, [1], null).errorMsg, "UNKNOWN_SHIP_ORDER");
  for (const kind of ["mine", "approach", "orbit"]) {
    assert.equal(setShipOrders(record, [1], { kind }).errorMsg, "SHIP_ORDER_NEEDS_TARGET", kind);
    assert.equal(setShipOrders(record, [1], { kind, targetID: "abc" }).errorMsg, "SHIP_ORDER_NEEDS_TARGET", kind);
  }
  assert.equal(setShipOrders(record, [1], { kind: "move" }).errorMsg, "SHIP_ORDER_NEEDS_POINT");
  assert.equal(setShipOrders(record, [1], { kind: "move", point: { x: 1, y: 2 } }).errorMsg,
    "SHIP_ORDER_NEEDS_POINT", "a point without z is not a point");
  assert.equal(setShipOrders(record, [1], { kind: "move", point: { x: NaN, y: 0, z: 0 } }).errorMsg,
    "SHIP_ORDER_NEEDS_POINT");
  assert.equal(hasShipOrders(record), false, "a refused order leaves no order behind");
});

test("normalizeShipOrder keeps only what the kind uses and bounds the range", () => {
  assert.deepEqual(SHIP_ORDER_KINDS, ["mine", "move", "approach", "orbit", "stop", "unload"]);
  assert.deepEqual(normalizeShipOrder({ kind: "STOP", targetID: 5, point: POINT }), { kind: "stop" });
  assert.deepEqual(normalizeShipOrder({ kind: "approach", targetID: 5 }),
    { kind: "approach", targetID: 5, rangeMeters: 1500 });
  assert.deepEqual(normalizeShipOrder({ kind: "orbit", targetID: 5 }),
    { kind: "orbit", targetID: 5, rangeMeters: 5000 });
  assert.equal(normalizeShipOrder({ kind: "orbit", targetID: 5, rangeMeters: 12000 }).rangeMeters, 12000);
  assert.equal(normalizeShipOrder({ kind: "orbit", targetID: 5, rangeMeters: 9e9 }).rangeMeters, 50000);
  assert.equal(normalizeShipOrder({ kind: "orbit", targetID: 5, rangeMeters: -3 }).rangeMeters, 5000);
  assert.deepEqual(normalizeShipOrder({ kind: "move", point: { x: "1", y: "2", z: "3" } }).point,
    { x: 1, y: 2, z: 3 }, "a point is read as numbers");
});

// A scene that records what it is asked and answers from a script. A command it
// accepts sets the hull's mode and target, as the real scene does.
function fakeScene(extra = {}) {
  const calls = [];
  // A Map is shared, so a test can remove an entity after the scene was built.
  const entities = extra.entities instanceof Map ? extra.entities : new Map(extra.entities || []);
  const answer = (entity, result, mode, targetID = null) => {
    const value = result === undefined ? true : result;
    if (value !== false) {
      entity.mode = mode;
      entity.targetEntityID = targetID;
    }
    return value;
  };
  const scene = {
    calls,
    getEntityByID: (id) => entities.get(id) || null,
    gotoDynamicEntityPoint: (entity, point, options) => {
      calls.push(["goto", entity.itemID, point, options]);
      return answer(entity, extra.gotoResult, "GOTO");
    },
    stopShipEntity: (entity) => {
      calls.push(["stop", entity.itemID]);
      return answer(entity, extra.stopResult, "STOP");
    },
    followShipEntity: (entity, targetID, range, options) => {
      calls.push(["follow", entity.itemID, targetID, range, options]);
      return answer(entity, extra.followResult, "FOLLOW", targetID);
    },
    orbitShipEntity: (entity, targetID, range, options) => {
      calls.push(["orbit", entity.itemID, targetID, range, options]);
      return answer(entity, extra.orbitResult, "ORBIT", targetID);
    },
  };
  return scene;
}

function ordersFor(order, nowMs = 0) {
  const record = fleet();
  const result = setShipOrders(record, [1], order, nowMs);
  assert.equal(result.success, true, JSON.stringify(result));
  return { record, order: getShipOrder(record, 1) };
}

test("a move order is sent once, then the hull is left alone without resending", () => {
  const scene = fakeScene();
  const { record, order } = ordersFor({ kind: "move", point: POINT });
  const lasers = [];
  const ops = { stopLasers: (entity) => lasers.push(entity.itemID) };
  const hull = { itemID: 1 };
  assert.equal(runShipOrder(scene, record, hull, order, ops), true);
  assert.equal(runShipOrder(scene, record, hull, order, ops), true);
  assert.equal(runShipOrder(scene, record, hull, order, ops), true);
  assert.equal(scene.calls.length, 1, "the destination is sent once");
  assert.deepEqual(scene.calls[0].slice(0, 3), ["goto", 1, POINT]);
  assert.equal(scene.calls[0][3].commandSource, "luCommandShipOrder");
  assert.deepEqual(lasers, [1], "the lasers go off with the first command only");
  assert.equal(order.applied, true);
  assert.equal(getShipOrder(record, 1), order, "a move order lasts until another is given");
});

test("a stop order stops the hull once", () => {
  const scene = fakeScene();
  const { record, order } = ordersFor({ kind: "stop" });
  const hull = { itemID: 1 };
  assert.equal(runShipOrder(scene, record, hull, order), true);
  assert.equal(runShipOrder(scene, record, hull, order), true);
  assert.deepEqual(scene.calls, [["stop", 1]]);
});

test("a stop order counts as sent unless the scene says false", () => {
  // stopShipEntity may return undefined; only an explicit false is a refusal.
  const scene = fakeScene({ stopResult: undefined });
  scene.stopShipEntity = (entity) => { scene.calls.push(["stop", entity.itemID]); entity.mode = "STOP"; };
  const { record, order } = ordersFor({ kind: "stop" });
  const hull = { itemID: 1 };
  assert.equal(runShipOrder(scene, record, hull, order), true);
  assert.equal(order.applied, true);
  runShipOrder(scene, record, hull, order);
  assert.equal(scene.calls.length, 1);
});

test("approach and orbit go to the scene with their range and a target that exists", () => {
  const target = { itemID: 50 };
  const scene = fakeScene({ entities: [[50, target]] });
  const approach = ordersFor({ kind: "approach", targetID: 50 });
  const approacher = { itemID: 1 };
  const orbiter = { itemID: 1 };
  assert.equal(runShipOrder(scene, approach.record, approacher, approach.order), true);
  const orbit = ordersFor({ kind: "orbit", targetID: 50, rangeMeters: 7000 });
  assert.equal(runShipOrder(scene, orbit.record, orbiter, orbit.order), true);
  assert.equal(scene.calls.length, 2);
  assert.deepEqual(scene.calls[0].slice(0, 4), ["follow", 1, 50, 1500]);
  assert.deepEqual(scene.calls[0][4], { queueHistorySafeContract: true, suppressFreshAcquireReplay: true });
  assert.deepEqual(scene.calls[1].slice(0, 4), ["orbit", 1, 50, 7000]);
  runShipOrder(scene, approach.record, approacher, approach.order);
  runShipOrder(scene, orbit.record, orbiter, orbit.order);
  assert.equal(scene.calls.length, 2, "neither is sent again");
});

// A woken NPC controller's idle think stops a hull, which is how a crew hull sent
// across its grid used to halt 150 m out (live, 2026-10-20).
test("a hull stopped behind its order's back is sent again; one that arrived is not", () => {
  const scene = fakeScene();
  const { record, order } = ordersFor({ kind: "move", point: POINT });
  const hull = { itemID: 1, position: { x: 0, y: 0, z: 0 } };
  runShipOrder(scene, record, hull, order);
  hull.mode = "STOP";
  assert.equal(runShipOrder(scene, record, hull, order), true);
  assert.equal(scene.calls.filter((call) => call[0] === "goto").length, 2, "the goto goes out again");
  hull.mode = "STOP";
  hull.position = { x: POINT.x + 500, y: POINT.y, z: POINT.z };
  runShipOrder(scene, record, hull, order);
  assert.equal(scene.calls.filter((call) => call[0] === "goto").length, 2, "a hull at its mark stays there");

  const target = { itemID: 50 };
  const orbitScene = fakeScene({ entities: [[50, target]] });
  const orbit = ordersFor({ kind: "orbit", targetID: 50 });
  const orbiter = { itemID: 1 };
  runShipOrder(orbitScene, orbit.record, orbiter, orbit.order);
  orbiter.mode = "FOLLOW";
  runShipOrder(orbitScene, orbit.record, orbiter, orbit.order);
  assert.equal(orbitScene.calls.length, 2, "an orbit that became something else is sent again");
});

test("the hull's controller is held asleep on every think the order drives it", () => {
  const scene = fakeScene();
  const held = [];
  const { record, order } = ordersFor({ kind: "move", point: POINT });
  const hull = { itemID: 1 };
  const ops = { holdController: (entity) => held.push(entity.itemID) };
  runShipOrder(scene, record, hull, order, ops);
  runShipOrder(scene, record, hull, order, ops);
  assert.deepEqual(held, [1, 1]);
  const unload = ordersFor({ kind: "unload" });
  runShipOrder(scene, unload.record, hull, unload.order, ops);
  assert.deepEqual(held, [1, 1], "an unload hands the hull straight back, controller and all");
});

test("an approach or orbit whose target is gone is dropped and the crew takes the hull back", () => {
  const scene = fakeScene();
  for (const kind of ["approach", "orbit"]) {
    const { record, order } = ordersFor({ kind, targetID: 50 });
    assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), false, kind);
    assert.equal(getShipOrder(record, 1), null, kind);
    assert.equal(hasShipOrders(record), false, kind);
  }
  assert.deepEqual(scene.calls, [], "nothing was sent at a missing target");
});

test("a target that vanishes after the order was applied still ends it", () => {
  const entities = new Map([[50, { itemID: 50 }]]);
  const scene = fakeScene({ entities });
  const { record, order } = ordersFor({ kind: "orbit", targetID: 50 });
  assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), true);
  entities.delete(50);
  assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), false);
  assert.equal(getShipOrder(record, 1), null);
});

test("an unload order empties the hold once, drops itself and hands the hull back", () => {
  const scene = fakeScene();
  const { record, order } = ordersFor({ kind: "unload" });
  const unloaded = [];
  const result = runShipOrder(scene, record, { itemID: 1 }, order, { unload: (entity) => unloaded.push(entity.itemID) });
  assert.equal(result, false, "the crew carries on with the hull this tick");
  assert.deepEqual(unloaded, [1]);
  assert.equal(getShipOrder(record, 1), null);
  assert.deepEqual(scene.calls, [], "unloading moves nothing");
  // Without an unload operation it still drops rather than waiting forever.
  const again = ordersFor({ kind: "unload" });
  assert.equal(runShipOrder(scene, again.record, { itemID: 1 }, again.order), false);
  assert.equal(getShipOrder(again.record, 1), null);
});

test("a move the scene keeps refusing is dropped on the fifth attempt", () => {
  const scene = fakeScene({ gotoResult: false });
  const { record, order } = ordersFor({ kind: "move", point: POINT });
  const hull = { itemID: 1 };
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal(runShipOrder(scene, record, hull, order), true, `attempt ${attempt} still drives the hull`);
    assert.equal(order.attempts, attempt);
    assert.equal(order.applied, false);
  }
  assert.equal(getShipOrder(record, 1), order);
  assert.equal(runShipOrder(scene, record, hull, order), false, "the fifth refusal gives the hull back");
  assert.equal(getShipOrder(record, 1), null);
  assert.equal(scene.calls.length, 5, "each attempt asked the scene again");
});

test("a refusal that clears before the limit still lands the order", () => {
  let accept = false;
  const scene = fakeScene();
  scene.gotoDynamicEntityPoint = () => accept;
  const { record, order } = ordersFor({ kind: "move", point: POINT });
  assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), true);
  assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), true);
  accept = true;
  assert.equal(runShipOrder(scene, record, { itemID: 1 }, order), true);
  assert.equal(order.applied, true);
  assert.equal(order.attempts, 2);
});

test("runShipOrder does nothing without a scene, a hull or an order", () => {
  const { record, order } = ordersFor({ kind: "stop" });
  assert.equal(runShipOrder(null, record, { itemID: 1 }, order), false);
  assert.equal(runShipOrder(fakeScene(), record, null, order), false);
  assert.equal(runShipOrder(fakeScene(), record, { itemID: 1 }, null), false);
  assert.equal(getShipOrder(record, 1), order);
});

test("describeShipOrder shows what the grid view needs, as a copy", () => {
  const record = fleet();
  assert.equal(describeShipOrder(record, 1), null, "no order while the crew drives the hull");
  setShipOrders(record, [1], { kind: "move", point: POINT });
  setShipOrders(record, [2], { kind: "orbit", targetID: 50, rangeMeters: 8000 });
  assert.deepEqual(describeShipOrder(record, 1), { kind: "move", sent: false, attempts: 0, point: POINT });
  assert.deepEqual(describeShipOrder(record, 2),
    { kind: "orbit", sent: false, attempts: 0, targetID: 50, rangeMeters: 8000 });
  const view = describeShipOrder(record, 1);
  view.point.x = 99999;
  assert.equal(getShipOrder(record, 1).point.x, POINT.x, "the view's point is a copy");
  assert.equal(describeShipOrder(null, 1), null);
});

test("describeShipOrder says whether the movement went out and how often the scene refused it", () => {
  const record = fleet();
  setShipOrders(record, [1], { kind: "move", point: POINT });
  const refusing = fakeScene({ gotoResult: false });
  runShipOrder(refusing, record, { itemID: 1 }, getShipOrder(record, 1));
  runShipOrder(refusing, record, { itemID: 1 }, getShipOrder(record, 1));
  assert.deepEqual([describeShipOrder(record, 1).sent, describeShipOrder(record, 1).attempts], [false, 2]);
  runShipOrder(fakeScene(), record, { itemID: 1 }, getShipOrder(record, 1));
  assert.deepEqual([describeShipOrder(record, 1).sent, describeShipOrder(record, 1).attempts], [true, 2]);
});

test("dropShipOrder and clearShipOrders end orders; the book empties", () => {
  const record = fleet();
  setShipOrders(record, [1, 2], { kind: "stop" });
  dropShipOrder(record, 1);
  assert.equal(getShipOrder(record, 1), null);
  assert.equal(hasShipOrders(record), true);
  clearShipOrders(record);
  assert.equal(hasShipOrders(record), false);
  assert.equal(getShipOrder(record, 2), null);
  // Safe on a record that never held an order, and on nothing at all.
  assert.doesNotThrow(() => {
    clearShipOrders(fleet());
    clearShipOrders(null);
    dropShipOrder(fleet(), 1);
    dropShipOrder(null, 1);
  });
  assert.equal(hasShipOrders(null), false);
  assert.equal(hasShipOrders({}), false);
});
