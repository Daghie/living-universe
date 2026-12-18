"use strict";

// A hired crew's hauler tractors its employer's jetcans. Those cans are owned
// by the employer, a player, and a tractor beam refuses a can its pilot has no
// loot right to. An NPC hauler has no session, so before it carried its
// employer's identity it was refused every can and sat beside them.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore"));
const {
  buildTractorBeamRuntimeCallbacks,
} = require(path.join(repoRoot, "server/src/space/runtime/moduleRuntimeCallbacks"));

const EMPLOYER_ID = 90000001;
const STRANGER_ID = 90000002;
const EMPLOYER_CORP_ID = 98000101;

function seedCharacter(characterID, corporationID) {
  assert.equal(gameStore.write("characters", `/${characterID}`, {
    characterID,
    characterName: `Tractor tester ${characterID}`,
    corporationID,
  }).success, true);
}

function employerCan(itemID) {
  return {
    itemID,
    kind: "container",
    ownerID: EMPLOYER_ID,
    systemID: 30000140,
    corporationID: EMPLOYER_CORP_ID,
    lootRightCorpID: EMPLOYER_CORP_ID,
    lootRightsSnapshotVersion: 1,
  };
}

function hauler(extra = {}) {
  return { itemID: 980050000001, kind: "ship", nativeNpc: true, ...extra };
}

test("a crew hauler may tractor its employer's can, and only on its employer's rights", () => {
  seedCharacter(EMPLOYER_ID, EMPLOYER_CORP_ID);
  seedCharacter(STRANGER_ID, 98000102);
  const callbacks = buildTractorBeamRuntimeCallbacks(null);
  const can = employerCan(9900000001);

  assert.equal(
    callbacks.hasLootRightForTarget(hauler(), can),
    false,
    "an NPC with nobody to act for has no right to a player's can",
  );
  assert.equal(
    callbacks.hasLootRightForTarget(hauler({
      lootRightsActingFor: { characterID: EMPLOYER_ID, corporationID: EMPLOYER_CORP_ID },
    }), can),
    true,
    "the employer's hauler takes the employer's can",
  );
  assert.equal(
    callbacks.hasLootRightForTarget(hauler({
      lootRightsActingFor: { characterID: STRANGER_ID, corporationID: 98000102 },
    }), can),
    false,
    "somebody else's hauler gets nothing it would not as that somebody",
  );
});
