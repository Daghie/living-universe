"use strict";

// Mission builder v1 (#565), owner Q2 = A for mining: an LU mining mission pays exactly what the stock path pays a
// mining mission at the same agent (ISK, bonus, LP, bonus window), in high-sec and low-sec, at every level 1-4;
// and the luMissionsMiningRewardPercent knob scales ISK and bonus against that, whatever the server-wide
// payout multiplier is. Reference data (agents, missions) needed; skips without it.
//
// Finding recorded here: in the reference tree no stock mission record exists for the 40 mining pockets and the
// stock template pool of every Mining agent is empty, so there is no stock mining offer to compare with beyond the
// path itself: both sides are built by agentMissionRuntime.buildMissionRewards at the same real agent.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const world = referenceData.linkWorldData(); // only the world lane (EVEJS_TEST_WORLD=1) links the static universe
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agent or mission reference table absent",
};

const agentAuthority = require("../src/services/agent/agentAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const securityBands = require("../src/space/securityBands");
const needsWorld = { skip: world.available ? false : world.reason };
const config = require("../src/config");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");

const catalog = miningCatalog.loadCatalog();

// A mining mission as the stock path sees one: nothing authored, no fixed LP.
function stockShapedMining() {
  return { missionID: 1, missionKind: "mining", contentTemplate: "agent.missionTemplatizedContent_BasicMiningMission",
    missionRewards: null, fixedLpRewardAlpha: 0, fixedLpRewardOmega: 0, isStoryline: false, isEpicArc: false,
    isResearch: false, isGenericStoryline: false };
}

// One real mining agent per level (and per band when the static universe is linked: the world lane).
function realAgents() {
  const out = [];
  const all = agentAuthority.listAgentsAsBuilt().filter((agent) => agent.missionKind === "mining" && !agent.isInSpace);
  for (let level = 1; level <= 4; level += 1) {
    for (const band of world.available ? ["highsec", "lowsec"] : [null]) {
      const agent = all.find((row) => row.level === level && (!band || securityBands.getSecurityBand(row.solarSystemID) === band));
      if (agent) out.push({ agent, level, band });
    }
  }
  return out;
}

const tuple = (rewards) => [rewards.isk, rewards.bonusIsk, rewards.loyaltyPoints, rewards.bonusTimeIntervalMinutes];

test("LU mining offer pays exactly what the stock path pays at the same agent, levels 1-4, high-sec and low-sec", needsReference, () => {
  const agents = realAgents();
  assert.ok(agents.length >= 4, `real mining agents found (${agents.length})`);
  if (world.available) assert.ok(agents.some((entry) => entry.band === "lowsec"));
  for (const { agent, level, band } of agents) {
    for (const row of catalog.rows.filter((r) => r.level === level)) {
      const shell = catalog.shellByContentID.get(row.contentID);
      const lu = runtime.buildMissionRewards(agent, false, shell, null, null, shell.missionID);
      const stock = runtime.buildMissionRewards(agent, false, stockShapedMining(), null, null, 1);
      assert.deepEqual(tuple(lu), tuple(stock), `L${level} ${band} content ${row.contentID}`);
      assert.ok(lu.isk > 0 && lu.bonusIsk > 0 && lu.loyaltyPoints > 0);
    }
  }
});

test("low-sec pays more LP than high-sec at the same level by the stock security rule; ISK is the same", needsWorld, () => {
  const byKey = new Map(realAgents().map((entry) => [`${entry.level}:${entry.band}`, entry]));
  const shell = catalog.shells[0];
  let compared = 0;
  for (let level = 1; level <= 4; level += 1) {
    const high = byKey.get(`${level}:highsec`);
    const low = byKey.get(`${level}:lowsec`);
    if (!high || !low) continue;
    const a = runtime.buildMissionRewards(high.agent, false, shell, null, null, shell.missionID);
    const b = runtime.buildMissionRewards(low.agent, false, shell, null, null, shell.missionID);
    assert.equal(a.isk, b.isk);
    assert.ok(b.loyaltyPoints > a.loyaltyPoints, `L${level}: low-sec LP ${b.loyaltyPoints} > high-sec ${a.loyaltyPoints}`);
    compared += 1;
  }
  assert.ok(compared >= 3);
});

test("RewardPercent: authored ISK and bonus = percent of stock whatever the payout multiplier; LP stays stock", needsReference, (t) => {
  const saved = config.missionRewardMultiplier;
  t.after(() => { config.missionRewardMultiplier = saved; });
  const { agent } = realAgents().find((entry) => entry.level === 2);
  const index = createAgentIndex({ listAgents: () => [agent], securityBandOf: () => "highsec", pirateKeyOf: () => "guristas" });
  for (const multiplier of [1, 2, 0.5]) {
    config.missionRewardMultiplier = multiplier;
    const stock = runtime.buildMissionRewards(agent, false, stockShapedMining(), null, null, 1);
    for (const percent of [50, 150, 200]) {
      const generator = createMiningMissions({
        catalog, agentIndex: index, settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: percent }),
        rewardsFor: (agentRecord, mission) => runtime.buildMissionRewards(agentRecord, false, mission, null, null, mission.missionID),
        rewardMultiplier: () => runtime.resolveMissionRewardMultiplier(),
      });
      const offer = generator.offer(agent, 90000001, 20410 * 86400000);
      assert.ok(offer.missionRewards, "authored");
      const paid = runtime.buildMissionRewards(agent, false, offer, null, null, offer.missionID);
      const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) <= 2,
        `${what} x${multiplier} ${percent}%: ${actual} vs ${expected}`);
      near(paid.isk, stock.isk * percent / 100, "ISK");
      near(paid.bonusIsk, stock.bonusIsk * percent / 100, "bonus");
      assert.equal(paid.loyaltyPoints, stock.loyaltyPoints, "LP stays the stock figure");
    }
  }
});

// Division Connections (LP) and Negotiation (ISK) are keyed on the AGENT's kind, not the mission, so a pilot with the
// skills gets the same uplift from an LU mining mission as from a stock one.
test("a pilot with Mining Connections V and Negotiation V is paid the same by LU and stock, and more than without skills", needsReference, () => {
  const skills = require("../src/services/skills/skillState");
  const characterState = require("../src/services/character/characterState");
  const { agent } = realAgents().find((entry) => entry.level === 3);
  const make = (characterID, levels) => {
    assert.equal(characterState.writeCharacterRecord(characterID, { characterID, characterName: `Skilled ${characterID}`,
      corporationID: 1000009, homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
      solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [] }).success, true);
    if (levels) skills.grantCharacterSkillLevels(characterID, levels);
    skills.clearCachedCharacterSkillMaps();
  };
  make(140001201, null);
  make(140001202, [{ typeID: 3893, level: 5 }, { typeID: 3356, level: 5 }]);
  const shell = catalog.shells[0];
  const paid = (characterID, mission) => runtime.buildMissionRewards(agent, false, mission, characterID, null, mission.missionID);
  const plainStock = paid(140001201, stockShapedMining());
  const skilledStock = paid(140001202, stockShapedMining());
  const plainLu = paid(140001201, shell);
  const skilledLu = paid(140001202, shell);
  assert.deepEqual(tuple(plainLu), tuple(plainStock));
  assert.deepEqual(tuple(skilledLu), tuple(skilledStock));
  assert.ok(skilledLu.loyaltyPoints > plainLu.loyaltyPoints, `Mining Connections raises LP (${skilledLu.loyaltyPoints} > ${plainLu.loyaltyPoints})`);
  assert.ok(skilledLu.isk > plainLu.isk, `Negotiation raises ISK (${skilledLu.isk} > ${plainLu.isk})`);
});
