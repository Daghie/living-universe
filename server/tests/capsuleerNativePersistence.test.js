"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const store = require("../src/space/npc/nativeNpcStore");
const database = require("../src/gameStore");
const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { createDestructionOutcomes } = require("../src/_secondary/capsuleerRecovery/outcomes");
const { commitCapsuleerDestruction } = require("../src/space/npc/nativeNpcWreckService");

test("a real table with no recovery collections loads as an empty recovery history", () => {
  const storage = createRecoveryStorage(createTableRepository("in-space", { strict: true }));
  for (const collection of ["pilots", "holds", "groups", "outcomes"]) {
    assert.deepEqual([...storage.entries(collection)], []);
  }
});

test("real native persistence completes an interrupted custody fence before consuming a capsuleer loss", () => {
  const entityID = 980050970001, wreckID = 980350970001, wreckItemID = 980450970001;
  store.upsertNativeEntity({ entityID, systemID: 30000140, livingUniverseActorID: "pilot",
    capsuleerIssueToken: "original-fit" });
  store.upsertNativeCargo({ cargoID: 980250970001, entityID, typeID: 1230, quantity: 7 });
  const evidence = { wreckID, cargo: [{ typeID: 1230, quantity: 7 }],
    wreck: { wreckID, sourceEntityID: entityID, systemID: 30000140, transient: true, expiresAtMs: 9999999 },
    wreckItems: [{ wreckItemID, wreckID, typeID: 1230, quantity: 7, sourceKind: "cargo", transient: true }] };
  store.upsertNativeWreck(evidence.wreck, { transient: true });
  store.upsertNativeWreckItem(evidence.wreckItems[0], { transient: true });
  let consumes = 0;
  const ports = { storage: createRecoveryStorage(createTableRepository("in-space", { strict: true })),
    describe: () => ({ pilotID: "pilot", issueToken: "original-fit", generation: 0 }),
    entitySnapshot: e => e, commitRemoval: commitCapsuleerDestruction,
    consume: () => { consumes++; return true; } };
  let outcomes = createDestructionOutcomes(ports);
  const prepared = outcomes.prepare({ itemID: entityID, systemID: 30000140 }, evidence, 0);
  database.registerTableFlushPrerequisite("npcWreckItems", "capsuleer-test", () => ({ success: false, errorMsg: "INTERRUPTED_NATIVE_FENCE" }));
  assert.throws(() => outcomes.confirm(prepared.id, true, 1), /FENCE_PENDING/);
  assert.equal(consumes, 0);
  database.unregisterTableFlushPrerequisite("npcWreckItems", "capsuleer-test");
  outcomes = createDestructionOutcomes(ports); outcomes.tick(60000);
  assert.equal(consumes, 1); assert.equal(outcomes.get(entityID).phase, "complete");
  assert.equal(store.getNativeEntity(entityID), null); assert.deepEqual(store.listNativeCargoForEntity(entityID), []);
  assert.equal(database.readPersisted("npcEntities", `/entities/${entityID}`).errorMsg, "ENTRY_NOT_FOUND");
  assert.equal(database.isTransientPath("npcWrecks", `/wrecks/${wreckID}`), false);
  assert.equal(database.readPersisted("npcWreckItems", `/items/${wreckItemID}`).data.quantity, 7);
  // A confirmed receipt never reinstalls loot after it has left wreck custody.
  store.removeNativeWreckItem(wreckItemID); database.flushTableSync("npcWreckItems");
  outcomes.confirm(prepared.id, true, 60001); assert.deepEqual(store.listNativeWreckItemsForWreck(wreckID), []);
});
