"use strict";

// Owner 23 Dec 2026: Drifters may target an escape pod as in EveJS, belt rats never. The rule reads the hull
// as the real spawner builds it: a rule on a field the spawner never sets would pass every hand-made fixture
// (it did once: entity.factionID; a live hull has warFactionID) and never work in the game.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");

test("a spawned Drifter may target a pod where stock lets it, a spawned belt rat never", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const npcData = require("../src/space/npc/npcData");
  const npc = require("../src/space/npc/npcService");
  const native = require("../src/space/npc/nativeNpcService");
  const store = require("../src/space/npc/nativeNpcStore");
  const { isValidCombatTarget } = require("../src/space/npc/npcBehaviorLoop").__testing;
  const profiles = npcData.listNpcProfiles();
  const drifter = profiles.find((row) => row.factionID === 500024 && row.hardwareFamily === "drifterHarness");
  const rat = profiles.find((row) => /^loot_belt_normal_/.test(row.lootTableID));
  assert.ok(drifter && rat, "control: stock's catalog has both");
  const answers = (profileID) => {
    const result = npc.spawnNpcBatchInSystem(30000142, { runtimeKind: "nativeCombat", amount: 1, profileID,
      transient: true, skipInitialBehaviorTick: true, position: { x: 10000000, y: 0, z: 0 } });
    assert.equal(result.success, true, `${profileID}: ${result.errorMsg}`);
    const { entity } = result.data.spawned[0];
    const ship = { itemID: 990000001, kind: "ship", groupID: 25, ownerID: 140000005, systemID: 30000142,
      session: { characterID: 140000005 }, position: { x: 10010000, y: 0, z: 0 } };
    const pod = { ...ship, groupID: 29 };
    try {
      return { ship: isValidCombatTarget(entity, ship), allowed: isValidCombatTarget(entity, pod, { allowPodKill: true }),
        notAllowed: isValidCombatTarget(entity, pod) };
    } finally {
      native.dematerializeNativeController(npc.getControllerByEntityID(entity.itemID), { persistState: false });
      store.removeNativeEntityCascade(entity.itemID);
    }
  };
  assert.deepEqual(answers(drifter.profileID), { ship: true, allowed: true, notAllowed: false });
  assert.deepEqual(answers(rat.profileID), { ship: true, allowed: false, notAllowed: false });
});
