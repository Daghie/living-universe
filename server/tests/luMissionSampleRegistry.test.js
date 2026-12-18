"use strict";

// LU mission sample, registration (spec internal-docs/reviewers/missions/SPEC-LU-missions-sample-20261109.md
// §8 R1-R3 + Test Orch CRITERIA-LU-missions-sample-20261109.md controls + Perf C1-C3).
// Three new level 1 Caldari Navy agents at Sobaseki X - Moon 1 - Caldari Navy Assembly Plant, one
// agent-made mission each, registered once into the stock authorities. Flag off = nothing.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") &&
    reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "agentAuthority/missionAuthority reference tables absent",
};

const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const imageRequestResolver = require("../src/_secondary/image/imageRequestResolver");
const { resolveRuntimeImagesDir } = require("../src/gameStore/storeRoot");
const registry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");
const sampleService = require("../src/_secondary/luMissionSample/server");

const SAMPLE = registry.loadData();
const SAMPLE_AGENT_IDS = [3990001, 3990002, 3990003];
const SAMPLE_MISSION_IDS = [910000001, 910000002, 910000003];
const CALDARI_NAVY = 1000035;
const STATION_ID = 60003925;
const STOCK_CN_AGENT_ID = 3012018; // a real Caldari Navy agent (Perimeter), also a portrait source

const deps = () => ({
  agentAuthority,
  missionAuthority,
  registerPortraitSources: imageRequestResolver.registerPortraitSources,
});

function snapshotStock() {
  return {
    agents: agentAuthority.listAgentsAsBuilt().map((agent) => JSON.stringify(agent)),
    corpAgents: agentAuthority.listAgentsByCorporationID(CALDARI_NAVY).map((agent) => agent.agentID),
    stationAgents: agentAuthority.listAgentsByStationID(STATION_ID).map((agent) => agent.agentID),
    stockMissionList: missionAuthority.listMissionIDsForAgent(agentAuthority.getAgentByID(STOCK_CN_AGENT_ID)),
    missionPayloadCount: missionAuthority.getPayload().counts.missionCount,
  };
}

function withRegistered(fn) {
  registry.register(deps());
  try {
    return fn();
  } finally {
    registry.unregister(deps());
  }
}

test("flag off: the service is disabled, exec registers nothing and reads no data", (t) => {
  // The sample ships ON (owner Q4, 17 Nov); this row switches it off explicitly.
  const config = require("../src/config");
  const saved = config.luMissionSampleEnabled;
  config.luMissionSampleEnabled = false;
  t.after(() => { config.luMissionSampleEnabled = saved; });
  assert.equal(sampleService.enabled, false);
  assert.equal(sampleService.exec(), null);
  assert.equal(registry.isRegistered(), false);
  for (const agentID of SAMPLE_AGENT_IDS) {
    assert.equal(agentAuthority.getAgentByID(agentID), null);
  }
  for (const missionID of SAMPLE_MISSION_IDS) {
    assert.equal(missionAuthority.getMissionByID(missionID), null);
  }
  assert.equal(dungeonAuthority.getTemplateByID("lu-missions:sample-combat-1"), null);
  assert.equal(dungeonAuthority.getTemplateByIDReadOnly("lu-missions:sample-mining-1"), null);
});

test("R1: registered agents appear once, with the real Caldari Navy corp, faction and station", needsReference, () => {
  const before = snapshotStock();
  const buildsBefore = agentAuthority.getCacheBuildCount();
  withRegistered(() => {
    const built = agentAuthority.listAgentsAsBuilt();
    // Perf C2: one registration, at most one rebuild however many readers follow.
    agentAuthority.listAgentsAsBuilt();
    agentAuthority.getAgentByID(3990001);
    assert.equal(agentAuthority.getCacheBuildCount() - buildsBefore, 1);
    assert.equal(built.length, before.agents.length + 3);
    const kinds = {};
    for (const agentID of SAMPLE_AGENT_IDS) {
      const agent = agentAuthority.getAgentByID(agentID);
      assert.ok(agent, `agent ${agentID} registered`);
      assert.equal(agent.corporationID, CALDARI_NAVY);
      assert.equal(agent.factionID, 500001);
      assert.equal(agent.stationID, STATION_ID);
      assert.equal(agent.solarSystemID, 30001363);
      assert.equal(agent.level, 1);
      kinds[agent.missionKind] = agent.divisionID;
    }
    assert.deepEqual(kinds, { encounter: 24, mining: 23, courier: 22 });
    assert.deepEqual(
      agentAuthority.listAgentsByStationID(STATION_ID).map((agent) => agent.agentID).sort(),
      [...before.stationAgents, ...SAMPLE_AGENT_IDS].sort(),
    );
  });
});

test("R1 mutant guard: a registration without the cache drop would not be visible", needsReference, () => {
  // The seam's cache drop is what makes the agents visible. Reading the cache first, then
  // registering, must still show them (a seam that forgot `cache = null` fails here).
  agentAuthority.listAgentsAsBuilt();
  withRegistered(() => {
    assert.ok(agentAuthority.listAgentsAsBuilt().some((agent) => agent.agentID === 3990001));
  });
});

test("flag-off byte-identical control: stock agents, Caldari Navy and the station are unchanged after unregister", needsReference, () => {
  const before = snapshotStock();
  withRegistered(() => {
    // The stock Caldari Navy agents are byte-identical while the sample is registered too.
    const stockWhileRegistered = agentAuthority.listAgentsAsBuilt()
      .filter((agent) => !SAMPLE_AGENT_IDS.includes(agent.agentID))
      .map((agent) => JSON.stringify(agent));
    assert.deepEqual(stockWhileRegistered, before.agents);
    assert.deepEqual(
      missionAuthority.listMissionIDsForAgent(agentAuthority.getAgentByID(STOCK_CN_AGENT_ID)),
      before.stockMissionList,
    );
  });
  assert.deepEqual(snapshotStock(), before);
  // 261108.1 static agents plus the stock Visions / Blood-Stained Stars overlays on the b25 base.
  assert.equal(before.agents.length, 10966, "base agent count"); // stock 261126.2 static data: agentsByID 10941 -> 10966
});

test("ID-range-free control: no sample agent or mission ID exists in the static data", needsReference, () => {
  const staticAgents = agentAuthority.getPayload().agentsByID;
  for (const agentID of SAMPLE_AGENT_IDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(staticAgents, String(agentID)), false);
  }
  const staticMissions = missionAuthority.getPayload().missionsByID;
  for (const missionID of Object.keys(staticMissions)) {
    assert.equal(missionAuthority.isLuExternalMissionID(missionID), false, `static mission ${missionID} in LU range`);
  }
});

test("a registration can never shadow a CCP agent", needsReference, () => {
  const result = agentAuthority.registerExternalAgents([{ ...SAMPLE.agents[0], agentID: STOCK_CN_AGENT_ID, ownerName: "Impostor" }]);
  try {
    assert.deepEqual(result.refused, [STOCK_CN_AGENT_ID]);
    assert.notEqual(agentAuthority.getAgentByID(STOCK_CN_AGENT_ID).ownerName, "Impostor");
  } finally {
    agentAuthority.registerExternalAgents([]);
  }
});

test("R3: the missions resolve and each agent offers only its own", () => {
  withRegistered(() => {
    for (const missionID of SAMPLE_MISSION_IDS) {
      const mission = missionAuthority.getMissionByID(missionID);
      assert.ok(mission, `mission ${missionID}`);
      assert.equal(mission.nameID, 0, "no client name ID: plain text title");
      assert.ok(mission.localizedName.text.length > 0);
      assert.equal(Object.keys(mission.messages).length, 0, "no client message IDs");
    }
    assert.deepEqual(missionAuthority.listMissionIDsForAgent(agentAuthority.getAgentByID(3990001)), [910000001]);
    assert.deepEqual(missionAuthority.listMissionIDsForAgent(agentAuthority.getAgentByID(3990002)), [910000002]);
    assert.deepEqual(missionAuthority.listMissionIDsForAgent(agentAuthority.getAgentByID(3990003)), [910000003]);
    assert.equal(missionAuthority.getMissionByID(910000001).killMission.dungeonID, 213, "real client dungeon (C1)");
  });
});

test("R3 mutant guard: only the LU range is accepted; the retired generated range stays out", () => {
  const result = missionAuthority.registerExternalMissions([
    { ...SAMPLE.missions[0], missionID: 900000123 },
    { ...SAMPLE.missions[0], missionID: 2504 },
    { ...SAMPLE.missions[0], missionID: 911000000 },
  ], { 3990001: [900000123, 2504, 911000000] });
  try {
    assert.deepEqual(result.accepted, []);
    assert.deepEqual(result.refused.sort(), [2504, 900000123, 911000000].sort());
    assert.equal(missionAuthority.getMissionByID(900000123), null);
  } finally {
    missionAuthority.registerExternalMissions([], {});
  }
});

test("templates: the two lu-missions sites resolve only while registered, on real dungeons", () => {
  withRegistered(() => {
    const combat = dungeonAuthority.getTemplateByID("lu-missions:sample-combat-1");
    const mining = dungeonAuthority.getTemplateByIDReadOnly("lu-missions:sample-mining-1");
    assert.equal(combat.sourceDungeonID, 213);
    assert.equal(combat.siteFamily, "mission");
    assert.equal(mining.sourceDungeonID, 2449);
    assert.equal(mining.populationHints.objectiveTypeID, 28617);
    assert.ok(mining.populationHints.miningRocks.reduce((sum, rock) => sum + rock.quantity, 0) >= 5000);
    // Every spawn entry is keyed by an explicit profileID (CPL binding 1).
    for (const encounter of combat.populationHints.encounters) {
      for (const entry of encounter.spawnEntries) {
        assert.match(entry.profileID, /^parity_guristas_/);
        assert.equal(entry.spawnQuery, entry.profileID);
      }
    }
    combat.title = "mutated";
    assert.notEqual(dungeonAuthority.getTemplateByID("lu-missions:sample-combat-1").title, "mutated", "callers get a copy");
  });
  assert.equal(dungeonAuthority.getTemplateByID("lu-missions:sample-combat-1"), null);
});

test("R2: GetMultiOwnersEx answers the new agent's name from the server", () => {
  const ConfigService = require("../src/services/config/configService");
  const service = new ConfigService();
  withRegistered(() => {
    const result = JSON.stringify(service.Handle_GetMultiOwnersEx([[3990001]], {}));
    assert.match(result, /Haruki Kaalaki/);
    assert.match(result, /1373/);
  });
});

test("R2b: the portrait is borrowed from the named real agent; stock and missing sources unchanged", () => {
  const characterDir = path.join(resolveRuntimeImagesDir(), "Character");
  fs.mkdirSync(characterDir, { recursive: true });
  const sourceFile = path.join(characterDir, "3012022_256.jpg");
  fs.writeFileSync(sourceFile, "jpg");
  const defaultPath = imageRequestResolver.resolveImageRequest("/Character/1_256.jpg").filePath;
  try {
    assert.equal(imageRequestResolver.resolveImageRequest("/Character/3990001_256.jpg").filePath, defaultPath,
      "not registered: default portrait");
    withRegistered(() => {
      assert.equal(imageRequestResolver.resolveImageRequest("/Character/3990001_256.jpg").filePath, sourceFile);
      // Stock: the source agent still resolves to its own file.
      assert.equal(imageRequestResolver.resolveImageRequest("/Character/3012022_256.jpg").filePath, sourceFile);
      // Missing source file: default, no throw.
      assert.equal(imageRequestResolver.resolveImageRequest("/Character/3990002_256.jpg").filePath, defaultPath);
    });
  } finally {
    fs.rmSync(sourceFile, { force: true });
  }
});
