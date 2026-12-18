"use strict";

require("./helpers/testEnv")();

// The CEO's direct orders to one op hull (playerCorporations/playerCorpCombatControl).
// An order replaces the hull's behaviour overrides, so it must carry the
// propulsion intent luFleetCore's pilot brain reads. Travel to a point is the
// engine's own targetless "align" order: a goto flies only for a hull that has
// a target, and a held hull with none is stopped by its idle think.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCombatControl } = require("../src/_secondary/playerCorporations/playerCorpCombatControl");

const HULL = 1001;
const MATE = 1002;
const FOE = 2001;

function setup() {
  const entities = new Map([
    [HULL, { itemID: HULL, kind: "ship", position: { x: 0, y: 0, z: 0 }, radius: 50 }],
    [MATE, { itemID: MATE, kind: "ship", position: { x: 30_000, y: 0, z: 0 }, radius: 50 }],
    [FOE, { itemID: FOE, kind: "ship", position: { x: 40_000, y: 0, z: 0 }, radius: 50 }],
  ]);
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  const controllers = new Map([[HULL, { manualOrder: null }]]);
  const posted = [];
  const overrides = [];
  const npc = {
    getControllerByEntityID: (id) => controllers.get(id) || null,
    setControllerAnchor: () => {},
    wakeNpcController: () => {},
    pauseNpcController: () => {},
    activateNpcController: () => {},
    clearManualOrder: () => {},
    issueManualOrder: (id, order) => {
      posted.push(order);
      controllers.get(id).manualOrder = order;
      return { success: true };
    },
    setBehaviorOverrides: (id, value) => overrides.push(value),
  };
  const control = createCombatControl({ npc, warp: () => ({ success: true }) });
  const state = {
    opID: "op", systemID: 1, anchor: null, fleet: null,
    held: new Map(),
    characterByEntity: new Map([[HULL, 1], [MATE, 2]]),
    squadByEntity: new Map(),
    foes: new Map([[FOE, {}]]),
  };
  const run = (request, nowMs = 1_000) => {
    const result = control.order(state, scene, [HULL], request, nowMs);
    control.tick(state, scene, nowMs);
    return result;
  };
  const last = () => overrides[overrides.length - 1];
  return { control, state, posted, overrides, run, last, entities, controllers };
}

const isUnit = (v) => Math.abs(Math.hypot(v.x, v.y, v.z) - 1) < 1e-9;

test("approach flies the engine's align order towards the standoff point, with no target", () => {
  const { run, posted, last } = setup();
  run({ order: "approach", targetID: MATE });
  const travel = posted[posted.length - 1];
  assert.equal(travel.type, "align");
  assert.ok(isUnit(travel.direction));
  assert.ok(travel.direction.x > 0.99);
  assert.equal(travel.targetID, undefined);
  assert.equal(travel.gotoPoint, undefined);
  // Nothing runs propulsion for an align: the brain counts it as non-combat.
  assert.equal(last().useChasePropulsion, false);
  assert.equal(last().movementMode, "hold");
});

test("move and align fly the engine's align order and ask for no propulsion", () => {
  const { run, posted, last } = setup();
  run({ order: "move", point: { x: 0, y: 90_000, z: 0 } });
  assert.equal(posted[posted.length - 1].type, "align");
  assert.deepEqual(posted[posted.length - 1].direction, { x: 0, y: 1, z: 0 });
  assert.equal(last().useChasePropulsion, false);
  run({ order: "align", targetID: MATE });
  const aligned = posted[posted.length - 1];
  assert.equal(aligned.type, "align");
  assert.deepEqual(aligned.direction, { x: 1, y: 0, z: 0 });
  // An align is never burnt towards a point 10,000 km out.
  assert.equal(last().useChasePropulsion, false);
});

test("a travelling hull is steered again only when its direction turns", () => {
  const { run, posted, control, state, entities, controllers } = setup();
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  run({ order: "move", point: { x: 100_000, y: 0, z: 0 } });
  const count = posted.length;
  // Flown a little off the line: under the engine's re-steer angle, no new order.
  entities.get(HULL).position = { x: 20_000, y: 500, z: 0 };
  control.tick(state, scene, 2_000);
  assert.equal(posted.length, count);
  // Pushed well off it: a new direction.
  entities.get(HULL).position = { x: 40_000, y: 20_000, z: 0 };
  control.tick(state, scene, 3_000);
  assert.equal(posted.length, count + 1);
  const turned = posted[posted.length - 1].direction;
  assert.ok(turned.y < 0 && isUnit(turned));
  // The engine ended the order (an align ends after a warp): it is sent again.
  controllers.get(HULL).manualOrder = null;
  control.tick(state, scene, 4_000);
  assert.equal(posted.length, count + 2);
  assert.deepEqual(posted[posted.length - 1], posted[posted.length - 2]);
});

test("approach stops the hull once it is at range", () => {
  const { run, posted, control, state, entities } = setup();
  run({ order: "approach", targetID: MATE, rangeMeters: 500 });
  assert.equal(posted[posted.length - 1].type, "align");
  entities.get(HULL).position = { x: 29_000, y: 0, z: 0 };
  control.tick(state, { getEntityByID: (id) => entities.get(id) || null }, 2_000);
  assert.equal(posted[posted.length - 1].type, "stop");
});

test("orbit keeps the chase flag and distances for its range; keep_range travels without it", () => {
  const { run, last } = setup();
  run({ order: "orbit", targetID: FOE, rangeMeters: 20_000 });
  assert.equal(last().useChasePropulsion, true);
  assert.equal(last().chasePropulsionActivateDistanceMeters, 30_000);
  assert.equal(last().chasePropulsionDeactivateDistanceMeters, 23_000);
  run({ order: "keep_range", targetID: MATE, rangeMeters: 15_000 });
  assert.equal(last().useChasePropulsion, false);
});

test("attack, tackle and follow-style orders carry the flag; follow uses its follow range", () => {
  const { run, last, posted } = setup();
  run({ order: "attack", targetID: FOE });
  assert.equal(last().useChasePropulsion, true);
  run({ order: "tackle", targetID: FOE, rangeMeters: 7_500 });
  assert.equal(last().chasePropulsionActivateDistanceMeters, 17_500);
  run({ order: "repair", targetID: MATE, rangeMeters: 5_000 });
  assert.equal(posted[posted.length - 1].movementMode, "follow");
  assert.equal(last().useChasePropulsion, true);
  assert.equal(last().chasePropulsionActivateDistanceMeters, 15_000);
});

test("Attack lets an ordinary short-range fit choose its engagement distance", () => {
  const { run, last, posted, controllers } = setup();
  controllers.get(HULL).behaviorProfile = { orbitDistanceMeters: 4_000 };
  run({ order: "attack", targetID: FOE });
  const attack = posted.at(-1);
  assert.equal(attack.targetID, FOE);
  assert.equal(attack.movementMode, "orbit");
  assert.equal(attack.orbitDistanceMeters, 0);
  assert.equal(attack.allowWeapons, true);
  assert.equal(last().useChasePropulsion, true);
});

test("Attack respects a doctrine with an authored engagement range", () => {
  const { run, posted, controllers } = setup();
  controllers.get(HULL).behaviorProfile = { orbitDistanceMeters: 4_000 };
  controllers.get(HULL).definitionSnapshot = { loadout: { governance: { engagementRangeMeters: 20_000 } } };
  run({ order: "attack", targetID: FOE });
  assert.equal(posted.at(-1).orbitDistanceMeters, 16_000);
});

test("stop and hold ask for no propulsion", () => {
  const { run, last } = setup();
  run({ order: "orbit", targetID: FOE, rangeMeters: 5_000 });
  assert.equal(last().useChasePropulsion, true);
  run({ order: "stop" });
  assert.equal(last().useChasePropulsion, false);
  run({ order: "attack", targetID: FOE });
  assert.equal(last().useChasePropulsion, true);
  run({ order: "hold" });
  assert.equal(last().useChasePropulsion, false);
});

test("hold with a foe in range attacks without propulsion", () => {
  const { run, posted, last, entities } = setup();
  // No profile on the fake controller: fight range is 5,000 m, hold looks 1.25x that far.
  entities.get(FOE).position = { x: 6_250, y: 0, z: 0 };
  run({ order: "hold" });
  const attack = posted[posted.length - 1];
  assert.equal(attack.type, "attack");
  assert.equal(attack.movementMode, "hold");
  assert.equal(last().useChasePropulsion, false);
});

test("overrides that did not change are not rewritten", () => {
  const { run, posted, overrides } = setup();
  run({ order: "move", point: { x: 90_000, y: 0, z: 0 } });
  const written = overrides.length;
  const orders = posted.length;
  run({ order: "move", point: { x: 0, y: 95_000, z: 0 } });
  assert.ok(posted.length > orders);
  assert.equal(overrides.length, written);
});

test("rejoin flies the engine's align order towards the op's anchor", () => {
  const { run, posted, state } = setup();
  state.anchor = { position: { x: 50_000, y: 0, z: 0 } };
  run({ order: "stop" });
  run({ order: "resume" });
  const travel = posted[posted.length - 1];
  assert.equal(travel.type, "align");
  assert.deepEqual(travel.direction, { x: 1, y: 0, z: 0 });
});

test("an orbit ordered at range 0 chases by the hull profile's distance", () => {
  const { run, last, controllers } = setup();
  controllers.get(HULL).behaviorProfile = { orbitDistanceMeters: 30_000 };
  run({ order: "orbit", targetID: FOE, rangeMeters: 0 });
  assert.equal(last().chasePropulsionActivateDistanceMeters, 40_000);
  assert.equal(last().chasePropulsionDeactivateDistanceMeters, 33_000);
});

test("a queued order promoted after a move brings its own propulsion intent", () => {
  const { run, last, posted, control, state, entities } = setup();
  run({ order: "move", point: { x: 500_000, y: 0, z: 0 } });
  assert.equal(last().useChasePropulsion, false);
  run({ order: "attack", targetID: FOE, queue: true });
  assert.equal(state.held.get(HULL).queue.length, 1);
  // Arrived: the queued attack is promoted and posted, and propulsion comes on.
  entities.get(HULL).position = { x: 500_000, y: 0, z: 0 };
  control.tick(state, { getEntityByID: (id) => entities.get(id) || null }, 2_000);
  control.tick(state, { getEntityByID: (id) => entities.get(id) || null }, 3_000);
  assert.equal(posted[posted.length - 1].type, "attack");
  assert.equal(last().useChasePropulsion, true);
});

for (const travelling of [false, true]) {
  test(`individual command queue stays bounded while ${travelling ? "warping" : "moving"}`, () => {
    const { run, state, entities, control } = setup();
    entities.get(MATE).position = { x: 500_000, y: 0, z: 0 };
    run(travelling ? { order: "warp", targetID: MATE }
      : { order: "move", point: { x: 500_000, y: 0, z: 0 } });
    const held = state.held.get(HULL);
    if (travelling) {
      assert.ok(held.warp, "the actual command owner accepted the warp");
      entities.get(HULL).mode = "WARP";
    }
    for (let n = 0; n < 8; n += 1) {
      const accepted = run({ order: "move", point: { x: 600_000 + n * 10_000, y: 0, z: 0 }, queue: true });
      assert.deepEqual(accepted.applied, [HULL]);
    }
    const before = structuredClone(held.queue);
    const refused = run({ order: "move", point: { x: 999_000, y: 0, z: 0 }, queue: true });
    assert.deepEqual(refused.applied, []);
    assert.deepEqual(refused.skipped, [{ entityID: HULL, why: "queue_full" }]);
    assert.deepEqual(held.queue, before, "refusal does not append or replace pending orders");
    if (travelling) {
      entities.get(HULL).mode = "STOP";
      entities.get(HULL).position = { ...held.warp.point };
    } else entities.get(HULL).position = { x: 500_000, y: 0, z: 0 };
    control.tick(state, { getEntityByID: id => entities.get(id) || null }, 4_000);
    assert.equal(held.order.point.x, 600_000, "landing or arrival promotes the oldest accepted order");
    assert.equal(held.queue.length, 7);
  });
}
