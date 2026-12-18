"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { observation, createRuntimeObservation } = require("../src/space/runtimeObservation");

test("observations work before boot without importing the engine", () => {
  assert.deepEqual(observation.listLoadedSolarSystemIDs(), []);
  assert.equal(observation.getLastRuntimeTickSummary(), null);
  assert.deepEqual(observation.getRecentRuntimeTickSummaries(), []);
  assert.deepEqual(observation.listSolarSystemTickSnapshots(), []);
  assert.equal(require.cache[require.resolve("../src/space/runtime")], undefined);
});

test("focused observation adapter filters private scenes and copies histories", () => {
  const publicScene = {
    systemID: 30000142, sceneKind: "solarSystem", getTimeDilation: () => 0.5,
    _recentTickWorkMs: [3, 5], _recentFactors: [1, 0.5],
  };
  const fake = {
    scenes: new Map([[1, publicScene], [2, { systemID: 42, sceneKind: "abyssal" }]]),
    listLoadedSolarSystemIDs: () => [30000142],
    getLastRuntimeTickSummary: () => ({ tickDurationMs: 5 }),
    getRecentRuntimeTickSummaries: (limit) => [{ requested: limit }],
  };
  const port = createRuntimeObservation(() => fake);
  assert.deepEqual(port.getLastRuntimeTickSummary(), { tickDurationMs: 5 });
  assert.deepEqual(port.getRecentRuntimeTickSummaries(7), [{ requested: 7 }]);
  const [snapshot] = port.listSolarSystemTickSnapshots();
  assert.equal(port.listSolarSystemTickSnapshots().length, 1);
  assert.equal(snapshot.timeDilation, 0.5);
  snapshot.recentTickWorkMs.push(99);
  snapshot.recentFactors.push(99);
  assert.deepEqual(publicScene._recentTickWorkMs, [3, 5]);
  assert.deepEqual(publicScene._recentFactors, [1, 0.5]);
});
