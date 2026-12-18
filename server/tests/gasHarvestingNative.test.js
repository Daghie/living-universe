"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { releaseGasNativeWork } = require("../src/_secondary/gasHarvestingNative");

test("gas departure releases work effects and cloud locks while retaining hostile combat", () => {
  const entity = { activeModuleEffects: new Map([[1, { moduleID: 1, miningEffect: true, targetID: 10 }],
    [2, { moduleID: 2, commandBurstEffect: true }], [3, { moduleID: 3, offensive: true, targetID: 20 }]]) };
  const locks = new Set([10, 20]), pending = new Set([11, 21]), stopped = [];
  const flight = { gasExpedition: { site: { entityIDs: [10, 11] } } };
  const scene = { getTargetsForEntity: () => [...locks], removeLockedTarget: (_entity, id) => locks.delete(id),
    getSortedPendingTargetLocks: () => [...pending].map(targetID => ({ targetID })),
    cancelPendingTargetLock: (_entity, id) => pending.delete(id) };
  const port = { deactivateGenericModule(_entity, id, options) {
    assert.equal(options.deferUntilCycle, false); stopped.push(id); entity.activeModuleEffects.delete(id);
  } };
  releaseGasNativeWork(flight, { scene, entities: [entity], port, isMiningEffect: effect => effect.miningEffect === true });
  assert.deepEqual(stopped, [1, 2]); assert.deepEqual([...locks], [20]); assert.deepEqual([...pending], [21]);
  assert.deepEqual([...entity.activeModuleEffects.keys()], [3]);
  releaseGasNativeWork(flight, { scene, entities: [entity], port, isMiningEffect: effect => effect.miningEffect === true });
  assert.deepEqual(stopped, [1, 2], "replaying departure does not stop unrelated combat");
});
