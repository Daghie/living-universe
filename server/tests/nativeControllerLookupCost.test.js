"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const native = require("../src/space/npc/nativeNpcStore");

test("one controller lookup after a kill copies only its row", t => {
  // Exclude the test-only whole-table lost-write fingerprint from this
  // production-path work count, as in nativeSafeReturnRemovalCost.test.js.
  database.setMutationDetectorEnabled(false);
  t.after(() => database.setMutationDetectorEnabled(true));
  const controllers = {};
  for (let id = 1; id <= 5000; id++) controllers[id] = { entityID: id, systemID: 30000142, nested: { orders: [id] } };
  assert.equal(database.write("npcRuntimeControllers", "/", { controllers }).success, true);
  assert.equal(native.upsertNativeController(controllers[1]).success, true);
  // Warm the root shape before measuring the ordinary invalidation after removal.
  assert.ok(native.getNativeController(1));
  assert.equal(native.removeNativeController(5000).success, true);
  const collection = database.read("npcRuntimeControllers", "/controllers").data;
  let unrelatedCopies = 0;
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", function(value, ...args) {
    if (value === collection) unrelatedCopies += Object.keys(collection).length - 1;
    return stringify.call(this, value, ...args);
  });
  assert.deepEqual(native.getNativeController(1), controllers[1]);
  console.log("CONTROLLER_UNRELATED_COPIES=" + unrelatedCopies);
  assert.equal(unrelatedCopies, 0);
});

test("keyed controller reads remain detached and observe writes, deletion and replacement", () => {
  const record = { entityID: 99999, systemID: 30000142, orders: { target: 1 } };
  assert.equal(native.upsertNativeController(record).success, true);
  const first = native.getNativeController(record.entityID);
  first.orders.target = 9;
  assert.equal(native.getNativeController(record.entityID).orders.target, 1);
  record.orders.target = 2;
  assert.equal(native.upsertNativeController(record).success, true);
  assert.equal(native.getNativeController(record.entityID).orders.target, 2);
  assert.equal(native.removeNativeController(record.entityID).success, true);
  assert.equal(native.getNativeController(record.entityID), null);
  assert.equal(database.write("npcRuntimeControllers", "/", { controllers: { [record.entityID]: record } }).success, true);
  assert.deepEqual(native.getNativeController(record.entityID), record);
  assert.equal(native.getNativeController(0), null);
});
