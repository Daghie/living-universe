"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");

// A member hull keeps its owner, corp, alliance and zero bounty when the native
// NPC service presents it again from its stored record (ownerIDOverride and
// bountyOverride are stored on the entity record).
test("a member hull keeps its owner, corp, alliance and no bounty when it is presented again", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const npcData = require("../src/space/npc/npcData");
  const npc = require("../src/space/npc/npcService"), native = require("../src/space/npc/nativeNpcService");
  const store = require("../src/space/npc/nativeNpcStore");
  const spaceRuntime = require("../src/space/runtime");
  const profile = npcData.listNpcProfiles().find((row) => row.profileID);
  assert.ok(profile, "a profile to spawn");
  const MEMBER = 90000001;
  const result = npc.spawnNpcBatchInSystem(30000196, {
    runtimeKind: "nativeCombat", amount: 1, profileID: profile.profileID, transient: true,
    skipInitialBehaviorTick: true, position: { x: 10000000, y: 0, z: 0 },
    ownerIDOverride: MEMBER, corporationIDOverride: 98000001, allianceIDOverride: 99000001,
    warFactionIDOverride: 0, bountyOverride: 0,
  });
  assert.equal(result.success, true, result.errorMsg);
  const entity = result.data.spawned[0].entity;
  const check = (hull, label) => {
    assert.equal(hull.ownerID, MEMBER, `${label}: owner`);
    assert.equal(hull.corporationID, 98000001, `${label}: corp`);
    assert.equal(hull.allianceID, 99000001, `${label}: alliance`);
    assert.equal(hull.bounty, 0, `${label}: bounty`);
    assert.equal(hull.characterID, 0, `${label}: no server-side character`);
  };
  check(entity, "spawned");
  const entityID = entity.itemID;
  const scene = spaceRuntime.scenes.get(30000196) || spaceRuntime.ensureScene(30000196);
  native.dematerializeNativeController(npc.getControllerByEntityID(entityID), { persistState: true });
  assert.equal(store.getNativeEntity(entityID).ownerID, MEMBER, "the stored record keeps the owner");
  const again = native.materializeStoredNativeController(scene, entityID, {});
  assert.equal(again && again.success !== false, true, again && again.errorMsg);
  check(scene.getEntityByID(entityID), "presented again");
  native.dematerializeNativeController(npc.getControllerByEntityID(entityID), { persistState: false });
  store.removeNativeEntityCascade(entityID);
});
