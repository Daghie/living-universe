"use strict";

// Port 261223.2 (LU decision, 23 Dec): an agent holds one mission per pilot, so
// an LU offer takes the turn of stock's pick. luMissionsOfferSharePercent says how often: 50 by default, 100 = LU 1.0.2.
// Only regular agents give LU missions. The mix itself (order, repeats, restart): luMissionsOfferMix.test.js.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent or mission reference table absent",
};

const config = require("../src/config");
const runtime = require("../src/services/agent/agentMissionRuntime");
const seam = require("../src/_secondary/luMissions/stockSeam");

const PILOT = 140000901;
const AGENT = Object.freeze({ agentID: 3008416, agentTypeID: 2, divisionID: 22, level: 1, missionKind: "courier",
  factionID: 500001, stationID: 60003925, solarSystemID: 30001363, isInSpace: false });
const LU_MISSION = Object.freeze({ missionID: 910000001 });

function countLuTurns(asks, { agent = AGENT, share } = {}) {
  let called = 0;
  let offered = 0;
  const before = config.luMissionsOfferSharePercent;
  runtime.setExternalMissionHooks({ offerProvider: () => { called += 1; return LU_MISSION; } });
  if (share !== undefined) config.luMissionsOfferSharePercent = share;
  try {
    for (let i = 0; i < asks; i += 1) if (seam.offer(agent, PILOT, { history: [] }) === LU_MISSION) offered += 1;
  } finally {
    config.luMissionsOfferSharePercent = before;
    runtime.setExternalMissionHooks({});
  }
  assert.equal(offered, called, "stock's turn never reaches the LU generators (they reserve goods and count offers)");
  return offered;
}

test("ships at 50: about every second offer is LU's; 100 is every offer, as LU 1.0.2", needsReference, () => {
  const row = require("../src/config/schema/xeve").find((entry) => entry.key === "luMissionsOfferSharePercent");
  assert.ok(row, "the key is declared");
  assert.deepEqual([row.defaultValue, row.minValue, row.maxValue], [50, 0, 100]);
  assert.equal(config.luMissionsOfferSharePercent, 50);
  const half = countLuTurns(1000);
  assert.ok(half > 400 && half < 600, `the default gave ${half} of 1000`);
  assert.equal(countLuTurns(200, { share: 100 }), 200);
});

test("0: stock missions only; read live", needsReference, () => {
  assert.equal(countLuTurns(200, { share: 0 }), 0);
  assert.equal(countLuTurns(20, { share: 100 }), 20, "without a restart");
});

test("a share between is a share: LU and stock take turns, also for a pilot who only asks again", needsReference, () => {
  const half = countLuTurns(1000, { share: 50 });
  assert.ok(half > 400 && half < 600, `50 percent gave ${half} of 1000`);
  const fifth = countLuTurns(1000, { share: 20 });
  assert.ok(fifth > 120 && fifth < 280, `20 percent gave ${fifth} of 1000`);
});

test("a career agent (type 12) is stock's alone: no LU mission in place of its chain's part 1", needsReference, () => {
  for (const [divisionID, missionKind] of [[25, "courier"], [27, "mining"], [29, "encounter"]]) {
    assert.equal(countLuTurns(20, { agent: { ...AGENT, agentTypeID: 12, divisionID, missionKind }, share: 100 }), 0);
  }
});

// LU decision, 23 Dec: epic arc and COSMOS agents give EveJS's own missions only.
test("epic arc (10), COSMOS (8), storyline (6, 7) and research (4) agents never give an LU mission; 2, 5 and 9 do", needsReference, () => {
  const agents = require("../src/services/agent/agentAuthority").listAgentsAsBuilt();
  for (const [agentTypeID, expected] of [[10, 0], [8, 0], [6, 0], [7, 0], [4, 0], [2, 20], [5, 20], [9, 20]]) {
    const agent = agents.find((row) => row.agentTypeID === agentTypeID);
    assert.ok(agent, `an agent of type ${agentTypeID}`);
    assert.equal(countLuTurns(20, { agent, share: 100 }), expected, `type ${agentTypeID}, agent ${agent.agentID}`);
  }
});

test("an agent of a regular type with a mission list of its own is stock's alone", needsReference, (t) => {
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const shells = require("../src/_secondary/luMissions/shells");
  for (const missionKind of ["courier", "mining", "encounter"]) {
    const agent = { ...AGENT, missionKind };
    assert.equal(countLuTurns(20, { agent, share: 100 }), 20, `${missionKind}: control`);
    missionAuthority.registerExternalMissions([{ ...shells.SHORTAGE_DELIVERY_SHELL, missionID: 910100998 }],
      { [AGENT.agentID]: [910100998] }, "test-own-list");
    t.after(() => missionAuthority.registerExternalMissions([], {}, "test-own-list"));
    assert.equal(countLuTurns(20, { agent, share: 100 }), 0, missionKind);
    missionAuthority.registerExternalMissions([], {}, "test-own-list");
  }
});

// A stock offer the pilot already has is never replaced by an LU one. Asked the way a player asks.
test("a stock offer or mission the pilot holds stays, however often they ask while LU has every turn", needsReference, (t) => {
  const character = require("../src/services/character/characterState");
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const shells = require("../src/_secondary/luMissions/shells");
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  const { SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
  const share = config.luMissionsOfferSharePercent;
  t.after(() => {
    config.luMissionsOfferSharePercent = share;
    runtime.setExternalMissionHooks({});
    missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
    templateRegistry._testing.reset();
  });
  content.registerContent({ missionAuthority, templateRegistry, log: { info() {}, warn() {}, error() {}, err() {} } });
  const luMission = missionAuthority.getMissionByID(shells.SHORTAGE_DELIVERY_SHELL.missionID);
  assert.ok(luMission, "an LU supply mission is registered");
  const agent = agentAuthority.listAgents().find((entry) => Number(entry.agentTypeID) === 2 && Number(entry.level) === 1 &&
    Number(entry.stationID) > 0 && entry.isInSpace !== true && missionAuthority.isOrdinaryDistributionAgent(entry) &&
    missionAuthority.pickMissionForAgent(entry));
  assert.ok(agent, "a level 1 Distribution agent with stock missions exists");
  const newPilot = (characterID) => {
    assert.equal(character.writeCharacterRecord(characterID, {
      characterID, characterName: `Offer turn ${characterID}`, corporationID: 1000009,
      homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
      solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
    }).success, true);
    return characterID;
  };
  const say = (characterID, token) => assert.equal(runtime.doAgentAction(characterID, agent.agentID, token).success, true);
  const held = (characterID) => runtime.getMissionRecord(characterID, agent.agentID);
  const luHasEveryTurn = () => {
    config.luMissionsOfferSharePercent = 100;
    runtime.setExternalMissionHooks({ offerProvider: () => luMission });
  };

  const pilot = newPilot(140000902);
  say(pilot, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST); // no LU hook yet: stock's own offer
  const stockOffer = held(pilot);
  assert.ok(stockOffer, "stock offered a mission");
  assert.equal(missionAuthority.isLuExternalMissionID(stockOffer.contentID), false);

  luHasEveryTurn();
  for (let ask = 0; ask < 5; ask += 1) say(pilot, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  assert.equal(held(pilot).contentID, stockOffer.contentID, "the stock offer is still there");
  assert.equal(held(pilot).missionSequence, stockOffer.missionSequence, "and it is the same one");
  say(pilot, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  assert.equal(held(pilot).runtimeStatus, "accepted");
  say(pilot, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  assert.equal(held(pilot).missionSequence, stockOffer.missionSequence, "the same after Accept");

  // Control: a pilot without an offer does get the LU mission at this agent, so LU was ready to replace it above.
  const other = newPilot(140000903);
  say(other, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  assert.equal(missionAuthority.isLuExternalMissionID(held(other) && held(other).contentID), true);
});
