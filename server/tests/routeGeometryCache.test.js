"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fc = require("fast-check");
const { createRouteGeometry } = require("../src/_secondary/routeGeometry/routeGeometry");

function gate(destination, x) {
  return { destinationSolarSystemID: destination, position: { x, y: 0, z: 0 } };
}

function fixture(options = {}) {
  const systems = new Map([
    [1, [gate(2, 10)]], [2, [gate(1, 2), gate(3, 20)]], [3, [gate(2, 3)]],
  ]);
  const station = { position: { x: 0, y: 0, z: 0 } };
  const work = { reads: 0, rows: 0 };
  const worldData = {
    getStationByID: id => id === 100 ? station : null,
    *getStargatesForSystem(id) {
      work.reads++;
      for (const row of systems.get(id) || []) { work.rows++; yield row; }
    },
  };
  return { systems, station, work, worldData,
    service: createRouteGeometry({ worldData, oneAUInMeters: 1, ...options }) };
}

test("repeated routes inspect only their systems and build each retained index once", () => {
  const { service, systems, work } = fixture();
  for (let id = 4; id <= 11003; id++) systems.set(id, [gate(id + 1, 1)]);
  for (let i = 0; i < 1000; i++) {
    assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2, 3], 100), [10, 18]);
  }
  assert.deepEqual(work, { reads: 3, rows: 4 });
  service.invalidateSystem(2);
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2, 3], 100), [10, 18]);
  assert.deepEqual(work, { reads: 4, rows: 6 });
});

test("empty indexes are cache hits, then insertion, edit, deletion and replacement invalidate", () => {
  const { service, systems, work } = fixture();
  systems.set(1, []);
  for (let i = 0; i < 10; i++) assert.equal(service.resolveRouteLegDistancesAU([1, 2], 100), null);
  assert.deepEqual(work, { reads: 1, rows: 0 });
  systems.get(1).push(gate(2, 7));
  service.invalidateSystem(1);
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [7]);
  systems.get(1)[0].position.x = 9;
  service.invalidateSystem(1);
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [9]);
  systems.get(1).splice(0, 1);
  service.invalidateSystem(1);
  assert.equal(service.resolveRouteLegDistancesAU([1, 2], 100), null);
  systems.set(1, [gate(2, 11)]);
  service.invalidateSystem(1);
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [11]);
});

test("LRU eviction bounds retention and recomputation preserves results", () => {
  const { service, systems, work } = fixture({ maxSystems: 2 });
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [10]);
  systems.set(4, [gate(5, 14)]);
  assert.deepEqual(service.resolveRouteLegDistancesAU([4, 5], 100), [14]);
  assert.equal(service.getCacheStats().systems, 2);
  const reads = work.reads;
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [10]);
  assert.equal(work.reads - reads, 2);
  assert.equal(service.getCacheStats().systems, 2);
});

test("position budget rejects oversized indexes and bounds empty systems", () => {
  const { service, systems, work } = fixture({ maxSystems: 100, maxGatePositions: 2 });
  systems.set(1, [gate(2, 10), gate(3, 20), gate(4, 30)]);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [10]);
    assert.ok(service.getCacheStats().positionUnits <= 2);
  }
  assert.equal(work.reads, 4, "oversized system rebuilds; retained system does not");
  for (let id = 1000; id < 1100; id++) {
    assert.equal(service.resolveRouteLegDistancesAU([id, id + 1], 100), null);
  }
  assert.equal(service.getCacheStats().systems, 2, "empty indexes consume budget too");
});

test("reset releases indexes, station positions stay live, and instances are isolated", () => {
  const first = fixture();
  const second = fixture();
  first.service.resolveRouteLegDistancesAU([1, 2], 100);
  assert.equal(second.service.getCacheStats().systems, 0);
  first.station.position.x = 4;
  assert.deepEqual(first.service.resolveRouteLegDistancesAU([1, 2], 100), [6]);
  first.systems.set(1, [gate(2, 20)]);
  first.service.clearCache();
  assert.equal(first.service.getCacheStats().systems, 0);
  assert.equal(first.service.getCacheStats().positionUnits, 0);
  assert.deepEqual(first.service.resolveRouteLegDistancesAU([1, 2], 100), [16]);
  assert.deepEqual(second.service.resolveRouteLegDistancesAU([1, 2], 100), [10]);
});

test("invalid limits fail early and partial geometry retains the fallback", () => {
  for (const limit of [0, -1, Infinity, NaN, 1.5]) {
    assert.throws(() => fixture({ maxSystems: limit }), RangeError);
    assert.throws(() => fixture({ maxGatePositions: limit }), RangeError);
  }
  const { service, systems } = fixture();
  for (const route of [[], [1], [1, Infinity], [0, 2]]) {
    assert.equal(service.resolveRouteLegDistancesAU(route, 100), null);
  }
  assert.equal(service.resolveRouteLegDistancesAU([1, 2], 999), null);
  systems.set(2, [gate(3, 20)]);
  assert.equal(service.resolveRouteLegDistancesAU([1, 2, 3], 100), null);
  assert.deepEqual(service.resolveRouteLegDistancesAU([1, 2], 100), [10],
    "the last arrival gate is not a priced warp");
});

// A deliberately uncached reference model for finite one-dimensional test data.
// It reads source rows directly rather than sharing the service's normalization/indexing.
function referenceRoute(systems, stationX, route) {
  let entry = stationX;
  const legs = [];
  for (let i = 0; i < route.length - 1; i++) {
    const exit = (systems.get(route[i]) || []).find(g => g.destinationSolarSystemID === route[i + 1]);
    if (!exit) return null;
    legs.push(Math.max(0.05, Math.abs(exit.position.x - entry)));
    const arrival = (systems.get(route[i + 1]) || []).find(g => g.destinationSolarSystemID === route[i]);
    if (!arrival && i < route.length - 2) return null;
    if (arrival) entry = arrival.position.x;
  }
  return legs;
}

test("generated mutation sequences agree with an uncached model across eviction and resets", () => {
  const operation = fc.record({
    kind: fc.constantFrom("insert", "edit", "delete", "replace", "reset", "station", "query"),
    system: fc.integer({ min: 1, max: 8 }), destination: fc.integer({ min: 1, max: 8 }),
    x: fc.integer({ min: -100, max: 100 }),
    route: fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 2, maxLength: 5 }),
  });
  fc.assert(fc.property(fc.array(operation, { minLength: 1, maxLength: 80 }), operations => {
    const { service, systems, station } = fixture({ maxSystems: 3, maxGatePositions: 5 });
    for (const op of operations) {
      const rows = systems.get(op.system) || [];
      if (op.kind === "insert") { rows.push(gate(op.destination, op.x)); systems.set(op.system, rows); }
      if (op.kind === "edit" && rows.length) rows[0].position.x = op.x;
      if (op.kind === "delete") rows.splice(0, 1);
      if (op.kind === "replace") systems.set(op.system, [gate(op.destination, op.x)]);
      if (["insert", "edit", "delete", "replace"].includes(op.kind)) service.invalidateSystem(op.system);
      if (op.kind === "reset") { systems.clear(); service.clearCache(); }
      if (op.kind === "station") station.position.x = op.x;
      for (const route of [op.route, [1, 2, 3], [op.system, op.destination]]) {
        assert.deepEqual(service.resolveRouteLegDistancesAU(route, 100),
          referenceRoute(systems, station.position.x, route));
      }
      const stats = service.getCacheStats();
      assert.ok(stats.systems <= 3);
      assert.ok(stats.positionUnits <= 5);
    }
  }), { seed: 20260918, numRuns: 200 });
});
