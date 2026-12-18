"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiTargets } = require("../src/_secondary/playerCorporations/pi/piTargets");
const fakes = require("./helpers/playerCorp/piFakes");

const { P0, P1, P2, P3, P4 } = fakes;

function targets() {
  const eveJs = createPiEveJs({
    planetRuntimeStore: fakes.fakePlanetRuntimeStore().store,
    planetStaticData: fakes.fakePlanetStaticData(),
    referenceData: fakes.fakeReferenceData(),
  });
  return createPiTargets({ eveJs });
}

test("P4 and P3 demand walks down the schematics to P2 and P1; P2 and P1 stop", () => {
  const { expand } = targets();
  // 2 Broadcast Nodes: 1 per cycle, 6 Robotics + 6 helpers each = 12 + 12.
  // 12 Robotics: 3 per cycle, 4 cycles = 40 Mechanical Parts + 40 Consumer Electronics.
  const walked = expand({ [P4.BROADCAST_NODE]: 2 });
  assert.deepEqual(walked, {
    [P4.BROADCAST_NODE]: 2,
    [P3.ROBOTICS]: 12,
    [P3.CONSTRUCTION_BLOCKS_HELPER]: 12,
    [P2.MECHANICAL_PARTS]: 40,
    [P2.CONSUMER_ELECTRONICS]: 40,
  });
  // A P2 is made on an extraction planet from its own P0: its P1 inputs are not demand.
  assert.deepEqual(expand({ [P2.MECHANICAL_PARTS]: 10 }), { [P2.MECHANICAL_PARTS]: 10 });
  assert.deepEqual(expand({ [P1.WATER]: 7 }), { [P1.WATER]: 7 });
  // Direct and derived demand for one good add up; junk is ignored.
  assert.equal(expand({ [P3.ROBOTICS]: 3, [P4.BROADCAST_NODE]: 1 })[P3.ROBOTICS], 9);
  assert.deepEqual(expand({ 0: 5, [P1.WATER]: -1, [P1.REACTIVE_METALS]: "x" }), {});
});

test("target = plan demand + weeks of what the pilots make, surplus kept even with no demand", () => {
  const { targetsFor } = targets();
  const rows = targetsFor({
    demand: { [P1.WATER]: 100 },
    perWeek: { [P1.WATER]: 50, [P1.REACTIVE_METALS]: 30.2, [P0.BASE_METALS]: 0 },
    weeks: 2,
    have: { [P1.WATER]: 40, [P1.REACTIVE_METALS]: 500 },
  });
  assert.deepEqual(rows, [
    { typeID: P1.REACTIVE_METALS, tier: 1, demand: 0, surplus: 61, target: 61, have: 500, short: 0 },
    { typeID: P1.WATER, tier: 1, demand: 100, surplus: 100, target: 200, have: 40, short: 160 },
  ]);
  // No surplus weeks: only what the plans need.
  const bare = targetsFor({ demand: { [P1.WATER]: 100 }, perWeek: { [P1.WATER]: 50 }, weeks: 0 });
  assert.deepEqual(bare.map((row) => [row.typeID, row.target]), [[P1.WATER, 100]]);
  assert.deepEqual(targetsFor({}), []);
});

test("P4 demand becomes targets for its P3 and P2 inputs, highest tier first", () => {
  const { targetsFor } = targets();
  const rows = targetsFor({ demand: { [P4.BROADCAST_NODE]: 1 }, perWeek: {}, weeks: 2 });
  assert.deepEqual(rows.map((row) => [row.typeID, row.tier, row.target]), [
    [P4.BROADCAST_NODE, 4, 1],
    [P3.ROBOTICS, 3, 6],
    [P3.CONSTRUCTION_BLOCKS_HELPER, 3, 6],
    [P2.MECHANICAL_PARTS, 2, 20],
    [P2.CONSUMER_ELECTRONICS, 2, 20],
  ]);
});
