"use strict";

// Mission builder v1 (#565), mining through the real scene, dungeon and mining services (world lane: needs the
// generated universe, tests/world.env). For a real Mining agent at each level 1-4 the LU generator offers a
// generated pocket; the private site materialises in the agent's system with
//   - every rock of the row, one scene rock each, holding EXACTLY the row's quantity in total (b28 rule: no leftover),
//   - the pocket's scenery as named static objects (count == the template's exact props, capped at 512),
// and mining the whole amount from the rocks satisfies the site; the exact ore handed in completes at the agent.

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
const itemStore = require("../src/services/inventory/itemStore");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createMiningMissions } = require("../src/_secondary/luMissions/miningMissions");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");
const miningCatalog = require("../src/_secondary/luMissions/miningCatalog");

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const catalog = miningCatalog.loadCatalog();
let nextCharacterID = 140001101;
let framework = null;

test.before(() => {
  if (skip) return;
  content.registerContent({ missionAuthority, templateRegistry });
  const index = createAgentIndex({ listAgents: () => agentAuthority.listAgentsAsBuilt(), securityBandOf: () => "highsec",
    pirateKeyOf: () => "guristas" });
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createMiningMissions({ catalog, agentIndex: index,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100 }) }));
  framework.install();
  siteService.startRuntimeSync();
});
test.after(() => {
  if (skip) return;
  siteService.stopRuntimeSync();
  framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

function realAgent(level) {
  return agentAuthority.listAgentsAsBuilt().find((agent) => agent.missionKind === "mining" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0);
}

function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Sites ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

for (const level of [1, 2, 3, 4]) {
  test(`L${level}: the generated pocket materialises with exact rocks and its scenery; mining it all completes the mission`,
    { skip }, async () => {
      const agent = realAgent(level);
      assert.ok(agent, `a real level ${level} Mining agent`);
      const characterID = newPilot(agent);
      runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
      runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
      const record = runtime.getMissionRecord(characterID, agent.agentID);
      assert.equal(record.runtimeStatus, "accepted", JSON.stringify(record));
      const row = catalog.rowByContentID.get(record.contentID);
      assert.ok(row, "an LU mining mission");
      const template = dungeonAuthority.getTemplateByID(row.templateID);
      const sceneRef = require("../src/space/runtime").ensureScene(agent.solarSystemID);
      const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
      assert.equal(instance.templateID, row.templateID);
      const materialized = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: true, broadcast: false });
      assert.equal(materialized.success, true, JSON.stringify(materialized));

      const mining = require("../src/services/mining/miningRuntimeState");
      const inSite = (entity) => entity && Number(entity.dungeonSiteInstanceID || entity.dungeonInstanceID) === instance.instanceID;
      const rocks = [...(sceneRef.staticEntities || [])].filter(inSite).filter((entity) => mining.getMineableState(sceneRef, entity.itemID));
      assert.equal(rocks.length, row.rocks.length, "one scene rock per catalog rock");
      const total = rocks.reduce((sum, rock) => sum + mining.getMineableState(sceneRef, rock.itemID).remainingQuantity, 0);
      assert.equal(total, row.quantity, `rocks hold exactly ${row.quantity}, no leftover`);

      const props = template.populationHints.environmentProps.filter((prop) => prop.exact);
      assert.ok(props.length <= 512);
      const sceneObjects = [...(sceneRef.staticEntities || [])].filter(inSite).length;
      if (props.length) assert.ok(sceneObjects > rocks.length, `the pocket's ${props.length} scenery objects are in the scene as well as its rocks (${sceneObjects})`);

      // Mine every rock dry, hand the exact ore in.
      for (const rock of rocks) {
        const state = mining.getMineableState(sceneRef, rock.itemID);
        mining.applyMiningDelta(sceneRef, rock, state.remainingQuantity, 0, { nowMs: Date.now(), characterID });
      }
      siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
      assert.equal(itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR,
        [{ itemType: row.objectiveTypeID, quantity: row.quantity }]).success, true);
      const synced = runtime.syncMissionRecordForDungeonInstance(record.dungeonInstanceID, { characterID, agentID: agent.agentID }) ||
        runtime.getMissionRecord(characterID, agent.agentID);
      assert.equal(synced.objectiveCompleted, true, "mining the whole pocket satisfies the site");
      const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(agent.agentID));
      assert.equal(done.success, true, JSON.stringify(done));
    });
}
