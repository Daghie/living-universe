"use strict";

// #511 diagnostics: the Living Universe runtime reports its off-grid fit snapshot
// cache's counters for the runtime-performance row, and reading them never
// creates the mining service.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"));

test("the runtime reports the fit cache counters of its mining service", () => {
  const stats = { hits: 7, misses: 2, clears: 0, bytes: 63360, size: 2 };
  const runtime = createLivingUniverseRuntime({ config: {}, spaceRuntime: { scenes: new Map() },
    miningOffGridCycleService: { fitSnapshotCacheStats: () => ({ ...stats }) } });
  assert.deepEqual(runtime.getMiningFitSnapshotCacheStats(), stats);
});

test("before the mining service exists the counters are null", () => {
  const runtime = createLivingUniverseRuntime({ config: {}, spaceRuntime: { scenes: new Map() } });
  assert.equal(runtime.getMiningFitSnapshotCacheStats(), null);
});

test("L13: the runtime reports belt occupancy index builds for runtime telemetry", () => {
  const runtime = createLivingUniverseRuntime({ config: {}, spaceRuntime: { scenes: new Map() } });
  assert.deepEqual(runtime.getBeltIndexMetrics(), { builds: 0, rows: 0 });
  assert.equal(typeof require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"))
    .getBeltIndexMetrics, "function", "delegated on the module like the other telemetry readers");
});
