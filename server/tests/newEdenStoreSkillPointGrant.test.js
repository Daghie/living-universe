"use strict";
// #537 (store part): a New Eden Store skill-point grant failed with SKILL_POINT_FLUSH_FAILED.
// storePurchaseSettlementState.js still calls database.flushTableSync("characters") after a grant,
// but the LU durable-root refactor (84262432f) dropped its `database` require; the ReferenceError was caught and reported as a flush failure,
// so every grant was rolled back. Stock 261115.2 has the require at line 9.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };
const character = require("../src/services/character/characterState");
const settlement = require("../src/services/newEdenStore/storePurchaseSettlementState");

const ID = 140000537;

function setup() {
  assert.equal(character.writeCharacterRecord(ID, {
    characterID: ID, characterName: "Store test", corporationID: 1000009,
    homeStationID: 60003760, cloneStationID: 60003760, balance: 0, freeSkillPoints: 0,
    implants: [], boosters: [],
  }).success, true);
}

test("#537: a store skill-point grant lands and stays (no SKILL_POINT_FLUSH_FAILED)", needsReference, async () => {
  setup();
  const result = await settlement.applyFulfillmentToCharacter(ID, { kind: "skill_points", points: 250000 }, 2,
    { operationID: "op-537" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.freeSkillPoints, 500000);
  assert.equal(character.getCharacterRecord(ID).freeSkillPoints, 500000, "the grant is not rolled back");
  // The same operation again is a duplicate: no second grant, and it answers success after the flush.
  const again = await settlement.applyFulfillmentToCharacter(ID, { kind: "skill_points", points: 250000 }, 2,
    { operationID: "op-537" });
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(again.duplicate, true);
  assert.equal(character.getCharacterRecord(ID).freeSkillPoints, 500000);
});
