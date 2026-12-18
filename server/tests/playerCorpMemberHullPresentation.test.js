"use strict";

require("./helpers/testEnv")();

// Member hulls in space: owned by the member, never by the NPC profile corp,
// and kept in step with their corp's alliance (memberHullPresentation).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createHullAffiliationWatch, memberHullIdentity } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "memberHullPresentation"));

const CORP_A = 98000001;
const CORP_B = 98000002;
const ALLIANCE = 99000001;

test("the identity options own the hull by the member and clear its bounty", () => {
  assert.deepEqual(memberHullIdentity({ characterID: 90000001, corporationID: CORP_A, allianceID: ALLIANCE }), {
    ownerIDOverride: 90000001,
    corporationIDOverride: CORP_A,
    allianceIDOverride: ALLIANCE,
    warFactionIDOverride: 0,
    bountyOverride: 0,
  });
  assert.equal(memberHullIdentity({ characterID: 90000001, corporationID: CORP_A }).allianceIDOverride, 0);
});

function hull(itemID, corporationID, fields = {}) {
  return { itemID, nativeNpc: true, operatorKind: "player_corp_op", npcPilotCharacterID: 90000000 + itemID, corporationID, allianceID: 0, transient: true, ...fields };
}

function fixture({ upsertResult = null, warns = [] } = {}) {
  const alliances = { [CORP_A]: 0, [CORP_B]: 0 };
  const stored = new Map();
  const broadcasts = [];
  const scene = {
    dynamicEntities: new Map(),
    broadcastSlimItemChanges(entities) { broadcasts.push(entities.map((entity) => entity.itemID)); return entities.length; },
  };
  const add = (entity) => {
    scene.dynamicEntities.set(entity.itemID, entity);
    stored.set(entity.itemID, { entityID: entity.itemID, corporationID: entity.corporationID, allianceID: entity.allianceID, ownerID: 90000000 + entity.itemID });
    return entity;
  };
  const watch = createHullAffiliationWatch({
    listCorporationIDs: () => [CORP_A, CORP_B],
    getCorporationRecord: (id) => ({ allianceID: alliances[id] }),
    listScenes: () => [scene],
    nativeNpcStore: {
      getNativeEntity: (id) => stored.get(id) || null,
      upsertNativeEntity: (record) => {
        if (upsertResult) return upsertResult;
        stored.set(record.entityID, record);
        return { success: true };
      },
    },
    log: { warn(message) { warns.push(message); } },
  });
  return { alliances, stored, broadcasts, scene, add, watch, warns };
}

test("an alliance change updates only that corp's member hulls, live and stored, and tells the clients", () => {
  const f = fixture();
  const a1 = f.add(hull(1, CORP_A));
  const a2 = f.add(hull(2, CORP_A, { operatorKind: "player_corp_haul" }));
  const b1 = f.add(hull(3, CORP_B));
  const rat = f.add({ itemID: 4, nativeNpc: true, operatorKind: "other", corporationID: CORP_A, allianceID: 0 });
  const unpiloted = f.add(hull(5, CORP_A, { npcPilotCharacterID: 0 }));
  assert.equal(f.watch.poll(), 0, "first look: nothing differs");
  f.alliances[CORP_A] = ALLIANCE;
  assert.equal(f.watch.poll(), 2);
  assert.equal(a1.allianceID, ALLIANCE);
  assert.equal(a2.allianceID, ALLIANCE);
  assert.equal(b1.allianceID, 0, "another corp's hull is untouched");
  assert.equal(rat.allianceID, 0, "so is a hull that is not a member's");
  assert.equal(unpiloted.allianceID, 0);
  assert.equal(f.stored.get(1).allianceID, ALLIANCE, "the stored record follows, so presenting the hull again keeps it");
  assert.equal(f.stored.get(2).ownerID, 90000002, "the owner stays the member");
  assert.equal(f.stored.get(3).allianceID, 0);
  assert.deepEqual(f.broadcasts, [[1, 2]]);
  assert.equal(f.watch.poll(), 0, "nothing changed since: no scan, no broadcast");
  assert.equal(f.broadcasts.length, 1);
  f.alliances[CORP_A] = 0;
  assert.equal(f.watch.poll(), 2, "leaving the alliance clears it");
  assert.equal(a1.allianceID, 0);
});

test("the first look refreshes hulls whose alliance already differs, and the watch never throws", () => {
  const f = fixture();
  f.alliances[CORP_B] = ALLIANCE;
  const b1 = f.add(hull(3, CORP_B));
  assert.equal(f.watch.poll(), 1);
  assert.equal(b1.allianceID, ALLIANCE);
  const broken = createHullAffiliationWatch({
    listCorporationIDs: () => { throw new Error("boom"); },
    getCorporationRecord: () => ({}),
    listScenes: () => [],
    log: { warn() {} },
  });
  assert.equal(broken.poll(), 0);
  const brokenScene = createHullAffiliationWatch({
    listCorporationIDs: () => [CORP_A],
    getCorporationRecord: () => ({ allianceID: ALLIANCE }),
    listScenes: () => [{ get dynamicEntities() { throw new Error("scene gone"); } }],
    log: { warn() {} },
  });
  assert.doesNotThrow(() => brokenScene.poll());
});

test("a stored record the store refuses to write is warned, naming the error, so the split is not silent", () => {
  const f = fixture({ upsertResult: { success: false, errorMsg: "ENTITY_NOT_FOUND" } });
  const a1 = f.add(hull(1, CORP_A));
  f.alliances[CORP_A] = ALLIANCE;
  assert.equal(f.watch.poll(), 1, "the live hull still changes");
  assert.equal(a1.allianceID, ALLIANCE);
  assert.equal(f.stored.get(1).allianceID, 0, "the store kept its old record");
  assert.equal(f.warns.length, 1);
  assert.match(f.warns[0], /record of 1 not updated/);
  assert.match(f.warns[0], /ENTITY_NOT_FOUND/, "the store's error is named");
});

test("two players in one corp: their members' hulls carry the same corp and alliance", () => {
  const first = memberHullIdentity({ characterID: 90000001, corporationID: CORP_A, allianceID: ALLIANCE });
  const second = memberHullIdentity({ characterID: 90000002, corporationID: CORP_A, allianceID: ALLIANCE });
  assert.deepEqual([first.corporationIDOverride, first.allianceIDOverride], [second.corporationIDOverride, second.allianceIDOverride]);
  assert.notEqual(first.ownerIDOverride, second.ownerIDOverride);
});
