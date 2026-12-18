"use strict";

// LU mission sample, agent conversation (spec SPEC-LU-missions-sample-20261109.md §8 R4 + Test Orch
// controls): the three sample agents speak plain LU text through the stock dialogue, a stock agent's
// conversation is unchanged, decline/defer give nothing, and an accepted mission stays in the store.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agentAuthority/missionAuthority reference tables absent",
};

const db = require("../src/gameStore");
const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const { listContainerItems } = require("../src/services/inventory/itemStore");
const registry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");

const SAMPLE = registry.loadData();
const STATION_ID = 60003925;
const STOCK_AGENT_ID = 3009846; // Charie Octienne, the golden L1 security agent
let nextCharacterID = 140000201;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Mission sample ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: 30001363,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function missionByID(missionID) {
  return SAMPLE.missions.find((mission) => mission.missionID === missionID);
}

function hangarQuantity(characterID, typeID) {
  return listContainerItems(characterID, STATION_ID, 4)
    .filter((item) => Number(item.typeID) === typeID)
    .reduce((sum, item) => sum + Number(item.quantity || item.stacksize || 1), 0);
}

function balance(characterID) {
  return Number(character.getCharacterRecord(characterID).balance || 0);
}

test.before(() => {
  registry.register({ agentAuthority, missionAuthority });
});
test.after(() => {
  registry.unregister({ agentAuthority, missionAuthority });
});

test("R4: each sample agent offers its own mission in plain LU text with Accept/Decline/Defer", needsReference, () => {
  for (const [agentID, missionID] of [[3990001, 910000001], [3990002, 910000002], [3990003, 910000003]]) {
    const characterID = newCharacter();
    const idle = runtime.doAgentAction(characterID, agentID, null);
    assert.deepEqual(idle.data.actions, [[runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST, runtime.AGENT_DIALOGUE_BUTTON_REQUEST_MISSION]]);
    const offered = runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const expectedText = missionByID(missionID).localizedMessages["messages.mission.offered.agentsays"].text;
    assert.equal(typeof offered.data.agentSays[0], "string", "plain text, not a client message ID");
    assert.equal(offered.data.agentSays[0], expectedText);
    assert.equal(offered.data.agentSays[1], missionID);
    assert.deepEqual(offered.data.actions.map((action) => action[1]), [
      runtime.AGENT_DIALOGUE_BUTTON_ACCEPT,
      runtime.AGENT_DIALOGUE_BUTTON_DECLINE,
      runtime.AGENT_DIALOGUE_BUTTON_DEFER,
    ]);
    const briefing = runtime.getMissionBriefingInfo(characterID, agentID);
    assert.equal(briefing["Mission Title ID"], missionByID(missionID).localizedName.text);
    assert.equal(briefing["Mission Briefing ID"], missionByID(missionID).localizedMessages["messages.mission.briefing"].text);
  }
});

test("R4: the combat and mining offers point at real client dungeons and the LU site templates", needsReference, () => {
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, 3990001, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const combat = runtime.getMissionRecord(characterID, 3990001);
  assert.equal(combat.dungeonID, 213);
  assert.equal(combat.dungeonTemplateID, "lu-missions:sample-combat-1");
  assert.equal(combat.missionTitle, "LU - Guristas Listening Post");
  runtime.doAgentAction(characterID, 3990002, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const mining = runtime.getMissionRecord(characterID, 3990002);
  assert.equal(mining.dungeonID, 2449);
  assert.equal(mining.dungeonTemplateID, "lu-missions:sample-mining-1");
  assert.deepEqual([mining.cargo.typeID, mining.cargo.quantity], [28617, 5000]);
  // Stock rewards: the security L1 table for both (mining joined it upstream), loyalty points paid.
  assert.deepEqual([combat.rewards.isk, combat.rewards.bonusIsk], [65000, 80000]);
  // Stock moved mining agents to the security curve (resolveRewardScale, TQ level 4 data).
  assert.deepEqual([mining.rewards.isk, mining.rewards.bonusIsk], [65000, 80000]);
  assert.ok(combat.rewards.loyaltyPoints > 0 && mining.rewards.loyaltyPoints > 0);
});

test("non-LU control: a stock agent's conversation is identical with the sample registered", needsReference, (t) => {
  // Stock draws an ordinary Security agent's mission at random (missionAuthority.pickMissionForAgent);
  // fix the draw so both pilots are offered the same mission.
  t.mock.method(require("../src/common/random"), "random", () => 0);
  const withSample = newCharacter();
  const withSampleOffer = runtime.doAgentAction(withSample, STOCK_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  registry.unregister({ agentAuthority, missionAuthority });
  try {
    const without = newCharacter();
    const withoutOffer = runtime.doAgentAction(without, STOCK_AGENT_ID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    assert.deepEqual(withSampleOffer, withoutOffer);
    assert.equal(typeof withoutOffer.data.agentSays[0], "number", "stock agents keep client message IDs");
  } finally {
    registry.register({ agentAuthority, missionAuthority });
  }
});

test("courier: defer keeps the offer and grants nothing; decline clears it and pays nothing", needsReference, () => {
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DEFER);
  assert.equal(runtime.getMissionRecord(characterID, 3990003).runtimeStatus, "offered");
  assert.equal(hangarQuantity(characterID, 3814), 0);
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_DECLINE);
  assert.equal(runtime.getMissionRecord(characterID, 3990003), null);
  assert.equal(hangarQuantity(characterID, 3814), 0);
  assert.equal(balance(characterID), 0);
});

test("courier accept: 5 Reports land in the agent-station hangar once; the accepted mission is in the store", needsReference, () => {
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const accepted = runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(accepted.success, true);
  assert.equal(hangarQuantity(characterID, 3814), 5);
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(hangarQuantity(characterID, 3814), 5, "a repeated accept grants nothing more");
  // Persistence decision (survives a restart): the record is written to missionRuntimeState, and a
  // feature re-registration (what a restart does) finds the same accepted mission.
  const stored = db.read("missionRuntimeState", `/charactersByID/${characterID}/missionsByAgentID/3990003`);
  assert.equal(stored.success, true);
  assert.equal(stored.data.runtimeStatus, "accepted");
  assert.equal(stored.data.contentID, 910000003);
  registry.unregister({ agentAuthority, missionAuthority });
  registry.register({ agentAuthority, missionAuthority });
  const again = runtime.getMissionRecord(characterID, 3990003);
  assert.equal(again.runtimeStatus, "accepted");
  assert.equal(again.contentID, 910000003);
  const inProgress = runtime.doAgentAction(characterID, 3990003, null);
  assert.equal(typeof inProgress.data.agentSays[0], "string");
});

test("a second agent's conversation never edits the mission store in place (lost write)", needsReference, async () => {
  // getCharacterStateSnapshot used to stamp lastUpdatedAtMs on the live cache; with the gameStore
  // mutation detector on (tests/quiet.env) the next read after a millisecond tick threw LostWriteError.
  const characterID = newCharacter();
  runtime.doAgentAction(characterID, 3990003, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.doesNotThrow(() => runtime.doAgentAction(characterID, 3990002, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.doesNotThrow(() => runtime.doAgentAction(characterID, STOCK_AGENT_ID, null));
});
