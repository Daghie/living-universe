"use strict";

// LU mining rats through the real offer seam, scene, dungeon and NPC services.
// World lane: needs the generated universe (tests/world.env).

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available
  ? reference.requireTables(["dungeonAuthority", "agentAuthority", "missionAuthority", "npcProfiles"]) || false
  : world.reason;
const test = require("node:test");
const assert = require("node:assert/strict");

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");

let agent = null;
let framework = null;
let nextCharacterID = 140000951;

test.before(() => {
  if (skip) return;
  const securityBands = require("../src/space/securityBands");
  agent = agentAuthority.listAgents().find((row) => row.level === 1 && row.missionKind === "mining" &&
    row.isInSpace !== true && row.stationID > 0 && securityBands.getSecurityBand(row.solarSystemID) === "highsec");
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  siteService.startRuntimeSync();
});

// Accept the level 1 mission of one pocket and build its site.
function visit(dungeonID) {
  const full = miningCatalog.loadCatalog();
  const row = full.rows.find((entry) => entry.dungeonID === dungeonID && entry.level === 1);
  const catalog = { ...full, byLevel: new Map([[1, [row.contentID]]]) };
  if (framework) framework.uninstall();
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createMiningMissions({
    catalog,
    agentIndex: { get: () => ({ kind: "mining", level: 1, band: "highsec" }), buildCount: () => 1 },
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100 }),
  }));
  framework.install();
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Miner ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(record.contentID, row.contentID);
  const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
  const sceneRef = require("../src/space/runtime").ensureScene(Number(instance.solarSystemID) || agent.solarSystemID);
  const result = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: true, broadcast: false });
  assert.equal(result.success, true, JSON.stringify(result && result.errorMsg));
  // Every hostile ship of this site, by name.
  const rats = () => sceneRef.dynamicEntities ? [...sceneRef.dynamicEntities.values()] : [];
  const spawned = (key) => (dungeonRuntime.getInstance(record.dungeonInstanceID).spawnState
    ?.encounterStatesByKey?.[key]?.spawnedEntityIDs || []).map((id) => sceneRef.getEntityByID(Number(id))?.typeID);
  const tick = (nowMs) => siteService.tickSceneSiteBehaviors(sceneRef, { nowMs });
  return { record, rats, spawned, tick };
}

test("a timed pocket: two frigates on arrival, two more only after ten minutes", { skip }, () => {
  const site = visit(2710);
  const start = Date.now();
  site.tick(start + 1000);
  assert.deepEqual(site.spawned("rats_1"), [16877, 16886]);
  assert.deepEqual(site.spawned("rats_2"), []);
  site.tick(start + 300_000);
  assert.deepEqual(site.spawned("rats_2"), [], "not yet");
  site.tick(start + 700_000);
  assert.deepEqual(site.spawned("rats_2"), [2372, 16886]);
});
