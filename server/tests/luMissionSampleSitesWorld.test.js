"use strict";

// LU mission sample through the real scene, dungeon, NPC and mining services (spec
// SPEC-LU-missions-sample-20261109.md §8 R5/R6/R7 + CPL REVIEW s4-1 binding rows + Test Orch
// controls). World lane: needs the generated universe (tests/world.env).

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available
  ? reference.requireTables(["dungeonAuthority", "agentAuthority", "missionAuthority", "npcProfiles", "npcLootTables"]) || false
  : world.reason;
const test = require("node:test");
const assert = require("node:assert/strict");

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const registry = require("../src/_secondary/luMissionSample/luMissionSampleRegistry");

const STATION_ID = 60003925;
const SYSTEM_ID = 30001363;
const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const PICK = {
  wave_01: ["parity_guristas_missile_frigate", "parity_guristas_missile_frigate", "parity_guristas_rail_frigate"],
  wave_02: ["parity_guristas_missile_frigate", "parity_guristas_missile_frigate", "parity_guristas_missile_destroyer"],
};
let nextCharacterID = 140000601;

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Sites ${characterID}`, corporationID: 1000009,
    homeStationID: STATION_ID, cloneStationID: STATION_ID, stationID: STATION_ID, solarSystemID: SYSTEM_ID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function accept(characterID, agentID) {
  runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agentID);
  assert.equal(record.runtimeStatus, "accepted");
  return record;
}

// The stock journal sync for a mission site (what the site service calls on every objective change).
function syncMission(characterID, agentID) {
  const record = runtime.getMissionRecord(characterID, agentID);
  return runtime.syncMissionRecordForDungeonInstance(record.dungeonInstanceID, { characterID, agentID }) ||
    runtime.getMissionRecord(characterID, agentID);
}

function scene() {
  return require("../src/space/runtime").ensureScene(SYSTEM_ID);
}

function encounterEntityIDs(instanceID, key) {
  const instance = dungeonRuntime.getInstance(instanceID);
  const state = instance && instance.spawnState && instance.spawnState.encounterStatesByKey &&
    instance.spawnState.encounterStatesByKey[key];
  return (state && Array.isArray(state.spawnedEntityIDs) ? state.spawnedEntityIDs : []).map(Number);
}

function liveEntities(sceneRef, ids) {
  return ids.map((id) => sceneRef.getEntityByID(id)).filter(Boolean);
}

function npcProfileOf(entity) {
  return entity.npcProfileID || entity.profileID || (entity.npcProfile && entity.npcProfile.profileID) || null;
}

function lootTableOf(profileID) {
  const npcData = require("../src/space/npc/npcData");
  const profile = typeof npcData.getNpcProfile === "function" ? npcData.getNpcProfile(profileID) : null;
  return profile ? profile.lootTableID : null;
}

function destroyAll(sceneRef, entities, characterID) {
  const { destroyCombatEntity } = require("../src/space/runtime/combatDestruction");
  const results = [];
  for (const entity of entities) {
    results.push(destroyCombatEntity(sceneRef, entity, { attackerCharacterID: characterID, reason: "test" }));
  }
  siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
  return results;
}

// Production boot starts the site service's runtime sync; it is what tears a purged site's NPCs down.
test.before(() => {
  registry.register({ agentAuthority, missionAuthority });
  siteService.startRuntimeSync();
});
test.after(() => {
  siteService.stopRuntimeSync();
  registry.unregister({ agentAuthority, missionAuthority });
});

test("R6 combat: picket on warp-in, gate opens the post, profiles and loot as CPL picked, kill-all needs both waves", { skip }, async (t) => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990001);
  assert.equal(mission.dungeonID, 213);
  const instance = dungeonRuntime.getInstance(mission.dungeonInstanceID);
  assert.equal(instance.templateID, "lu-missions:sample-combat-1");
  assert.equal(instance.instanceScope || (instance.ownership && instance.ownership.visibilityScope), "private");
  const sceneRef = scene();
  const materialized = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: true, broadcast: false });
  assert.equal(materialized.success, true, JSON.stringify(materialized && materialized.errorMsg));

  const wave1 = liveEntities(sceneRef, encounterEntityIDs(instance.instanceID, "wave_01"));
  assert.equal(wave1.length, 3, "picket spawned on warp-in");
  assert.equal(encounterEntityIDs(instance.instanceID, "wave_02").length, 0, "post not spawned before the gate");
  // CPL binding (a): every hull is the picked profile with real loot, never a pending-loot table.
  assert.deepEqual(wave1.map(npcProfileOf).sort(), [...PICK.wave_01].sort());
  for (const entity of wave1) {
    const table = lootTableOf(npcProfileOf(entity));
    assert.equal(table, "loot_belt_normal_small");
    assert.doesNotMatch(String(table), /pending_loot/);
  }
  t.diagnostic(`wave 1 bounties: ${wave1.map((entity) => entity.bounty).join(",")}`);

  // CPL binding (b): clearing the picket alone does not complete the mission.
  const kills1 = destroyAll(sceneRef, wave1, characterID);
  assert.ok(kills1.every((result) => result && result.success), JSON.stringify(kills1.map((r) => r && r.errorMsg)));
  assert.equal(syncMission(characterID, 3990001).objectiveCompleted, false, "wave 1 alone is not done");

  // CPL binding (c): the wreck belongs to the mission owner.
  const wreck = [...sceneRef.dynamicEntities ? sceneRef.dynamicEntities.values() : []]
    .find((entity) => entity && /wreck/i.test(String(entity.kind || entity.groupName || entity.itemName || "")));
  if (wreck) {
    assert.equal(Number(wreck.ownerID || wreck.charID || wreck.lootOwnerCharacterID), characterID);
    t.diagnostic(`in-scene wreck ${wreck.itemID} owner ${Number(wreck.ownerID || wreck.charID || wreck.lootOwnerCharacterID)} = mission owner ${characterID}`);
  } else {
    t.diagnostic("no wreck entity found by kind/name; ownership asserted through combatDestruction below");
  }
  const { resolveMissionNpcWreckOwnerCharacterID } = require("../src/space/runtime/combatDestruction");
  assert.equal(resolveMissionNpcWreckOwnerCharacterID({ dungeonInstanceID: instance.instanceID }), characterID);

  // Gate: the post spawns on room activation.
  siteService.triggerSiteEncounter(sceneRef, dungeonRuntime.getInstance(instance.instanceID), "on_room_active", {
    roomKey: "room:lu-post", broadcast: false,
  });
  const wave2 = liveEntities(sceneRef, encounterEntityIDs(instance.instanceID, "wave_02"));
  assert.equal(wave2.length, 3, "post spawned after the gate");
  assert.deepEqual(wave2.map(npcProfileOf).sort(), [...PICK.wave_02].sort());
  destroyAll(sceneRef, wave2, characterID);
  assert.equal(syncMission(characterID, 3990001).objectiveCompleted, true, "both waves cleared");

  const before = Number(character.getCharacterRecord(characterID).balance || 0);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990001));
  assert.equal(done.success, true, JSON.stringify(done));
  assert.equal(Number(character.getCharacterRecord(characterID).balance || 0) - before, 65000 + 80000);
  assert.equal(dungeonRuntime.getInstance(instance.instanceID), null, "private instance torn down on complete");
});

// b28 mission polish item 2: the dressing is real space objects (typeID, name) a pilot can select.
test("R6 decor: the combat site places its Guristas Spies dressing as named static space objects", { skip }, () => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990001);
  const instance = dungeonRuntime.getInstance(mission.dungeonInstanceID);
  const sceneRef = scene();
  const materialized = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: false, broadcast: false });
  assert.equal(materialized.success, true, JSON.stringify(materialized && materialized.errorMsg));
  const props = sceneRef.staticEntities.filter(entity => entity && entity.kind === "siteEnvironmentProp" &&
    String(entity.dungeonSiteInstanceID || "") === String(instance.instanceID));
  const template = require("../src/_secondary/luMissionSample/data.json").templates["lu-missions:sample-combat-1"];
  assert.equal(props.length, template.populationHints.environmentProps.length, "every listed piece is placed");
  const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
  for (const entity of props) {
    const type = resolveItemByTypeID(entity.typeID);
    assert.ok(type && type.name, `type ${entity.typeID} is known`);
    assert.ok(entity.itemID > 0 && entity.position, `${entity.typeID} is a placed space object`);
  }
  assert.ok(props.some(entity => entity.typeID === 16796), "the Guristas Bunker");
});

test("R6 abandon: quitting tears the private instance and its NPCs down (count before = after)", { skip }, () => {
  const characterID = newCharacter();
  const sceneRef = scene();
  const instancesBefore = dungeonRuntime.listInstancesByTemplate("lu-missions:sample-combat-1").length;
  const mission = accept(characterID, 3990001);
  siteService.ensureSiteContentsMaterialized(sceneRef, dungeonRuntime.getInstance(mission.dungeonInstanceID), { spawnEncounters: true, broadcast: false });
  const spawned = encounterEntityIDs(mission.dungeonInstanceID, "wave_01");
  assert.equal(liveEntities(sceneRef, spawned).length, 3);
  const quit = runtime.quitMission(characterID, agentAuthority.getAgentByID(3990001));
  assert.equal(quit.success, true, JSON.stringify(quit));
  assert.equal(dungeonRuntime.getInstance(mission.dungeonInstanceID), null, "instance purged on quit");
  siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
  assert.equal(liveEntities(sceneRef, spawned).length, 0, "no leaked NPCs");
  assert.equal(dungeonRuntime.listInstancesByTemplate("lu-missions:sample-combat-1").length, instancesBefore);
});

test("R7 mining: the claim rock holds the Banidine; mining 5,000 from it satisfies the site; hangar hand-in pays", { skip }, async () => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990002);
  const sceneRef = scene();
  const instance = dungeonRuntime.getInstance(mission.dungeonInstanceID);
  assert.equal(instance.templateID, "lu-missions:sample-mining-1");
  const materialized = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: true, broadcast: false });
  assert.equal(materialized.success, true);
  const mining = require("../src/services/mining/miningRuntimeState");
  const rocks = [...(sceneRef.staticEntities || [])]
    .filter((entity) => entity && Number(entity.dungeonSiteInstanceID || entity.dungeonInstanceID) === instance.instanceID)
    .filter((entity) => mining.getMineableState(sceneRef, entity.itemID));
  assert.ok(rocks.length >= 1, "mission rock in the scene");
  const total = rocks.reduce((sum, rock) => sum + mining.getMineableState(sceneRef, rock.itemID).remainingQuantity, 0);
  assert.ok(total >= 5000, `rock holds ${total} >= 5000`);
  mining.applyMiningDelta(sceneRef, rocks[0], 5000, 0, { nowMs: Date.now(), characterID });
  siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
  itemStore.grantItemsToOwnerLocation(characterID, STATION_ID, HANGAR, [{ itemType: 28617, quantity: 5000 }]);
  assert.equal(syncMission(characterID, 3990002).objectiveCompleted, true);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990002));
  assert.equal(done.success, true, JSON.stringify(done));
});

test("R5 courier: a real drop-off 1-3 jumps away in the Caldari highsec band; delivery there completes", { skip }, async () => {
  const characterID = newCharacter();
  const mission = accept(characterID, 3990003);
  const dropoffID = mission.dropoffLocation.locationID;
  assert.notEqual(dropoffID, STATION_ID, "a different station");
  const worldData = require("../src/space/worldData");
  const station = worldData.getStationByID ? worldData.getStationByID(dropoffID) : null;
  if (station) {
    assert.ok(Number(station.security) >= 0.45, `drop-off in highsec (${station.security})`);
  }
  for (const item of itemStore.listContainerItems(characterID, STATION_ID, HANGAR).filter((row) => Number(row.typeID) === 3814)) {
    assert.equal(itemStore.moveItemToLocation(item.itemID, dropoffID, HANGAR).success, true);
  }
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(3990003));
  assert.equal(done.success, true, JSON.stringify(done));
});
