"use strict";

// P0 probe (plan 11 section 5): one site per global enemy group through the real offer, scene, dungeon
// and NPC services, on a test world. For each group: accept a test offer, materialize the site, destroy
// every rat, and record the PROBE FACTS the plan needs:
//   - spawn and kill work for real group profiles (not just the host stock pirates);
//   - every wreck exists and which ones carry items (the P4 loot gap is a finding, not a pass);
//   - no CONCORD spawn and no CONCORD standing change; the host faction change is recorded;
//   - no capital/doomsday entity in the spawn;
//   - the behavior ranges (aggression/orbit) are finite and inside mission bounds;
//   - the pinned client dungeon resolves into a real site instance.
// World lane: needs tests/world.env. The probe is a measurement: loot counts are diagnostics, and the
// hard assertions are the spawn/kill/wreck path, CONCORD and superweapon checks and the ranges.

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
const standingRuntime = require("../src/services/character/standingRuntime");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemTypeRegistry = require("../src/services/inventory/itemTypeRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
const npcData = require("../src/space/npc/npcData");
const npcRegistry = require("../src/space/npc/npcRegistry");
const nativeNpcStore = require("../src/space/npc/nativeNpcStore");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
const { createCombatMissions } = require("../src/_secondary/luMissions/combatMissions");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const contentIds = require("../src/_secondary/luMissions/contentIds");

const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated",
  "combat.json"), "utf8"));
const CONCORD_FACTION_ID = 500006;

// The P0 probe roster: one real profile per group at the lowest level the group runs (plan section 3).
// Chosen by group/hull from the 261126.2 npcProfiles; the probe only needs the spawn to resolve, so the
// exact roster is P2's decision.
const PROBES = Object.freeze([
  { key: "mordu", label: "Mordu's Legion", host: "guristas", level: 1,
    profiles: ["parity_mission_special_entities_16022_mordus_gladius"], count: 3 },
  { key: "mercs", label: "Mercenary raiders", host: "angels", level: 1,
    profiles: ["parity_mission_special_entities_10110_thukker_follower"], count: 3 },
  { key: "deserters", label: "Navy deserters", host: "blood", level: 1,
    profiles: ["parity_outlaw_arrogator"], count: 3 },
  { key: "eom", label: "Equilibrium of Mankind", host: "blood", level: 1,
    profiles: ["parity_mission_generic_16089_eom_incubus"], count: 3 },
  { key: "clones", label: "Clone soldiers", host: "serpentis", level: 1,
    profiles: ["parity_serpentis_clone_soldier_trainer"], count: 2 },
  { key: "incursion", label: "Sansha's Nation incursion", host: "sanshas", level: 2,
    profiles: ["parity_incursion_sansha_3525_youl_meten"], count: 2 },
  { key: "trig", label: "Triglavian Collective", host: "sanshas", level: 3,
    profiles: ["parity_advanced_pve_entities_52650_raznaborg_anchoring_damavik"], count: 2 },
  { key: "sleepers", label: "Sleepers", host: "angels", level: 3,
    profiles: ["parity_sleeper_30201_awakened_watchman"], count: 2 },
  { key: "drifters", label: "Drifters", host: "sanshas", level: 5,
    profiles: ["parity_abyssal_entities_47957_drifter_assault_battleship"], count: 1 },
]);

let nextCharacterID = 140020801;
let agent = null;

function findAgent() {
  const securityBands = require("../src/space/securityBands");
  const pirates = require("../src/space/npc/pirateFactionPolicy");
  return agentAuthority.listAgents().find((row) => row.level === 1 && row.missionKind === "encounter" &&
    row.isInSpace !== true && row.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(row) &&
    securityBands.getSecurityBand(row.solarSystemID) === "highsec" &&
    pirates.resolvePirateFactionKeyForSystem(row.solarSystemID) === "guristas") || null;
}

function probeCatalog(probe) {
  const catalog = { pay: CATALOG.pay, band: CATALOG.band, dungeons: CATALOG.dungeons, envelope: CATALOG.envelope,
    text: {}, textCommon: {}, decor: {}, sites: {}, missions: [] };
  const siteKey = `probe:${probe.key}`;
  const textKey = `probe:${probe.key}`;
  const ships = [];
  for (const profileID of probe.profiles) {
    const profile = npcData.getNpcProfile(profileID);
    assert.ok(profile, `probe profile ${profileID} resolves`);
    for (let copy = 0; copy < probe.count; copy += 1) ships.push([profileID, Number(profile.shipTypeID), profile.name]);
  }
  catalog.decor[`probe:${probe.key}:0`] = [];
  catalog.sites[siteKey] = {
    flavour: "mixed",
    pattern: "probe",
    rooms: [{ key: `room:lu-probe-${probe.key}`, label: probe.label, decorKey: `probe:${probe.key}:0` }],
    waves: [{ label: "Probe", room: 0, trigger: "on_load", ships }],
    stats: {},
  };
  catalog.text[textKey] = { title: `LU - Probe ${probe.label}`, lines: {
    "messages.mission.offered.agentsays": `Probe contract against ${probe.label}.`,
    "messages.mission.briefing": `Probe contract against ${probe.label}.`,
    "messages.mission.accepted.agentsays": "Accepted.",
    "messages.root.missioninprogress.agentsays": "Still in progress.",
    "messages.mission.completed.agentsays": "Completed.",
    "messages.mission.declined.agentsays": "Declined.",
    "messages.mission.quitted.agentsays": "Quit.",
  } };
  const design = PROBES.indexOf(probe);
  const ids = { design, factionKey: probe.host, level: probe.level };
  catalog.missions.push({ contentID: contentIds.combatContentID(ids), templateID: contentIds.combatTemplateID(ids),
    design, base: `probe-${probe.key}`, job: "clear", factionKey: probe.host, level: probe.level, textKey, site: siteKey });
  return catalog;
}

function probeKind(catalog) {
  const index = combatCatalog.indexCatalog(catalog);
  return {
    kind: "combat",
    file: null,
    shells: () => [...index.byContentID.values()].map((row) => combatCatalog.buildShell(catalog, row)),
    templateSource: () => (parsed) => {
      const row = index.byTemplateKey.get(`${parsed.design}:${parsed.factionKey}:${parsed.level}`);
      return row ? combatCatalog.buildTemplate(catalog, row) : null;
    },
  };
}

function newCharacter() {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Probe ${characterID}`, corporationID: 1000009,
    homeStationID: agent.stationID, cloneStationID: agent.stationID, stationID: agent.stationID,
    solarSystemID: agent.solarSystemID, balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function scene(solarSystemID) {
  return require("../src/space/runtime").ensureScene(solarSystemID);
}

function encounterEntityIDs(instanceID) {
  const instance = dungeonRuntime.getInstance(instanceID);
  const states = (instance && instance.spawnState && instance.spawnState.encounterStatesByKey) || {};
  return Object.values(states).flatMap((state) => (state.spawnedEntityIDs || []).map(Number));
}

function moduleNamesOf(profile) {
  const names = [];
  const loadout = profile && npcData.getNpcLoadout(profile.loadoutID);
  for (const module of (loadout && loadout.modules) || []) {
    const type = itemTypeRegistry.resolveItemByTypeID(Number(module.typeID));
    names.push(String((type && (type.name || type.typeName)) || module.typeID));
    names.push(String((type && type.groupName) || ""));
  }
  return names;
}

test.before(() => {
  if (skip) return;
  agent = findAgent();
  templateRegistry._testing.reset();
  siteService.startRuntimeSync();
});
test.after(() => {
  if (skip) return;
  siteService.stopRuntimeSync();
  missionAuthority.registerExternalMissions([], {}, "luMissions");
  templateRegistry._testing.reset();
});

for (const probe of PROBES) {
  test(`P0 ${probe.key}: spawn, kill, wreck and loot probe at L${probe.level}`, { skip }, async (t) => {
    assert.ok(agent, "a high-sec L1 Security agent in a Guristas system");
    const catalog = probeCatalog(probe);
    const kind = probeKind(catalog);
    const registered = content.registerContent({
      missionAuthority,
      templateRegistry,
      kinds: [kind],
      readCatalog: () => catalog,
    });
    assert.equal(registered.counts.combat, 1, "the probe mission registers");
    assert.equal(registered.faults.length, 0, JSON.stringify(registered));

    const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
    framework.addGenerator(createCombatMissions({
      catalog,
      agentIndex: { get: () => ({ band: "highsec", level: probe.level, pirateKey: probe.host,
        solarSystemID: agent.solarSystemID }) },
      isOrdinarySecurityAgent: () => true,
      securityOf: () => 0.9,
      settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 5 }),
    }));
    framework.install();
    try {
      const characterID = newCharacter();
      runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
      runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
      const record = runtime.getMissionRecord(characterID, agent.agentID);
      assert.ok(record, "the probe offer was accepted");
      assert.equal(record.contentID, catalog.missions[0].contentID);
      assert.equal(record.runtimeStatus, "accepted");
      assert.equal(record.dungeonTemplateID, catalog.missions[0].templateID);

      const instance = dungeonRuntime.getInstance(record.dungeonInstanceID);
      assert.ok(instance, `site instance ${record.dungeonInstanceID}`);
      const sceneRef = scene(Number(instance.solarSystemID) || agent.solarSystemID);
      const materialized = siteService.ensureSiteContentsMaterialized(sceneRef, instance,
        { spawnEncounters: true, broadcast: false });
      assert.equal(materialized.success, true, JSON.stringify(materialized && materialized.errorMsg));

      const spawnedIDs = encounterEntityIDs(instance.instanceID);
      const spawned = spawnedIDs.map((id) => sceneRef.getEntityByID(id)).filter(Boolean);
      assert.equal(spawned.length, catalog.sites[`probe:${probe.key}`].waves[0].ships.length,
        "every probe rat spawned");

      // No capital/doomsday entity anywhere in the spawn.
      for (const entity of spawned) {
        const profile = npcData.getNpcProfile(entity.npcProfileID || entity.profileID);
        const names = moduleNamesOf(profile);
        t.diagnostic(`${probe.key}: ${entity.itemName || entity.typeID} capital=${entity.capitalNpc === true} modules=${names.join("/")}`);
        assert.notEqual(entity.capitalNpc, true, `${probe.key}: ${entity.itemName} is not a capital NPC`);
        assert.ok(!names.some((name) => /doomsday|superweapon|super weapon/i.test(name)),
          `${probe.key}: ${entity.itemName} carries no doomsday module (${names.join(", ")})`);
        const controller = npcRegistry.getControllerByEntityID(entity.itemID);
        const behavior = controller && controller.behaviorProfile;
        assert.ok(behavior && behavior.behaviorProfileID, `${probe.key}: behavior profile resolves`);
        // A hard ceiling only: the probe records the measured value, and P2 decides the mission override.
        // (Clone Soldier Trainer/Recruiter belt behavior is 200 km; a mission site is ~45 km deep.)
        assert.ok(Number(behavior.aggressionRangeMeters) > 0 && Number(behavior.aggressionRangeMeters) <= 250000,
          `${probe.key}: aggression range ${behavior.aggressionRangeMeters}`);
        assert.ok(Number(behavior.orbitDistanceMeters) >= 0 && Number(behavior.orbitDistanceMeters) <= 30000,
          `${probe.key}: orbit distance ${behavior.orbitDistanceMeters}`);
        t.diagnostic(`P0 RANGE ${probe.key} ${entity.itemName}: aggression ${behavior.aggressionRangeMeters} m, ` +
          `orbit ${behavior.orbitDistanceMeters} m${Number(behavior.aggressionRangeMeters) > 60000 ? " (beyond the 60 km mission norm)" : ""}`);
      }

      const concordBefore = standingRuntime.getCharacterRawStanding(characterID, CONCORD_FACTION_ID);
      const hostFactionID = contentIds.PIRATE_FACTION_IDS[probe.host];
      const hostBefore = standingRuntime.getCharacterRawStanding(characterID, hostFactionID);
      const wreckItemsByProfile = new Map();
      for (const entity of spawned) {
        const profile = npcData.getNpcProfile(entity.npcProfileID || entity.profileID);
        const destroyed = require("../src/space/runtime/combatDestruction")
          .destroyCombatEntity(sceneRef, entity, { attackerCharacterID: characterID, reason: "p0-probe" });
        assert.equal(destroyed.success, true, `${probe.key}: ${entity.itemName} destroyed (${destroyed && destroyed.errorMsg})`);
        siteService.tickSceneSiteBehaviors(sceneRef, { nowMs: Date.now() });
        const wreck = nativeNpcStore.listNativeWrecksMatching((row) => Number(row.sourceEntityID) === Number(entity.itemID))[0];
        assert.ok(wreck, `${probe.key}: ${entity.itemName} left a wreck`);
        const items = nativeNpcStore.listNativeWreckItemsForWreck(wreck.wreckID);
        const itemNames = items.map((item) => {
          const type = itemTypeRegistry.resolveItemByTypeID(Number(item.typeID));
          return `${(type && type.name) || item.typeID}x${item.quantity || 1}`;
        });
        const key = profile.profileID;
        if (!wreckItemsByProfile.has(key)) wreckItemsByProfile.set(key, { name: profile.name, lootTableID: profile.lootTableID,
          wrecks: 0, withItems: 0, items: 0, names: [] });
        const row = wreckItemsByProfile.get(key);
        row.wrecks += 1;
        row.items += items.length + (Array.isArray(destroyed.data && destroyed.data.items) ? destroyed.data.items.length : 0);
        for (const name of itemNames) if (row.names.length < 12) row.names.push(name);
        if (items.length + (Array.isArray(destroyed.data && destroyed.data.items) ? destroyed.data.items.length : 0) > 0) row.withItems += 1;
      }
      for (const [profileID, row] of wreckItemsByProfile) {
        t.diagnostic(`P0 LOOT ${probe.key} ${profileID} (${row.name}) table=${row.lootTableID} wrecks=${row.wrecks} ` +
          `withItems=${row.withItems} items=${row.items} names=${row.names.join(",")}`);
      }

      // No CONCORD spawn and no CONCORD standing change; the host faction change is a finding.
      const concordAfter = standingRuntime.getCharacterRawStanding(characterID, CONCORD_FACTION_ID);
      assert.equal(concordAfter, concordBefore, "killing the probe rats changes no CONCORD standing");
      const hostAfter = standingRuntime.getCharacterRawStanding(characterID, hostFactionID);
      t.diagnostic(`P0 STANDING ${probe.key} host=${probe.host} before=${hostBefore} after=${hostAfter} concord=${concordBefore}->${concordAfter}`);
      const concordSpawned = [...(sceneRef.dynamicEntities ? sceneRef.dynamicEntities.values() : [])]
        .filter((entity) => entity && Number(entity.ownerID) === CONCORD_FACTION_ID);
      assert.equal(concordSpawned.length, 0, "no CONCORD ship spawned at the probe site");

      // The site instance is a real dungeon; the client dungeon ID is the pinned stock one.
      assert.ok(record.dungeonInstanceID > 0, "the site has a dungeon instance");
      assert.equal(catalog.dungeons[`${probe.host}:${probe.level}`] > 0, true, "the pinned client dungeon exists");
      assert.ok(Number(instance.solarSystemID) > 0, "the dungeon instance names its system");

      assert.equal(runtime.quitMission(characterID, agentAuthority.getAgentByID(agent.agentID)).success, true);
    } finally {
      framework.uninstall();
    }
  });
}
