"use strict";

// Mission builder v1 (#565): LU combat missions through the real offer seam, scene, dungeon and NPC services.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 8 (world lane) and 13 F3.
// World lane: needs the generated universe (tests/world.env). One real high-sec level 1 Security agent in a
// Guristas system; the generator is given a one-mission catalog per test so the job under test is offered.
//   clear   waves spawn on warp-in / room activation / previous wave cleared; all dead -> objective done;
//           decor is placed as named static objects; complete pays the authored stock median.
//   destroy only the target structure dies -> objective done while guards still live.
//   recover killing the commander arms the item container (stock container_on_trigger_kill) -> objective
//           done; with the item at the agent's station the mission completes.

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available
  ? reference.requireTables(["dungeonAuthority", "agentAuthority", "missionAuthority", "npcProfiles", "npcLootTables"]) || false
  : world.reason;
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const character = require("../src/services/character/characterState");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const { createCombatMissions } = require("../src/_secondary/luMissions/combatMissions");
const contentIds = require("../src/_secondary/luMissions/contentIds");

const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated",
  "combat.json"), "utf8"));
const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
const CLEAR_ID = contentIds.combatContentID({ design: 0, factionKey: "guristas", level: 1 }); // Listening Post (1 room at L1 since b31 C4)
const DESTROY_ID = contentIds.combatContentID({ design: 4, factionKey: "guristas", level: 1 }); // Supply Cache, target
const RECOVER_ID = contentIds.combatContentID({ design: 5, factionKey: "guristas", level: 1 }); // Supply Cache, item
let nextCharacterID = 140000801;
let agent = null;
let framework = null;

function findAgent() {
  const securityBands = require("../src/space/securityBands");
  const pirates = require("../src/space/npc/pirateFactionPolicy");
  return agentAuthority.listAgents().find((row) => row.level === 1 && row.missionKind === "encounter" &&
    row.isInSpace !== true && row.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(row) &&
    securityBands.getSecurityBand(row.solarSystemID) === "highsec" &&
    pirates.resolvePirateFactionKeyForSystem(row.solarSystemID) === "guristas") || null;
}

function useMission(contentID) {
  if (framework) framework.uninstall();
  const catalog = { ...CATALOG, missions: CATALOG.missions.filter((row) => row.contentID === contentID) };
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  framework.addGenerator(createCombatMissions({
    catalog,
    agentIndex: { get: () => ({ band: "highsec", level: catalog.missions[0].level, pirateKey: "guristas", solarSystemID: agent.solarSystemID }) },
    isOrdinarySecurityAgent: () => true,
    securityOf: () => 0.9,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }),
  }));
  framework.install();
}

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Combat ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function accept(characterID, contentID) {
  useMission(contentID);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
  runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  assert.equal(record.contentID, contentID);
  assert.equal(record.runtimeStatus, "accepted");
  assert.equal(record.dungeonTemplateID, contentIds.templateIDForContent(contentID));
  return record;
}

function syncMission(characterID) {
  const record = runtime.getMissionRecord(characterID, agent.agentID);
  return runtime.syncMissionRecordForDungeonInstance(record.dungeonInstanceID, { characterID, agentID: agent.agentID }) ||
    runtime.getMissionRecord(characterID, agent.agentID);
}

// The stock runtime may place a mission site in a nearby system, so the scene is the site's own system.
function scene(solarSystemID = agent.solarSystemID) {
  return require("../src/space/runtime").ensureScene(solarSystemID);
}

function encounterEntityIDs(instanceID, key) {
  const instance = dungeonRuntime.getInstance(instanceID);
  const state = instance && instance.spawnState && instance.spawnState.encounterStatesByKey &&
    instance.spawnState.encounterStatesByKey[key];
  return (state && Array.isArray(state.spawnedEntityIDs) ? state.spawnedEntityIDs : []).map(Number);
}

function live(sceneRef, ids) {
  return ids.map((id) => sceneRef.getEntityByID(id)).filter(Boolean);
}

function destroy(sceneRef, entities, characterID) {
  const { destroyCombatEntity } = require("../src/space/runtime/combatDestruction");
  for (const entity of entities) {
    const result = destroyCombatEntity(sceneRef, entity, { attackerCharacterID: characterID, reason: "test" });
    assert.ok(result && result.success, JSON.stringify(result && result.errorMsg));
  }
  siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
}

function materialize(record) {
  const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
  assert.ok(instance, `site instance ${record.dungeonInstanceID}`);
  const sceneRef = scene(Number(instance.solarSystemID) || agent.solarSystemID);
  const result = siteService.ensureSiteContentsMaterialized(sceneRef, instance, { spawnEncounters: true, broadcast: false });
  assert.equal(result.success, true, JSON.stringify(result && result.errorMsg));
  return { sceneRef, instance };
}

function templateFor(contentID) {
  return templateRegistry.getTemplate(contentIds.templateIDForContent(contentID));
}

test.before(() => {
  if (skip) return;
  agent = findAgent();
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
  siteService.startRuntimeSync();
});
test.after(() => {
  if (skip) return;
  siteService.stopRuntimeSync();
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, "luMissions");
  templateRegistry._testing.reset();
});

test("clear: waves by trigger, decor placed, every wave dead -> done, complete pays the stock median", { skip }, async () => {
  assert.ok(agent, "a high-sec L1 Security agent in a Guristas system");
  const characterID = newCharacter();
  const record = accept(characterID, CLEAR_ID);
  assert.equal(record.rewards.isk, CATALOG.pay[1].isk);
  assert.equal(record.rewards.bonusIsk, CATALOG.pay[1].bonusISK);
  assert.equal(record.rewards.loyaltyPoints, Math.round(CATALOG.pay[1].baseLP * (1.6288 - 0.9)));
  const site = templateFor(CLEAR_ID);
  const { sceneRef, instance } = materialize(record);

  const props = sceneRef.staticEntities.filter((entity) => entity && entity.kind === "siteEnvironmentProp" &&
    String(entity.dungeonSiteInstanceID || "") === String(instance.instanceID));
  const entryProps = site.populationHints.environmentProps.filter((prop) => prop.roomKey === site.entryRoomKey);
  assert.ok(props.length >= entryProps.length && props.length > 0, `decor placed (${props.length})`);

  // b31 (C4 layouts per level + patterns): the waves come by their own triggers, whatever the site's shape.
  const encounters = site.populationHints.encounters;
  for (const encounter of encounters) {
    if (encounter.trigger !== "on_load") {
      assert.equal(encounterEntityIDs(instance.instanceID, encounter.key).length, 0, `${encounter.key} (${encounter.trigger}) waits for its trigger`);
    }
  }
  const nowMs = { value: Date.now() };
  encounters.forEach((encounter, index) => {
    if (!encounterEntityIDs(instance.instanceID, encounter.key).length) {
      if (encounter.trigger === "on_room_active") {
        siteService.triggerSiteEncounter(sceneRef, dungeonRuntime.getInstance(instance.instanceID), "on_room_active", {
          roomKey: encounter.roomKey, broadcast: false,
        });
      } else {
        siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += ((encounter.delaySeconds || 0) + 5) * 1000 });
      }
    }
    const ships = live(sceneRef, encounterEntityIDs(instance.instanceID, encounter.key));
    assert.equal(ships.length, encounter.spawnEntries.length, `${encounter.key} (${encounter.trigger}) spawned whole`);
    if (index < encounters.length - 1) assert.equal(syncMission(characterID).objectiveCompleted, false, `not done while ${encounter.key} lives`);
    destroy(sceneRef, ships, characterID);
    siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += 1000 });
  });
  assert.equal(syncMission(characterID).objectiveCompleted, true, "every wave dead");

  const before = Number(character.getCharacterRecord(characterID).balance || 0);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(agent.agentID));
  assert.equal(done.success, true, JSON.stringify(done));
  let gained = 0;
  for (let tries = 0; tries < 30 && gained === 0; tries += 1) {
    gained = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    if (gained === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(gained, CATALOG.pay[1].isk + CATALOG.pay[1].bonusISK);
});

// b31 (R18, after C4): the multi-room path - gate -> on_room_active -> commander - on an L3 classic site of 2+ rooms.
test("clear on a multi-room L3 classic site: later rooms wait for their gate, waves by trigger, done, pays the L3 table", { skip }, async () => {
  const row = CATALOG.missions.find((m) => m.job === "clear" && m.level === 3 && m.factionKey === "guristas" &&
    CATALOG.sites[m.site].pattern === "classic" && CATALOG.sites[m.site].rooms.length >= 2);
  assert.ok(row, "an L3 classic clear site with 2+ rooms");
  const characterID = newCharacter();
  const record = accept(characterID, row.contentID);
  assert.equal(record.rewards.isk, CATALOG.pay[3].isk);
  const site = templateFor(row.contentID);
  const { sceneRef, instance } = materialize(record);
  const encounters = site.populationHints.encounters;
  const gated = encounters.filter((encounter) => encounter.trigger === "on_room_active");
  assert.ok(gated.length >= 1, "at least one room behind a gate");
  // A clear job: each gate stays locked until every wave of its pocket is dead.
  const gateTo = (roomKey) => Object.values(dungeonRuntime.getInstance(instance.instanceID).gateStatesByKey)
    .find((gate) => gate.destinationRoomKey === roomKey).state;
  for (const encounter of gated) assert.equal(gateTo(encounter.roomKey), "locked", `gate to ${encounter.roomKey} starts locked`);
  for (const encounter of encounters) {
    if (encounter.trigger !== "on_load") {
      assert.equal(encounterEntityIDs(instance.instanceID, encounter.key).length, 0, `${encounter.key} (${encounter.trigger}) waits`);
    }
  }
  const nowMs = { value: Date.now() };
  encounters.forEach((encounter, index) => {
    if (!encounterEntityIDs(instance.instanceID, encounter.key).length) {
      if (encounter.trigger === "on_room_active") {
        // the room's waves stay away until the gate is used
        assert.equal(encounterEntityIDs(instance.instanceID, encounter.key).length, 0, `${encounter.key} before its gate`);
        siteService.triggerSiteEncounter(sceneRef, dungeonRuntime.getInstance(instance.instanceID), "on_room_active", {
          roomKey: encounter.roomKey, broadcast: false,
        });
      } else {
        siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += ((encounter.delaySeconds || 0) + 5) * 1000 });
      }
    }
    const ships = live(sceneRef, encounterEntityIDs(instance.instanceID, encounter.key));
    assert.equal(ships.length, encounter.spawnEntries.length, `${encounter.key} (${encounter.trigger}) spawned whole`);
    if (index < encounters.length - 1) assert.equal(syncMission(characterID).objectiveCompleted, false, `not done while ${encounter.key} lives`);
    const next = gated.find((entry) => entry.roomKey !== encounter.roomKey && encounters.indexOf(entry) > index);
    if (next) assert.equal(gateTo(next.roomKey), "locked", `gate to ${next.roomKey} locked while ${encounter.key} lives`);
    destroy(sceneRef, ships, characterID);
    siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += 1000 });
    const following = encounters[index + 1];
    if (following && following.roomKey !== encounter.roomKey) {
      assert.equal(gateTo(following.roomKey), "unlocked", `gate to ${following.roomKey} opens once the pocket is clear`);
    }
  });
  assert.equal(syncMission(characterID).objectiveCompleted, true, "every wave dead");
  const before = Number(character.getCharacterRecord(characterID).balance || 0);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(agent.agentID));
  assert.equal(done.success, true, JSON.stringify(done));
  let gained = 0;
  for (let tries = 0; tries < 30 && gained === 0; tries += 1) {
    gained = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    if (gained === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Stock nets each ISK leg on its own (security share, then the pilot's corporation tax: the NPC corp withholds its rate
  // from a leg of 100,000 ISK or more, which the L3 table's legs are) - the same net luMissionsCombatFlow checks.
  const { computeAgentMissionSecurityTax } = require("../src/services/security/securityTax");
  const { CORPORATION_TAX_CURRENCY, computeCorporationTax, resolveCorporationTaxProfile } =
    require("../src/services/corporation/corporationTax");
  const agentRecord = agentAuthority.getAgentByID(agent.agentID);
  const net = (gross) => computeCorporationTax(resolveCorporationTaxProfile(characterID), CORPORATION_TAX_CURRENCY.ISK,
    computeAgentMissionSecurityTax(agentRecord, gross).net).net;
  assert.equal(Math.round(gained * 100), Math.round((net(CATALOG.pay[3].isk) + net(CATALOG.pay[3].bonusISK)) * 100),
    `paid the L3 table net of stock taxes (${gained})`);
});

// Stock retires "ordinary encounter" missions at ordinary Security agents unless they are golden, scripted,
// chained or on the agent's own list (missionAuthority.isRetiredOrdinaryEncounterMissionForAgent); LU content IDs
// must never count as retired, or the offer is refused and an accepted record and its site are dropped.
test("an LU combat mission at a stock Security agent is never a retired legacy encounter", { skip }, () => {
  const characterID = newCharacter();
  const record = accept(characterID, CLEAR_ID);
  assert.equal(missionAuthority.isRetiredOrdinaryEncounterMissionForAgent(agent.agentID, CLEAR_ID, record), false);
  const missionState = require("../src/services/agent/missionRuntimeState");
  const snapshot = missionState.getCharacterStateSnapshot(characterID);
  const saved = snapshot && snapshot.missionsByAgentID && snapshot.missionsByAgentID[String(agent.agentID)];
  assert.equal(saved && saved.contentID, CLEAR_ID, "the accepted record is kept");
  assert.ok(dungeonRuntime.getInstance(record.dungeonInstanceID), "and its site");
  assert.equal(runtime.quitMission(characterID, agentAuthority.getAgentByID(agent.agentID)).success, true);
});

// a Beacon Race reinforcement is timed, but never lands while the room is full.
test("beacon race: timed waves wait while the room is full and come once it is thinned", { skip }, () => {
  const total = (m) => CATALOG.sites[m.site].waves.reduce((sum, wave) => sum + wave.ships.length, 0);
  const row = CATALOG.missions.find((m) => m.base === "beaconRace" && m.job === "clear" && m.level === 1 &&
    m.factionKey === "guristas" && total(m) > 6);
  assert.ok(row, "an L1 beacon race bigger than its ceiling");
  const characterID = newCharacter();
  const record = accept(characterID, row.contentID);
  const { sceneRef, instance } = materialize(record);
  const encounters = templateFor(row.contentID).populationHints.encounters;
  const alive = () => encounters.flatMap((encounter) => live(sceneRef, encounterEntityIDs(instance.instanceID, encounter.key)));
  const spawned = () => encounters.filter((encounter) => encounterEntityIDs(instance.instanceID, encounter.key).length).length;
  let nowMs = Date.now();
  for (let tick = 0; tick < 6; tick += 1) siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs += 120000 });
  assert.ok(alive().length <= 6, `${alive().length} ships on grid`);
  assert.ok(spawned() < encounters.length, "a reinforcement is held back");
  for (let tick = 0; tick < 12 && spawned() < encounters.length; tick += 1) {
    destroy(sceneRef, alive(), characterID);
    siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs += 120000 });
    assert.ok(alive().length <= 6, `${alive().length} ships on grid`);
  }
  assert.equal(spawned(), encounters.length, "every wave arrives in the end");
  assert.equal(runtime.quitMission(characterID, agentAuthority.getAgentByID(agent.agentID)).success, true);
});

test("destroy: the target structure alone completes the job while its guards still live", { skip }, () => {
  const characterID = newCharacter();
  const record = accept(characterID, DESTROY_ID);
  const { sceneRef, instance } = materialize(record);
  const site = templateFor(DESTROY_ID);
  const first = site.populationHints.encounters[0];
  const spawned = live(sceneRef, encounterEntityIDs(instance.instanceID, first.key));
  const target = spawned.find((entity) => String(entity.dungeonSiteContentKey || "") === "lu-target");
  assert.ok(target, "the target structure is in space");
  assert.match(String(target.itemName), / \[DESTROY\]$/, "its name in the overview says what to do");
  assert.ok(spawned.length > 1, "with guards");
  // The arrival notice finds the pilot at this site by its spawned scenery and ships.
  const { atSite } = require("../src/_secondary/luMissions/combatObjectiveNotices")
    .createEnginePorts({ engine: { space: { getSceneForSession: () => sceneRef } }, log: null });
  assert.equal(atSite({ session: {}, position: target.position }, instance.instanceID), 0, "at the site: 0 metres away");
  assert.equal(atSite({ session: {}, position: { x: target.position.x + 1e8, y: 0, z: 0 } }, instance.instanceID), false, "far away");
  destroy(sceneRef, [target], characterID);
  assert.equal(syncMission(characterID).objectiveCompleted, true);
  assert.ok(live(sceneRef, encounterEntityIDs(instance.instanceID, first.key)).length > 0, "guards still alive");
  assert.equal(runtime.quitMission(characterID, agentAuthority.getAgentByID(agent.agentID)).success, true);
});

test("recover: killing the commander arms the item container; with the item at the station the job completes", { skip }, async () => {
  const characterID = newCharacter();
  const record = accept(characterID, RECOVER_ID);
  const row = CATALOG.missions.find((mission) => mission.contentID === RECOVER_ID);
  assert.equal(record.cargo.typeID, row.itemTypeID);
  const { sceneRef, instance } = materialize(record);
  const site = templateFor(RECOVER_ID);
  const encounters = site.populationHints.encounters;
  const nowMs = { value: Date.now() };
  for (const encounter of encounters.slice(0, -1)) {
    siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += ((encounter.delaySeconds || 0) + 5) * 1000 });
    const ships = live(sceneRef, encounterEntityIDs(instance.instanceID, encounter.key));
    assert.equal(ships.length, encounter.spawnEntries.length, `${encounter.key} spawned`);
    destroy(sceneRef, ships, characterID);
  }
  assert.equal(dungeonRuntime.getInstance(instance.instanceID).objectiveSatisfiedAtMs || 0, 0, "not before the commander");
  // b31: the commander may come on a timer (reinforce) or with the first wave (trickle on a 2-wave L1 site)
  siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: nowMs.value += ((encounters[encounters.length - 1].delaySeconds || 0) + 5) * 1000 });
  const commander = live(sceneRef, encounterEntityIDs(instance.instanceID, encounters[encounters.length - 1].key));
  assert.equal(commander.length, 1);
  destroy(sceneRef, commander, characterID);
  const armed = dungeonRuntime.getInstance(instance.instanceID);
  assert.ok(armed.spawnState.fetchObjectiveContainerTriggeredAtMs > 0, "item container armed by the commander kill");
  assert.ok(armed.objectiveSatisfiedAtMs > 0);
  itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR, [{ itemType: row.itemTypeID, quantity: 1 }]);
  assert.equal(syncMission(characterID).objectiveCompleted, true);
  const done = await runtime.completeMission(characterID, agentAuthority.getAgentByID(agent.agentID));
  assert.equal(done.success, true, JSON.stringify(done));
});
