"use strict";
require("../helpers/testEnv")();
require("../helpers/referenceData").linkReferenceData();
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const db = require("../../src/gameStore");
const store = require("../../src/space/npc/nativeNpcStore");
const wreckService = require("../../src/space/npc/nativeNpcWreckService");
const { createTableRepository } = require("../../src/gameStore/tableRepository");
const { createRecoveryStorage } = require("../../src/_secondary/capsuleerRecovery/state");
const { createDestructionOutcomes } = require("../../src/_secondary/capsuleerRecovery/outcomes");
const { replayNativeDestruction } = require("../../src/_secondary/capsuleerRecovery/nativeReplay");
const entityID = 980000009009, wreckID = 980300009009, itemID = 980400009009;
const entity = { itemID: entityID, entityID, systemID: 30000142, livingUniverseActorID: "pilot",
  capsuleerIssueToken: "fit", capsuleerStockGeneration: 0 };
const storage = createRecoveryStorage(createTableRepository("in-space", { strict: true }));
const outcomes = createDestructionOutcomes({ storage, describe: () => ({ pilotID: "pilot", issueToken: "fit", generation: 0 }),
  entitySnapshot: value => value, commitRemoval: wreckService.commitCapsuleerDestruction, consume: () => true });
const expectedPath = path.join(process.env.EVEJS_TEST_STORE_ROOT, "wreck-expected.json");
const stage = process.argv[2];
if (stage === "seed") {
  assert.equal(store.upsertNativeEntity(entity).success, true);
  const wreck = { wreckID, sourceEntityID: entityID, systemID: entity.systemID,
    itemName: "Pilot's Rifter Wreck", sourceTypeID: 587, typeID: 26557, groupID: 186, categoryID: 2,
    ownerID: 140000001, corporationID: 1000009, lootRightCorpID: 1000009, lootRightFleetID: 1234,
    lootRightsSnapshotVersion: 1, lootAbandoned: false, createdAtMs: 100, expiresAtMs: 7200100,
    position: { x: 1, y: 2, z: 3 }, conditionState: { armorDamage: 0 }, dunRotation: [1, 0, 0], transient: true };
  const items = [{ wreckItemID: itemID + 1, wreckID, typeID: 1230, quantity: 125, sourceKind: "cargo", transient: true },
    { wreckItemID: itemID, wreckID, typeID: 34, quantity: 3, sourceKind: "loot", transient: true }];
  assert.equal(store.upsertNativeWreck(wreck, { transient: true }).success, true);
  for (const item of items) assert.equal(store.upsertNativeWreckItem(item, { transient: true }).success, true);
  const prepared = outcomes.prepare(entity, { wreckID, wreck, wreckItems: items }, 100);
  assert.equal(outcomes.confirm(prepared.id, true, 101).phase, "confirmed");
  outcomes.tick(101);
  const saved = store.getNativeWreck(wreckID), contents = store.listNativeWreckItemsForWreck(wreckID);
  assert.equal(saved.transient, false); assert.equal(saved.itemName, wreck.itemName);
  assert.deepEqual(contents.map(row => row.wreckItemID), [itemID, itemID + 1]);
  const projection = wreckService.buildNativeWreckRuntimeEntity(saved, { nowMs: 101 });
  const presentation = { itemName: projection.itemName, nameID: projection.nameID, typeID: projection.typeID,
    expiresAtMs: projection.expiresAtMs, lootRightCorpID: projection.lootRightCorpID, lootRightFleetID: projection.lootRightFleetID };
  fs.writeFileSync(expectedPath, JSON.stringify({ saved, contents, presentation }));
} else {
  const expected = JSON.parse(fs.readFileSync(expectedPath, "utf8"));
  assert.deepEqual(store.getNativeWreck(wreckID), expected.saved);
  const nowMs = stage === "expired" ? expected.saved.expiresAtMs : 200;
  const spawned = [];
  const scene = { systemID: entity.systemID, getCurrentSimTimeMs: () => nowMs, getEntityByID: () => null,
    spawnDynamicEntity: value => { spawned.push(value); return { success: true }; } };
  const space = require("../../src/space/runtime");
  scene.sceneDescriptor = space.normalizeSceneDescriptor({ sceneKind: "solarSystem", solarSystemID: entity.systemID });
  space.getSceneByDescriptor = descriptor => descriptor?.sceneKey === scene.sceneDescriptor.sceneKey ? scene : null;
  const replay = replayNativeDestruction({ store, spawn: wreckService.spawnNativeWreck }, outcomes, outcomes.resume(entity), entity, { scene });
  assert.equal(replay.success, true, replay.errorMsg); assert.equal(replay.replayed, true);
  assert.equal(spawned.length, stage === "expired" ? 0 : 1);
  if (spawned.length) {
    const projection = spawned[0];
    for (const [key, value] of Object.entries(expected.presentation)) assert.deepEqual(projection[key], value, key);
    projection.position.x = 99; projection.conditionState.armorDamage = 99;
    assert.deepEqual(store.getNativeWreck(wreckID), expected.saved);
  }
  const contents = store.listNativeWreckItemsForWreck(wreckID);
  assert.deepEqual(contents, stage === "replay" ? expected.contents : expected.contents.filter(row => row.wreckItemID !== itemID));
  if (stage === "replay") {
    assert.equal(store.removeNativeWreckItem(itemID).success, true);
    assert.equal(store.flushNativeWreckItemsSync().success, true);
  }
}
console.log("WRECK_RESTART=" + stage);
