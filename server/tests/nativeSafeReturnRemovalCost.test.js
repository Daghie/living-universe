"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const native = require("../src/space/npc/nativeNpcStore");
const tables = { npcEntities: "entities", npcModules: "modules", npcCargo: "cargo", npcRuntimeControllers: "controllers" };

test("measure unrelated native rows serialized by one safe-return removal fence", t => {
  // Standalone servers cannot arm the test-only lost-write detector. Exclude
  // its diagnostic fingerprints so this measures the production flush path.
  database.setMutationDetectorEnabled(false);
  assert.equal(database.isMutationDetectorEnabled(), false);
  t.after(() => database.setMutationDetectorEnabled(true));
  function seed(id, transient) {
    assert.equal(native.upsertNativeEntity({ entityID: id, itemID: id, typeID: 50, systemID: 30000142, transient }, { transient }).success, true);
    assert.equal(native.upsertNativeController({ entityID: id, systemID: 30000142, operatorKind: "review", transient }, { transient }).success, true);
    assert.equal(native.upsertNativeModule({ moduleID: id + 100000, entityID: id, typeID: 51, flagID: 27, transient }, { transient }).success, true);
    assert.equal(native.upsertNativeCargo({ cargoID: id + 200000, entityID: id, typeID: 1230, quantity: 125, flagID: 5, moduleID: 0, transient }, { transient }).success, true);
  }
  let seeded = 0;
  const observations = [];
  for (const population of [128, 512]) {
    while (seeded < population) seed(980096000000 + seeded++, true);
    const victim = 980095000000 + population;
    seed(victim, false);
    assert.equal(native.flushNativeRemoval().success, true);
    assert.equal(native.removeNativeEntityCascade(victim, { capsuleerRemoval: "handoff" }).success, true);
    const roots = new Map(Object.entries(tables).map(([table, collection]) => {
      const value = database.read(table, "/").data;
      return [value, { table, count: Object.keys(value[collection]).length }];
    }));
    const stringify = JSON.stringify, serialized = [];
    const mock = t.mock.method(JSON, "stringify", function(value, ...args) {
      if (roots.has(value)) serialized.push(roots.get(value));
      return stringify.call(this, value, ...args);
    });
    const before = { ...database._flushStatsForTests };
    const started = performance.now();
    const result = native.flushNativeRemoval();
    const elapsedMs = performance.now() - started;
    mock.mock.restore();
    assert.equal(result.success, true);
    assert.equal(native.getNativeEntity(victim), null);
    assert.ok(native.getNativeEntity(980096000000));
    for (const [table, collection] of Object.entries(tables)) {
      const saved = database.readPersisted(table, "/").data[collection];
      assert.deepEqual(saved, {}, "the durable victim is removed and every unrelated transient row stays off disk");
    }
    observations.push({ population, serialized, unrelatedRowsSerialized: serialized.reduce((sum, row) => sum + row.count, 0),
      fullTableDiffs: database._flushStatsForTests.full - before.full,
      partialTableDiffs: database._flushStatsForTests.partial - before.partial, elapsedMs });
  }
  console.log("REVIEW_NATIVE_REMOVAL_COST=" + JSON.stringify(observations));
  assert.equal(observations[0].unrelatedRowsSerialized, 0);
  assert.equal(observations[1].unrelatedRowsSerialized, 0);
  assert.equal(observations[1].fullTableDiffs, 0);
  assert.equal(observations[1].partialTableDiffs, 4);
});
