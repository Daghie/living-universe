"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");

test("a nearly full home miner takes a fitting ore unit rather than retrying the first larger ore forever", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot: () => assert.fail("the fixture supplies its cycle snapshot") });
  const result = service.runOffGridMiningCycles({ snapshots: [{ family: "ore", moduleID: 1,
    durationMs: 1000, miningAmountM3: 10 }], elapsedMs: 1000, capacityM3: 18500, holdVolumeM3: 18499.8,
    random: () => 1, randomInt: () => 100,
    mineables: [
      { entityID: 1, yieldKind: "ore", yieldTypeID: 1224, unitVolume: 0.3, remainingQuantity: 100 },
      { entityID: 2, yieldKind: "ore", yieldTypeID: 1230, unitVolume: 0.1, remainingQuantity: 100 },
    ] });
  assert.equal(result.cyclesRun, 1);
  assert.deepEqual(result.allocations.map(row => [row.entityID, row.transferredQuantity]), [[2, 2]]);
  assert.equal(result.mineables[0].remainingQuantity, 100, "an ore unit that cannot fit is untouched");
});

test("a fractional remainder below one whole unit skips that target, matching native capacity arithmetic", () => {
  const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot: () => assert.fail("fixture snapshot") });
  const available = 33000 - (6874 * 0.35 + 101980 * 0.3);
  assert.ok(available < 0.1, "the native mixed hold leaves slightly less than one Veldspar unit");
  const mineables = [
    { entityID: 1, yieldKind: "ore", yieldTypeID: 1230, unitVolume: 0.1, remainingQuantity: 100 },
    { entityID: 2, yieldKind: "ore", yieldTypeID: 7, unitVolume: 0.05, remainingQuantity: 100 },
  ];
  const run = rocks => service.runOffGridMiningCycles({ snapshots: [{ family: "ore", moduleID: 1,
    durationMs: 1000, miningAmountM3: 10 }], elapsedMs: 1000, capacityM3: 33000,
    holdVolumeM3: 33000 - available, random: () => 1, randomInt: () => 100, mineables: rocks });
  assert.equal(run(mineables.slice(0, 1)).stopReason, "cargo");
  const result = run(mineables);
  assert.equal(result.cyclesRun, 1, "a smaller genuinely fitting unit must not be hidden behind a rounded-up target");
  assert.deepEqual(result.allocations.map(row => [row.entityID, row.transferredQuantity]), [[2, 1]]);
  assert.equal(result.mineables[0].remainingQuantity, 100);
});
