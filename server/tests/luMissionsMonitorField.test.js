"use strict";

// b26 P3 proof rows R2/R4: the LU Monitor's /universe answer carries the LU missions counters
// (framework + shortage-delivery stats), and null when the service is off.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const monitor = require("../src/_secondary/luMonitor/server");
const { collectUniverse, invalidateUniverseCache } = monitor.__testing;

function seams(luMissions) {
  return {
    config: {},
    luMissions,
    livingUniverse: { getStatus: () => ({ enabled: true, populationTarget: 10, actorCount: 10 }) },
  };
}

test("/universe carries luMissions stats while the framework runs, null while it is off", () => {
  invalidateUniverseCache();
  const stats = { installed: true, offers: 2, generators: { shortageDelivery: { boardRows: 3, settled: 1, escrowISK: 50 } } };
  const on = collectUniverse(seams({ shared: () => ({ stats: () => stats }) }), 1_000);
  assert.deepEqual(on.luMissions, stats);
  invalidateUniverseCache();
  assert.equal(collectUniverse(seams({ shared: () => null }), 2_000).luMissions, null);
  invalidateUniverseCache();
  assert.equal(collectUniverse(seams(null), 3_000).luMissions, null, "module absent");
});
