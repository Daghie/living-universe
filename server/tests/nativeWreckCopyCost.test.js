"use strict";
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test"), assert = require("node:assert/strict");
const db = require("../src/gameStore");
const store = require("../src/space/npc/nativeNpcStore");
const service = require("../src/space/npc/nativeNpcWreckService");

test("wreck runtime projection reuses its detached row and preserves mutable output boundaries", { skip: reference.available ? false : reference.reason }, t => {
  db.setMutationDetectorEnabled(false);
  t.after(() => db.setMutationDetectorEnabled(true));
  const wreck = { wreckID: 980300009001, sourceEntityID: 980000009001, systemID: 30000142,
    typeID: 26557, groupID: 186, categoryID: 2, itemName: "Test pilot's wreck",
    sourceTypeID: 587, ownerID: 140000001, lootRightCorpID: 1000009, lootRightFleetID: 1234,
    createdAtMs: 100, expiresAtMs: 7200100, position: { x: 1, y: 2, z: 3 },
    conditionState: { armorDamage: 0 }, dunRotation: [1, 0, 0], transient: false };
  assert.equal(store.upsertNativeWreck(wreck).success, true);
  const detached = store.getNativeWreck(wreck.wreckID);
  let rowCopies = 0;
  const stringify = JSON.stringify;
  const mock = t.mock.method(JSON, "stringify", function(value, ...args) {
    if (value?.wreckID === wreck.wreckID && value?.sourceEntityID) rowCopies++;
    return stringify.call(this, value, ...args);
  });
  const runtime = service.buildNativeWreckRuntimeEntity(detached, { nowMs: 100 });
  mock.mock.restore();
  assert.ok(runtime);
  assert.equal(runtime.itemName, wreck.itemName);
  assert.equal(runtime.typeID, wreck.typeID);
  assert.equal(runtime.expiresAtMs, wreck.expiresAtMs);
  runtime.position.x = 99;
  runtime.conditionState.armorDamage = 99;
  runtime.dunRotation[0] = 99;
  assert.deepEqual(store.getNativeWreck(wreck.wreckID), wreck);
  assert.deepEqual(detached, wreck);
  console.log("WRECK_DUPLICATE_ROW_COPIES=" + rowCopies);
  assert.equal(rowCopies, 0);
});
