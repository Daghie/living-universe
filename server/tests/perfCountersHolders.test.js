"use strict";

// b29 perf M5 (PLAN-perf-scale-20261119 §3, #234): the 10 s runtime-performance capture carries
// the entry counts of long-lived holders -- the route caches that never shrink, saved rows per
// gameStore table, Monitor answer caches, a few never-pruned maps, and the Living Universe
// runtime's own indexes -- so a run can match a growing holder to the heap-floor slope.
// Size reads only; measurement only.

const fs = require("fs");
const os = require("os");
const path = require("path");

const telemetryDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-perf-m5-telemetry-"));
// Must precede every product import.
require("./helpers/testEnv")({ runtimePerformanceDir: telemetryDir });

const test = require("node:test");
const assert = require("node:assert/strict");

const repoRoot = path.join(__dirname, "..", "..");
const holderSizes = require(path.join(repoRoot, "server/src/utils/holderSizes"));
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const telemetry = require(path.join(repoRoot, "server/src/space/runtimePerformanceTelemetry"));
const perfCountersTelemetry = require(path.join(repoRoot, "server/src/space/perfCountersTelemetry"));

test.after(() => {
  gameStore._closeSqliteForTests();
  fs.rmSync(telemetryDir, { recursive: true, force: true });
});

test("the registry reads each holder once, keeps numbers only and survives a failing reader", () => {
  const sizes = new Map([["a", 1]]);
  assert.equal(holderSizes.register("test.map", () => sizes.size), true);
  assert.equal(holderSizes.register("test.mixed", () => ({ rows: 4, label: "x", bad: Infinity })), true);
  assert.equal(holderSizes.register("test.broken", () => { throw new Error("boom"); }), true);
  assert.equal(holderSizes.register("test.notAFunction", 5), false);
  sizes.set("b", 2);
  const captured = holderSizes.capture();
  assert.equal(captured["test.map"], 2);
  assert.deepEqual(captured["test.mixed"], { rows: 4 });
  assert.match(captured["test.broken"].error, /boom/);
  // Registering a name again replaces its reader rather than adding a second one.
  holderSizes.register("test.map", () => 9);
  assert.equal(holderSizes.capture()["test.map"], 9);
  for (const name of ["test.map", "test.mixed", "test.broken"]) holderSizes.unregister(name);
});

test("the registry is bounded", () => {
  const before = holderSizes._testing.names().length;
  const added = [];
  for (let index = 0; index < holderSizes.HOLDER_LIMIT + 3; index += 1) {
    if (holderSizes.register(`bound.${index}`, () => index)) added.push(`bound.${index}`);
  }
  assert.equal(before + added.length, holderSizes.HOLDER_LIMIT);
  for (const name of added) holderSizes.unregister(name);
});

test("stock holders register themselves when their module loads", () => {
  require(path.join(repoRoot, "server/src/services/mining/miningRuntime"));
  const captured = holderSizes.capture();
  assert.equal(typeof captured["mining.npcCycleSequenceByModule"], "number");
  assert.ok("gameStore.persistedRows" in captured);
});

// The route caches are read through marketTopology.getRouteCacheStats (the bounded-cache change L8,
// work/b29-perf-caches-telemetry); before it lands the reader answers null instead of failing.
test("the market route caches are read from getRouteCacheStats when the build has it", () => {
  const topology = require(path.join(repoRoot, "server/src/services/market/marketTopology"));
  const stats = perfCountersTelemetry._testing.readRouteCacheStats();
  if (typeof topology.getRouteCacheStats === "function") {
    assert.equal(typeof stats["jump.size"], "number");
    assert.equal(typeof stats["path.max"], "number");
  } else {
    assert.equal(stats, null);
  }
  const captured = perfCountersTelemetry.capture(Date.now(), {
    readLivingUniverseHolders: () => null,
    readRouteCacheStats: () => ({ "jump.size": 7, "jump.evictions": 1 }),
  });
  assert.deepEqual(captured.holders.marketTopology, { "jump.size": 7, "jump.evictions": 1 });
});

test("saved rows per gameStore table follow the flush baseline", () => {
  gameStore.ensureTable("mail");
  for (const id of ["h1", "h2", "h3"]) {
    assert.equal(gameStore.write("mail", `/mailboxes/${id}`, { unread: 1 }).success, true);
  }
  gameStore.flushTableSync("mail");
  const rows = holderSizes.capture()["gameStore.persistedRows"];
  assert.ok(rows.mail >= 3, JSON.stringify(rows));
  assert.ok(rows.total >= rows.mail);
});

test("the Living Universe runtime reports its index sizes without starting up", () => {
  const runtime = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"))
    .createLivingUniverseRuntime({ log: { info() {}, warn() {}, error() {}, debug() {} } });
  const sizes = runtime.getHolderSizes();
  for (const key of ["routeDefinitions", "flightIDsBySystem", "indexedFlights", "flightDeadlines",
    "materializationPins", "persistenceDirtyActors", "knownObservedSystems"]) {
    assert.equal(sizes[key], 0, key);
  }
});

test("a runtime-performance capture carries the holder sizes and the market window", () => {
  const captured = perfCountersTelemetry.capture(Date.now(), {
    readLivingUniverseHolders: () => ({ indexedFlights: 12 }),
  });
  assert.equal(captured.holders.livingUniverse.indexedFlights, 12);
  assert.ok("marketTopology" in captured.holders);
  assert.ok(captured.market && Array.isArray(captured.market.methods));

  const snapshot = telemetry.maybeCapture({ scenes: new Map(), _recentTickSummaries: [] }, Date.now() + 3_600_000);
  assert.ok(snapshot, "a capture was due");
  assert.ok(snapshot.perfCounters, "the snapshot carries the perf counters");
  assert.ok(snapshot.perfCounters.holders["gameStore.persistedRows"]);
  assert.ok(snapshot.perfCounters.market);
});

// L14 pirate-mining slices and L13 belt-index builds (other b29 perf branches) are copied as they are,
// and a build without them reports null rather than failing.
test("LU pass counters from other perf branches are copied when present and null when absent", () => {
  const metrics = { passes: 3, slices: 9, cutSlices: 1, maxSliceMs: 12, lastPass: { slices: 3 } };
  const captured = perfCountersTelemetry.capture(Date.now(), {
    readLivingUniverseHolders: () => null,
    readRouteCacheStats: () => null,
    readLivingUniverseCounters: () => ({ pirateMining: metrics, beltIndex: { builds: 2, rows: 40 } }),
  });
  assert.deepEqual(captured.livingUniverse, { pirateMining: metrics, beltIndex: { builds: 2, rows: 40 } });
  const failing = perfCountersTelemetry.capture(Date.now(), {
    readLivingUniverseHolders: () => null,
    readRouteCacheStats: () => null,
    readLivingUniverseCounters: () => { throw new Error("not ready"); },
  });
  assert.match(failing.livingUniverse.error, /not ready/);
  assert.ok(failing.market, "the other parts are still captured");
});
