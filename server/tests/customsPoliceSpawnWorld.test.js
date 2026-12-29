"use strict";

// LU decision, 23 Dec 2026: gate customs police are stock's (owner rule: NPC loot = EveJS).
// EverMore's customs major and official have to SPAWN with stock's loot table. LU refuses a hull that has
// a governance block and this table (npcDoctrineGovernance.js, NPC_GOVERNED_GENERIC_LOOT_FORBIDDEN), so
// this row is red when only the loot line is put back, and red when the table is missing.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");

test("EverMore customs major and official spawn with stock's loot table", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const npc = require("../src/space/npc/npcService");
  const native = require("../src/space/npc/nativeNpcService");
  const store = require("../src/space/npc/nativeNpcStore");
  for (const profileID of ["evermore_gate_customs_major", "evermore_gate_customs_official"]) {
    const result = npc.spawnNpcBatchInSystem(30000142, { runtimeKind: "nativeCombat", amount: 1, profileID,
      entityType: "concord", transient: true, skipInitialBehaviorTick: true, position: { x: 10000000, y: 0, z: 0 } });
    assert.equal(result.success, true, `${profileID}: ${result.errorMsg}`);
    assert.equal(result.data.spawned.length, 1, profileID);
    const { itemID } = result.data.spawned[0].entity;
    const stored = store.getNativeEntity(itemID);
    assert.equal(stored.profileID, profileID, "the exact profile, not a fallback");
    assert.equal(stored.lootTableID, "generic_random_any", profileID);
    native.dematerializeNativeController(npc.getControllerByEntityID(itemID), { persistState: false });
    store.removeNativeEntityCascade(itemID);
  }
});
