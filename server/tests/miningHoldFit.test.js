"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { fitsHold, fittingEntries } = require("../src/_secondary/miningHoldFit");

// #334: a hull is done mining when no workable rock's unit fits what is left of its hold.
const rock = (id, unitVolume) => ({ entity: { itemID: id }, state: { unitVolume } });

test("a unit fits when the free room covers it, to the float", () => {
  assert.equal(fitsHold(0.1, 0.1), true);
  assert.equal(fitsHold(0.100000000004, 0.1), true);
  assert.equal(fitsHold(0.0999, 0.1), false);
  assert.equal(fitsHold(0.1, 0.15), false);
});

test("only rocks whose unit fits the free room are workable", () => {
  const rocks = [rock(1, 0.35), rock(2, 0.1), rock(3, 0.15)];
  assert.deepEqual(fittingEntries(0.1, rocks).map(row => row.entity.itemID), [2]);
  assert.deepEqual(fittingEntries(0.2, rocks).map(row => row.entity.itemID), [2, 3]);
  assert.deepEqual(fittingEntries(0.05, rocks), []);
});

test("a rock with no recorded unit volume is never ruled out", () => {
  assert.equal(fittingEntries(0, [{ entity: { itemID: 9 }, state: {} }, { entity: { itemID: 8 } }]).length, 2);
});
