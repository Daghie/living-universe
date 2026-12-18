"use strict";

// A stock agent mission completes and pays when the completing pilot earns standing.
// The 261108.1 merge dropped missionRewardSettlementState's gameStore require while the
// standing leg still flushed the characters table through it: a ReferenceError, caught and
// answered as MISSION_REWARD_STANDING_FLUSH_FAILED, so no normal agent mission could complete.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent/mission reference tables absent",
};

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");

// Stock nets each ISK leg on its own (missionRewardSettlementState.lockRecipientTax): the agent's Safe Security share
// first, then the pilot's corporation tax (11% for NPC corp 1000009 on a leg of 100,000 ISK or more, once _local/sde
// supplies the corporation rows). The expected pay is what stock nets, per leg, in cents (as 699cfa08d), so the row
// does not depend on this reward staying under the tax threshold (R11 note, 21 Nov).
const { computeAgentMissionSecurityTax } = require("../src/services/security/securityTax");
const { CORPORATION_TAX_CURRENCY, computeCorporationTax, resolveCorporationTaxProfile } =
  require("../src/services/corporation/corporationTax");
function netIsk(characterID, agentRecord, gross) {
  const afterSecurity = computeAgentMissionSecurityTax(agentRecord, gross).net;
  return computeCorporationTax(resolveCorporationTaxProfile(characterID), CORPORATION_TAX_CURRENCY.ISK, afterSecurity).net;
}
const cents = (value) => Math.round(Number(value) * 100);

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
let nextCharacterID = 140000901;

function stockCourierAgent() {
  // A real level 1 Distribution agent docked in a station: the stock courier flow, nothing LU.
  return agentAuthority.listAgentsAsBuilt().find((agent) =>
    agent.missionKind === "courier" && agent.level === 1 && agent.isInSpace !== true &&
    agent.stationID > 0 && agent.agentID < 3990000);
}

function newCharacter(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Standing flush ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

test("a stock courier mission with standing gains completes, pays and consumes the cargo", needsReference, async () => {
  const agent = stockCourierAgent();
  assert.ok(agent, "a stock L1 Distribution agent exists");
  const characterID = newCharacter(agent);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const mission = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(mission && mission.runtimeStatus, "accepted");
  const standing = runtime.getStandingGainsForMission(characterID, agent.agentID);
  assert.ok(standing && JSON.stringify(standing) !== "{}",
    `the mission grants standing: ${JSON.stringify(standing)}`);
  const typeID = mission.cargo.typeID;
  const dropoffID = mission.dropoffLocation.locationID;
  // The cargo waits in the pickup hangar; carry it to the drop-off.
  for (const item of itemStore.listContainerItems(characterID, mission.pickupLocation.locationID, HANGAR)
    .filter((row) => Number(row.typeID) === typeID)) {
    assert.equal(itemStore.moveItemToLocation(item.itemID, dropoffID, HANGAR).success, true);
  }
  const before = Number(character.getCharacterRecord(characterID).balance || 0);
  const done = await runtime.completeMission(characterID, agent);
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(cents(Number(character.getCharacterRecord(characterID).balance || 0) - before),
    cents(netIsk(characterID, agent, mission.rewards.isk) + netIsk(characterID, agent, mission.rewards.bonusIsk)),
    "stock pays the reward, net of stock's taxes");
  assert.equal(runtime.getMissionRecord(characterID, agent.agentID), null);
});
