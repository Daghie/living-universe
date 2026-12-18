"use strict";

// Mission builder v1 (#565): LU combat missions against the REAL stock paths (reference data, no world DB).
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 8 and 12 A/B/E.
//   - every gen: combat template resolves through dungeonAuthority.getTemplateByID AND getTemplateByIDReadOnly,
//     siteFamily "mission", with the LU sample switched off (12 E: zero stock edits);
//   - pay = stock (owner Q2 = A, 12 A): at a real ordinary Security agent of each level, the LU offer's ISK,
//     bonus and LP from the stock buildMissionRewards equal the median of every bound stock security mission's
//     stock rewards at that agent, for a pilot without and with Division Connections (coordinator 18 Nov).
//     b31 (owner order 54): L1 still pays the stock median; L2-L5 pay the LU level table, so the LU offer is the
//     stock median scaled by table / stock median (catalog pay[level].stock), and the window is the table's.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority") && reference.linked.includes("dungeonAuthority")
    ? false
    : reference.reason || "mission/dungeon reference tables absent",
};
// The pay test reads system security (static universe): world lane.
const world = referenceData.linkWorldData();
const needsWorld = { skip: world.available ? false : world.reason || "static world reference data absent" };

const CATALOG_PATH = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json");

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

test("every gen: combat template resolves through both stock lookups, mission family, sample off", needsReference, () => {
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  const sample = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");
  assert.equal(sample.isRegistered(), false, "sample switched off in this process");
  templateRegistry._testing.reset();
  const result = content.registerContent({ missionAuthority, templateRegistry });
  try {
    assert.ok(result.kinds.includes("combat"), `kinds ${result.kinds} faults ${result.faults}`);
    const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    for (const row of catalog.missions) {
      assert.ok(missionAuthority.getMissionByID(row.contentID), `content ${row.contentID}`);
      const full = dungeonAuthority.getTemplateByID(row.templateID);
      const readOnly = dungeonAuthority.getTemplateByIDReadOnly(row.templateID);
      assert.equal(full && full.siteFamily, "mission", row.templateID);
      assert.equal(readOnly && readOnly.templateID, row.templateID);
    }
  } finally {
    missionAuthority.registerExternalMissions([], {}, "luMissions");
    templateRegistry._testing.reset();
  }
});

test("LU combat pay == median of the stock security missions at the same agent (x the b31 level table), with and without Connections", needsWorld, (t) => {
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
  const runtime = require("../src/services/agent/agentMissionRuntime");
  const standingRuntime = require("../src/services/character/standingRuntime");
  const worldData = require("../src/space/worldData");
  const securityBands = require("../src/space/securityBands");
  const offerEvidence = require("../src/config/securityMissionOfferEvidence");
  const { createCombatMissions } = require("../src/_secondary/luMissions/combatMissions");
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  // The stock security missions this tree really offers at an agent: the stock selectable list (pack bindings when
  // installed, else the canonical encounter missions), kill missions of the agent's level only.
  const stockMissionsFor = (agent) => missionAuthority.listSelectableMissionIDsForAgent(agent)
    .map((missionID) => missionAuthority.getMissionByID(missionID))
    .filter((record) => record && !missionAuthority.isLuExternalMissionID(record.missionID) &&
      record.contentTemplate === "agent.missionTemplatizedContent_BasicKillMission");

  const originals = {
    negotiation: standingRuntime.getCharacterNegotiationRewardMultiplier,
    connections: standingRuntime.getCharacterDivisionConnectionsLpMultiplier,
  };
  let connections = 1;
  const compared = new Set();
  standingRuntime.getCharacterNegotiationRewardMultiplier = () => 1;
  standingRuntime.getCharacterDivisionConnectionsLpMultiplier = () => connections;
  try {
    const securityOf = (systemID) => worldData.getSolarSystemByID(systemID)?.security;
    for (const [level, band] of [[1, "highsec"], [2, "highsec"], [3, "highsec"], [4, "highsec"], [4, "lowsec"], [5, "lowsec"]]) {
      // A real ordinary Security agent of that level and band, with no captured TQ offer profile.
      const agent = agentAuthority.listAgents().find((row) => row.level === level && row.missionKind === "encounter" &&
        row.isInSpace !== true && missionAuthority.isOrdinarySecurityAgent(row) && !offerEvidence.getProfile(row) &&
        securityBands.getSecurityBand(row.solarSystemID) === band);
      assert.ok(agent, `an ordinary L${level} ${band} Security agent`);
      const combat = createCombatMissions({
        catalog,
        agentIndex: { get: () => ({ band, level, pirateKey: "guristas", solarSystemID: agent.solarSystemID }) },
        isOrdinarySecurityAgent: (row) => missionAuthority.isOrdinarySecurityAgent(row),
        securityOf,
        settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }),
        connectionsOf: (characterID, missionKind) => standingRuntime.getCharacterDivisionConnectionsLpMultiplier(characterID, missionKind),
      });
      for (const skill of [1, 1.25]) {
        connections = skill;
        const stock = stockMissionsFor(agent)
          .map((record) => runtime.buildMissionRewards(agent, false, record, 90000001, null, record.missionID));
        // The test store installs no security packs, so higher-level agents may offer no stock kill mission here
        // (their pay vs stock is a Gridcheck row on a real world); levels with a stock pool are compared.
        if (stock.length < 3) {
          t.diagnostic(`L${level} ${band}: only ${stock.length} stock kill missions at agent ${agent.agentID} in this tree - not compared`);
          continue;
        }
        compared.add(level);
        const offer = combat.offer(agent, 90000001, 0);
        const lu = runtime.buildMissionRewards(agent, false, offer, 90000001, null, offer.missionID);
        const where = `L${level} ${band} agent ${agent.agentID} connections ${skill}`;
        const pay = catalog.pay[level];
        const ref = pay.stock || pay;
        // Expected = the stock median at this agent x table / stock median; tolerance grows with the factor (rounding).
        const near = (luValue, field, stockField) => {
          const ratio = pay[field] / ref[field];
          const expected = median(stock.map((row) => row[stockField])) * ratio;
          assert.ok(Math.abs(luValue - expected) <= Math.max(1, Math.ceil(ratio)), `${where} ${stockField} ${luValue} vs ${expected}`);
        };
        near(lu.isk, "isk", "isk");
        near(lu.bonusIsk, "bonusISK", "bonusIsk");
        near(lu.loyaltyPoints, "baseLP", "loyaltyPoints");
        assert.equal(median(stock.map((row) => row.bonusTimeIntervalMinutes)), ref.bonusMinutes, `${where} stock window`);
        assert.equal(lu.bonusTimeIntervalMinutes, pay.bonusMinutes, `${where} window`);
      }
    }
    assert.ok(compared.has(1) && compared.has(2), `levels compared against stock: ${[...compared]}`);
  } finally {
    standingRuntime.getCharacterNegotiationRewardMultiplier = originals.negotiation;
    standingRuntime.getCharacterDivisionConnectionsLpMultiplier = originals.connections;
  }
});

// Stock retires "ordinary encounter" missions at ordinary Security agents (missionAuthority
// isRetiredOrdinaryEncounterMissionForAgent): such a record is dropped by missionRuntimeState and its site by
// dungeonRuntimeState. LU content IDs (910,000,000-910,999,999) are never legacy CCP encounters (LU port seam,
// docs/PORTING.md); a real stock retired encounter must stay retired.
test("an LU combat mission at an ordinary Security agent is not 'retired'; a stock retired encounter still is", needsReference, () => {
  const agentAuthority = require("../src/services/agent/agentAuthority");
  const missionAuthority = require("../src/services/agent/missionAuthority");
  const content = require("../src/_secondary/luMissions/content");
  const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  try {
    const agent = agentAuthority.listAgents().find((row) => row.level === 1 && row.missionKind === "encounter" &&
      row.isInSpace !== true && missionAuthority.isOrdinarySecurityAgent(row));
    assert.ok(agent, "an ordinary level 1 Security agent");
    const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    for (const row of catalog.missions.filter((mission) => mission.level === 1)) {
      const record = { contentID: row.contentID, dungeonID: 1, dungeonTemplateID: row.templateID,
        missionTemplateID: row.templateID, runtimeStatus: "accepted" };
      assert.equal(missionAuthority.isRetiredOrdinaryEncounterMissionForAgent(agent.agentID, row.contentID, record), false,
        `LU ${row.contentID} treated as a retired legacy encounter`);
    }
    // Control: some stock encounter mission is still retired at this agent.
    const payload = missionAuthority.getPayload() || {};
    const ids = Object.keys(payload.missionsByID || payload.missions || {});
    const retired = ids.find((id) => {
      const mission = missionAuthority.getMissionByID(id);
      return mission && String(mission.missionKind).toLowerCase() === "encounter" &&
        missionAuthority.isRetiredOrdinaryEncounterMissionForAgent(agent.agentID, id, null) === true;
    });
    assert.ok(retired, `a stock retired encounter exists among ${ids.length} missions`);
  } finally {
    missionAuthority.registerExternalMissions([], {}, "luMissions");
    templateRegistry._testing.reset();
  }
});
