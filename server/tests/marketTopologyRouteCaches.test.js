"use strict";

// b29 perf L8: the route caches of services/market/marketTopology.js (jump counts, shortest paths) are bounded LRUs.
// They used to be Maps that never shrank: one entry per distinct system pair ever asked (plus the reverse pair).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const { createBoundedLruMap } = require(path.join(__dirname, "../src/_secondary/boundedLruMap"));

test("bounded LRU: never more than max entries, evicts the least recently used, a read refreshes", () => {
  const cache = createBoundedLruMap(3);
  cache.set("a", 1); cache.set("b", 2); cache.set("c", 3);
  assert.equal(cache.get("a"), 1, "read refreshes a");
  cache.set("d", 4); // evicts b, the least recently used
  assert.equal(cache.has("b"), false);
  assert.deepEqual(["a", "c", "d"].map(key => cache.has(key)), [true, true, true]);
  assert.equal(cache.size, 3);
  cache.set("c", 33); // an overwrite refreshes and does not grow
  cache.set("e", 5);  // order is now a, d, c: a is the oldest and goes
  assert.equal(cache.has("a"), false);
  assert.equal(cache.get("c"), 33);
  assert.deepEqual(cache.stats(), { size: 3, max: 3, evictions: 2, hits: 2 });
  for (let i = 0; i < 1_000; i += 1) cache.set(`k${i}`, i);
  assert.equal(cache.size, 3, "stays at the bound under any number of keys");
  assert.equal(cache.get("missing"), undefined);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.throws(() => createBoundedLruMap(0), RangeError);
  assert.throws(() => createBoundedLruMap(NaN), RangeError);
});

test("route caches: a tiny bound thrashes but every jump count and path equals the unbounded answer", { skip }, () => {
  const topology = require(path.join(__dirname, "../src/services/market/marketTopology"));
  const worldData = require(path.join(__dirname, "../src/space/worldData"));
  const systems = worldData.getSolarSystems().map(row => Number(row.solarSystemID)).filter(Boolean).slice(0, 400);
  assert.ok(systems.length > 100, `${systems.length} systems`);
  const pairs = [];
  for (let i = 0; i < 120; i += 1) pairs.push([systems[(i * 7) % systems.length], systems[(i * 13 + 5) % systems.length]]);
  topology._testing.resetCaches(); // the real bounds
  const expected = pairs.map(([from, to]) => [topology.getJumpCount(from, to), topology.getShortestPath(from, to)]);
  topology._testing.resetCaches(8, 4);
  for (let round = 0; round < 3; round += 1) {
    pairs.forEach(([from, to], index) => {
      assert.equal(topology.getJumpCount(from, to), expected[index][0], `jumps ${from}->${to} round ${round}`);
      assert.deepEqual(topology.getShortestPath(from, to), expected[index][1], `path ${from}->${to} round ${round}`);
    });
  }
  const stats = topology.getRouteCacheStats();
  assert.ok(stats.jump.size <= 8 && stats.path.size <= 4, JSON.stringify(stats));
  assert.ok(stats.jump.evictions > 0 && stats.path.evictions > 0, "the tiny caches did evict");
  topology._testing.resetCaches();
});

test("route caches: the real bounds are set and a hit does not search again", { skip }, () => {
  const topology = require(path.join(__dirname, "../src/services/market/marketTopology"));
  assert.equal(topology._testing.JUMP_CACHE_MAX, 100_000);
  assert.equal(topology._testing.PATH_CACHE_MAX, 20_000);
  const worldData = require(path.join(__dirname, "../src/space/worldData"));
  const [from, to] = worldData.getSolarSystems().map(row => Number(row.solarSystemID)).filter(Boolean).slice(10, 12);
  topology._testing.resetCaches();
  const before = topology.getRouteCacheStats();
  assert.deepEqual([before.jump.size, before.path.size], [0, 0]);
  const first = topology.getJumpCount(from, to);
  const afterFirst = topology.getRouteCacheStats().jump;
  assert.equal(afterFirst.size, 2, "the pair and its reverse");
  assert.equal(topology.getJumpCount(to, from), first, "the reverse pair is a hit");
  assert.equal(topology.getRouteCacheStats().jump.size, 2);
  assert.ok(topology.getRouteCacheStats().jump.hits > afterFirst.hits);
});
