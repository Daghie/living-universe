"use strict";

// LU mission sample, hand-in and reward (spec SPEC-LU-missions-sample-20261109.md §8 R5/R7 + Test Orch
// controls). Sites are marked done with the dungeon runtime's own objective signal here; the real
// site play-through, the real courier drop-off and the instance
// teardown are in luMissionSampleSitesWorld.test.js.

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

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const lpWallet = require("../src/services/corporation/lpWalletState");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const registry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");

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

const STATION_ID = 60003925;
const CALDARI_NAVY = 1000035;
const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const CARGO_HOLD = itemStore.ITEM_FLAGS.CARGO_HOLD;
const GENERAL_MINING_HOLD = itemStore.ITEM_FLAGS.GENERAL_MINING_HOLD;
let nextCharacterID = 140000401;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Hand-in ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: 30001363,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function accept(characterID, agentID) {
  runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  const result = runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(runtime.getMissionRecord(characterID, agentID).runtimeStatus, "accepted", JSON.stringify(result));
  return runtime.getMissionRecord(characterID, agentID);
}

function stacks(characterID, locationID, flagID, typeID) {
  return itemStore.listContainerItems(characterID, locationID, flagID)
    .filter((item) => Number(item.typeID) === typeID);
}

function quantity(characterID, locationID, flagID, typeID) {
  return stacks(characterID, locationID, flagID, typeID)
    .reduce((sum, item) => sum + Number(item.stacksize ?? item.quantity ?? 1), 0);
}

function grant(characterID, locationID, flagID, typeID, amount) {
  const result = itemStore.grantItemsToOwnerLocation(characterID, locationID, flagID, [{ itemType: typeID, quantity: amount }]);
  assert.equal(result.success, true, JSON.stringify(result));
}

// The site service's own "objective done" signal on the private mission instance (not the GM
// shortcut, which also skips the hand-in cargo check).
function siteDone(characterID, agentID) {
  const instanceID = runtime.getMissionRecord(characterID, agentID).dungeonInstanceID;
  assert.ok(instanceID > 0, "accept created the private site instance");
  dungeonRuntime.markInstanceObjectiveSatisfied(instanceID);
}

function dockedSession(characterID) {
  const session = {
    characterID,
    stationid: STATION_ID,
    socket: { destroyed: false },
    sendNotification() {},
  };
  sessionRegistry.register(session);
  return session;
}

function wallet(characterID) {
  return {
    isk: Number(character.getCharacterRecord(characterID).balance || 0),
    lp: Number(lpWallet.getCharacterWalletLPBalance(characterID, CALDARI_NAVY) || 0),
  };
}

test.before(() => registry.register({ agentAuthority, missionAuthority }));
test.after(() => registry.unregister({ agentAuthority, missionAuthority }));

test("R5 courier: missing cargo is NOT complete; delivered cargo completes once, pays the stock table and is consumed", needsReference, async () => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990003);
  const dropoffID = mission.dropoffLocation.locationID;
  // Take the cargo out of every place the hand-in counts (a ship that is not docked at the drop-off).
  const ship = itemStore.getActiveShipItem(characterID);
  for (const item of stacks(characterID, STATION_ID, HANGAR, 3814)) {
    assert.equal(itemStore.moveItemToLocation(item.itemID, ship.itemID, CARGO_HOLD).success, true);
  }
  const before = wallet(characterID);
  const early = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990003));
  assert.equal(early.success, false, "cargo not at the drop-off: not complete");
  assert.deepEqual(wallet(characterID), before);
  // Deliver to the drop-off hangar.
  for (const item of stacks(characterID, ship.itemID, CARGO_HOLD, 3814)) {
    assert.equal(itemStore.moveItemToLocation(item.itemID, dropoffID, HANGAR).success, true);
  }
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990003));
  assert.equal(done.success, true, JSON.stringify(done));
  const after = wallet(characterID);
  const agentRecord = agentAuthority.getAgentByID(3990003);
  assert.equal(cents(after.isk - before.isk), cents(netIsk(characterID, agentRecord, mission.rewards.isk) +
    netIsk(characterID, agentRecord, mission.rewards.bonusIsk)), "stock minted agent reward, bonus inside the time, net of stock's taxes");
  assert.equal(after.lp - before.lp, mission.rewards.loyaltyPoints, "LP into the real Caldari Navy store");
  assert.equal(quantity(characterID, dropoffID, HANGAR, 3814), 0, "cargo consumed");
  assert.equal(runtime.getMissionRecord(characterID, 3990003), null);
  const twice = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990003));
  assert.equal(twice.success, false, "a second completion is refused");
  assert.deepEqual(wallet(characterID), after);
});

test("R5 mutant guard: a hand-in that skipped the drop-off check would pay with the cargo in the ship", needsReference, async () => {
  // Same as the first case's early hand-in, on its own: if the drop-off check were skipped this
  // completion would succeed. Kept separate so the mutant run names it.
  const characterID = newCharacter();
  accept(characterID, 3990003);
  const ship = itemStore.getActiveShipItem(characterID);
  for (const item of stacks(characterID, STATION_ID, HANGAR, 3814)) {
    itemStore.moveItemToLocation(item.itemID, ship.itemID, CARGO_HOLD);
  }
  const result = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990003));
  assert.equal(result.success, false);
  // Refused by the objective check itself (the settlement's cargo leg is a second guard behind it).
  assert.equal(result.errorMsg, "OBJECTIVES_NOT_COMPLETE");
});

test("R6 combat (site objective done): completes at the agent with the stock security reward", needsReference, async () => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990001);
  const before = wallet(characterID);
  assert.equal((await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990001))).success, false,
    "site not done: not complete");
  siteDone(characterID, 3990001);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990001));
  assert.equal(done.success, true, JSON.stringify(done));
  const after = wallet(characterID);
  assert.equal(after.isk - before.isk, 65000 + 80000);
  assert.equal(after.lp - before.lp, mission.rewards.loyaltyPoints);
});

test("R7 mining: 5,000 Banidine in the station item hangar completes", needsReference, async () => {
  const characterID = newCharacter();
  accept(characterID, 3990002);
  siteDone(characterID, 3990002);
  grant(characterID, STATION_ID, HANGAR, 28617, 4999);
  assert.equal((await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990002))).success, false, "4,999 is short");
  grant(characterID, STATION_ID, HANGAR, 28617, 1);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990002));
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(quantity(characterID, STATION_ID, HANGAR, 28617), 0, "ore consumed");
});

test("R7 mining: 5,000 Banidine in the cargo hold while docked at the agent completes (the green hand-in)", needsReference, async () => {
  const characterID = newCharacter();
  accept(characterID, 3990002);
  siteDone(characterID, 3990002);
  const ship = itemStore.getActiveShipItem(characterID);
  grant(characterID, ship.itemID, CARGO_HOLD, 28617, 5000);
  const session = dockedSession(characterID);
  try {
    const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990002));
    assert.equal(done.success, true, JSON.stringify(done));
  } finally {
    sessionRegistry.unregister(session);
  }
});

// Was a todo for M-3; #401 (on dev since b22) counts the ore, ice and gas holds for mining missions.
test("R7 mining: ore left only in the mining hold counts at hand-in (owner M-3, fixed by #401)", needsReference, async () => {
  const characterID = newCharacter();
  accept(characterID, 3990002);
  siteDone(characterID, 3990002);
  const ship = itemStore.getActiveShipItem(characterID);
  grant(characterID, ship.itemID, GENERAL_MINING_HOLD, 28617, 5000);
  const session = dockedSession(characterID);
  try {
    const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990002));
    assert.equal(done.success, true, "wanted: the mining hold counts like the cargo hold");
  } finally {
    sessionRegistry.unregister(session);
  }
});
