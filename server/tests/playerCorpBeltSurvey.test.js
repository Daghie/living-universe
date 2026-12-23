"use strict";

require("./helpers/testEnv")({ livingEconomy: true, testWorld: true, durableFenceQueue: false });

// C31 F1: corp miners rank belts on miningRuntimeState.surveyBeltOre. Real belts
// and type data: the survey saves nothing, and counts what seeding then gives.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const linked = require("./helpers/referenceData").linkWorldData();
if (linked.available) {
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

const byType = (rows) => {
  const sums = {};
  for (const row of rows) sums[row.yieldTypeID] = (sums[row.yieldTypeID] || 0) + row.remainingQuantity;
  return sums;
};

test("C31 the belt survey saves nothing and counts what seeding the belt gives, moon rocks included", () => {
  assert.equal(linked.available, true, linked.reason);
  const mining = require("../src/services/mining/miningRuntimeState");
  const moon = require("../src/_secondary/moonBeltPolicy");
  const worldData = require("../src/space/worldData");
  const systemID = 30000146; // Saisio
  const belts = worldData.getAsteroidBeltsForSystem(systemID).map((belt) => Number(belt.itemID));
  const moonBelt = belts.find((beltID) => moon.occupied(beltID, "highsec"));
  const plainBelt = belts.find((beltID) => !moon.occupied(beltID, "highsec"));
  assert.ok(moonBelt && plainBelt, "one belt with a moon deposit, one without");

  for (const beltID of [moonBelt, plainBelt]) {
    const before = Object.keys(mining.readPersistedSystemEntities(systemID)).length;
    const survey = mining.surveyBeltOre(systemID, beltID);
    assert.equal(survey.success, true);
    assert.equal(Object.keys(mining.readPersistedSystemEntities(systemID)).length, before, "no rock row");
    assert.equal(mining.readPersistedBeltGeneration(systemID, beltID), null, "no belt generation row");
    assert.ok(!mining.readMoonBeltSlot(systemID, beltID), "no moon slot");
    assert.equal(survey.data.saved.length, 0);

    assert.equal(mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs: [beltID] }).success, true);
    const seeded = Object.values(mining.readPersistedSystemEntities(systemID)).filter((row) => row.beltID === beltID);
    assert.deepEqual(byType(survey.data.unsaved), byType(seeded), `belt ${beltID}`);
    assert.equal(seeded.some((row) => moon.ore(row.yieldTypeID)), beltID === moonBelt);

    const again = mining.surveyBeltOre(systemID, beltID);
    assert.equal(again.data.unsaved.length, 0);
    assert.deepEqual(byType(again.data.saved), byType(seeded));
  }

  // A mined rock is counted as what is left of it.
  const rock = Object.values(mining.readPersistedSystemEntities(systemID)).find((row) => row.beltID === plainBelt);
  mining.writePersistedSystemEntity(systemID, rock.entityID, { ...rock, remainingQuantity: 1 });
  const mined = mining.surveyBeltOre(systemID, plainBelt).data.saved.find((row) => row.entityID === rock.entityID);
  assert.equal(mined.remainingQuantity, 1);
});
