#!/usr/bin/env node
"use strict";

// Builds server/src/_secondary/luMissionSample/data.json, the LU mission sample's
// data: three new level 1 Caldari Navy agents at Sobaseki X - Moon 1 - Caldari Navy
// Assembly Plant, one agent-made mission each, and the two mission sites.
//
// Spec: internal-docs/reviewers/missions/SPEC-LU-missions-sample-20261109.md (owner change of
// 9 Nov 2026: real Caldari State corp, no new faction or corp). Re-run after editing the
// constants below; the output is committed, so the server never needs the content pack
// file or this script to load the sample.
//
//   node tools/lu-mission-sample/buildSampleData.js [--out <file>]   (default: the committed data.json)

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const MINING_PACK_PATH = path.join(REPO_ROOT, "content-packs", "evejs-mining-missions-1.3.1.json");
const SECURITY_L1_PACK_PATH = path.join(REPO_ROOT, "content-packs", "evejs-security-missions-level-1-1.2.1.json");
const outArg = process.argv.indexOf("--out");
const OUTPUT_PATH = outArg > 0 && process.argv[outArg + 1] ? path.resolve(process.argv[outArg + 1])
  : path.join(REPO_ROOT, "server", "src", "_secondary", "luMissionSample", "data.json");
// b28: one "LU - " title rule for every LU mission (luMissions/shells.js).
const { readResolvedPack } = require(path.join(REPO_ROOT, "tools", "lu-mission-builder", "references.js"));
const { luTitle } = require(path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "shells.js"));

const CALDARI_NAVY = 1000035;
const CALDARI_STATE = 500001;
const STATION = Object.freeze({
  stationID: 60003925,
  stationTypeID: 1529,
  solarSystemID: 30001363,
  name: "Sobaseki X - Moon 1 - Caldari Navy Assembly Plant",
});

// Real client dungeons (constraint C1: the client resolves the mission's dungeonID itself).
const COMBAT_DUNGEON_ID = 213; // "The Guristas Spies LvL 1"
const MINING_DUNGEON_ID = 2449; // "Starting Simple" mining pocket, one Banidine rock
const MINING_ORE_TYPE_ID = 28617; // Banidine
const MINING_QUANTITY = 5000; // 500 m3
// b28: the rock holds exactly what the mission asks for, as in all 40 stock mining missions (a 10% margin
// left 500 Banidine nobody could use).
const MINING_ROCK_QUANTITY = MINING_QUANTITY;
const COURIER_TYPE_ID = 3814; // Reports, 0.1 m3
const COURIER_QUANTITY = 5;

function agentRecord({ agentID, name, gender, bloodlineID, divisionID, missionKind, missionTypeLabel, portraitSourceAgentID }) {
  return {
    agentID,
    ownerTypeID: 1373,
    ownerName: name,
    gender,
    agentTypeID: 2,
    divisionID,
    level: 1,
    isLocator: false,
    corporationID: CALDARI_NAVY,
    factionID: CALDARI_STATE,
    stationID: STATION.stationID,
    stationTypeID: STATION.stationTypeID,
    solarSystemID: STATION.solarSystemID,
    isInSpace: false,
    raceID: 1,
    bloodlineID,
    missionKind,
    missionTypeLabel,
    missionPoolKey: `lu-mission-sample:${agentID}`,
    missionTemplateIDs: [],
    importantMission: false,
    portraitSourceAgentID,
    conversationMetadata: { placeholder: false, source: "luMissionSample" },
  };
}

const AGENTS = [
  agentRecord({
    agentID: 3990001, name: "Haruki Kaalaki", gender: 1, bloodlineID: 1, divisionID: 24,
    missionKind: "encounter", missionTypeLabel: "UI/Agents/MissionTypes/Encounter",
    portraitSourceAgentID: 3012022,
  }),
  agentRecord({
    agentID: 3990002, name: "Mai Otsada", gender: 0, bloodlineID: 2, divisionID: 23,
    missionKind: "mining", missionTypeLabel: "UI/Agents/MissionTypes/Mining",
    portraitSourceAgentID: 3012018,
  }),
  agentRecord({
    agentID: 3990003, name: "Kenji Raata", gender: 1, bloodlineID: 1, divisionID: 22,
    missionKind: "courier", missionTypeLabel: "UI/Agents/MissionTypes/Courier",
    portraitSourceAgentID: 3012023,
  }),
];

function text(value) {
  return { messageID: null, text: value, metadata: null, tokens: null };
}

function missionRecord({ missionID, contentTemplate, title, messages, killMission = null, courierMission = null, missionKind, missionTemplateID = "" }) {
  return {
    missionID,
    contentTemplate,
    nameID: null,
    contentTags: [],
    messages: {},
    localizedName: text(luTitle(title)),
    localizedMessages: Object.fromEntries(Object.entries(messages).map(([key, value]) => [key, text(value)])),
    hasStandingRewards: false,
    fixedLpRewardAlpha: 0,
    fixedLpRewardOmega: 0,
    expirationTime: 10080,
    agentTypeID: null,
    corporationID: null,
    factionID: CALDARI_STATE,
    initialAgentGiftTypeID: null,
    initialAgentGiftQuantity: null,
    nodeGraphID: null,
    missionTemplateID,
    killMission,
    courierMission,
    missionRewards: null,
    clientObjectives: null,
    extraStandings: null,
    remoteCompletable: null,
    missionKind,
    missionFlavor: "basic",
    isEpicArc: false,
    isHeraldry: false,
    isResearch: false,
    isStoryline: false,
    isGenericStoryline: false,
    isAgentInteraction: false,
    isTalkToAgent: false,
  };
}

const COMBAT_BRIEFING =
  "Navy listening stations picked up Guristas chatter coming out of a deadspace pocket near here. " +
  "They have set up a listening post to spy on our convoys out of Sobaseki.<br><br>" +
  "Warp to the location I am sending you. Expect a picket of three frigates at the beacon. " +
  "Clear it, then take the acceleration gate to the post itself, where two more frigates guard the " +
  "Listening Post Commander. I need every one of them destroyed, the picket at the beacon too: " +
  "if you gate past it, come back and finish it before you report in.<br><br>" +
  "Be warned: Guristas pilots like to jam targeting systems. Bring a ship that can take a few hits " +
  "while you wait for your locks.";

const MINING_BRIEFING =
  "The Navy needs a survey claim made on a Banidine deposit we charted in a quiet pocket nearby. " +
  "Under State law a claim only holds once ore has actually been taken from it.<br><br>" +
  "Warp to the bookmark and mine 5,000 units of Banidine (about 500 m3). Bring it back to me here " +
  "in your ship's cargo hold, or drop it in your item hangar at this station. Ore left only in an " +
  "ore hold will not be counted, so move it to the cargo hold before you hand it in.";

const COURIER_BRIEFING =
  "I have five sealed dispatch cases that must reach another Navy office without passing through " +
  "the public couriers. They are small, about half a cubic metre in all, so any ship will do.<br><br>" +
  "The cases are waiting in your item hangar. Take them to the station named in this mission and " +
  "report in, either there or back here with me. Do not open them.";

const MISSIONS = [
  missionRecord({
    missionID: 910000001,
    contentTemplate: "agent.missionTemplatizedContent_BasicKillMission",
    title: "Guristas Listening Post",
    missionKind: "encounter",
    missionTemplateID: "lu-missions:sample-combat-1",
    killMission: { dungeonID: COMBAT_DUNGEON_ID, objectiveQuantity: 0 },
    messages: {
      "messages.mission.offered.agentsays": COMBAT_BRIEFING,
      "messages.mission.briefing": COMBAT_BRIEFING,
      "messages.mission.accepted.agentsays": "Good. The bookmark is in your Agent Missions folder. Clear the picket at the beacon and everything behind the gate.",
      "messages.root.missioninprogress.agentsays": "The listening post is still transmitting. Destroy every Guristas ship at the beacon and behind the gate, then come back.",
      "messages.mission.completed.agentsays": "The post has gone quiet. Good work, capsuleer. The Navy will remember it.",
      "messages.mission.declined.agentsays": "Very well. I will find another pilot.",
      "messages.mission.quitted.agentsays": "Unfortunate. The Guristas will keep listening, then.",
    },
  }),
  missionRecord({
    missionID: 910000002,
    contentTemplate: "agent.missionTemplatizedContent_BasicMiningMission",
    title: "Navy Survey Claim",
    missionKind: "mining",
    missionTemplateID: "lu-missions:sample-mining-1",
    killMission: { dungeonID: MINING_DUNGEON_ID, objectiveTypeID: MINING_ORE_TYPE_ID, objectiveQuantity: MINING_QUANTITY },
    messages: {
      "messages.mission.offered.agentsays": MINING_BRIEFING,
      "messages.mission.briefing": MINING_BRIEFING,
      "messages.mission.accepted.agentsays": "The claim site is in your Agent Missions folder. 5,000 units of Banidine, in your cargo hold or my station's hangar.",
      "messages.root.missioninprogress.agentsays": "I still need the 5,000 units of Banidine, in your cargo hold or in your item hangar here.",
      "messages.mission.completed.agentsays": "The claim is registered. Thank you; the Navy pays its surveyors well.",
      "messages.mission.declined.agentsays": "Another time, then.",
      "messages.mission.quitted.agentsays": "Pity. Someone else will stake that claim.",
    },
  }),
  missionRecord({
    missionID: 910000003,
    contentTemplate: "agent.missionTemplatizedContent_BasicCourierMission",
    title: "Sealed Navy Dispatches",
    missionKind: "courier",
    courierMission: { objectiveSingleton: 0, objectiveTypeID: COURIER_TYPE_ID, objectiveQuantity: COURIER_QUANTITY },
    messages: {
      "messages.mission.offered.agentsays": COURIER_BRIEFING,
      "messages.mission.briefing": COURIER_BRIEFING,
      "messages.mission.accepted.agentsays": "The dispatch cases are in your item hangar. The drop-off station is in your Agent Missions folder.",
      "messages.root.missioninprogress.agentsays": "The dispatches have not arrived yet. Carry all five cases to the drop-off station.",
      "messages.mission.completed.agentsays": "Delivered and sealed. That is how I like it. Thank you.",
      "messages.mission.declined.agentsays": "I will find another courier.",
      "messages.mission.quitted.agentsays": "Then bring the cases back unopened, please.",
    },
  }),
];

const AGENT_MISSIONS = {
  3990001: [910000001],
  3990002: [910000002],
  3990003: [910000003],
};

// Combat site: two rooms joined by one acceleration gate (room layout shaped like the TQ-captured
// two-room golden template client-dungeon:875). Population: CPL 8043c19e pick of 9 Nov, every entry
// keyed by profileID so the lookup can never land on a pending-loot mission profile (M-2).
function npcEntry(key, profileID, typeID, label, offset) {
  return {
    key,
    entityKind: "npc",
    profileID,
    spawnQuery: profileID,
    typeID,
    label,
    ownerID: 500010,
    positionOffset: offset,
  };
}

const COMBAT_TEMPLATE = {
  templateID: "lu-missions:sample-combat-1",
  source: "lu_mission_sample",
  sourcePriority: 0,
  sourceConfidence: "authored",
  siteFamily: "mission",
  siteKind: "combat",
  siteOrigin: "agentMission",
  sourceDungeonID: COMBAT_DUNGEON_ID,
  resolvedName: luTitle("Guristas Listening Post"),
  title: luTitle("Guristas Listening Post"),
  name: luTitle("Guristas Listening Post"),
  factionID: 500010,
  difficulty: 1,
  entryRoomKey: "room:lu-entry",
  siteSceneProfile: {
    source: "lu_mission_sample",
    roomProfiles: [
      { roomKey: "room:lu-entry", label: "Listening Post Picket", position: [0, 0, 0], initialState: "active", objectiveKeys: [] },
      { roomKey: "room:lu-post", label: "Listening Post", position: [31457280, 0, 0], initialState: "pending", objectiveKeys: [] },
    ],
    gateProfiles: [
      {
        key: "gate_001",
        gateKey: "gate:lu-post",
        typeID: 17831,
        label: "Acceleration Gate",
        roomKey: "room:lu-entry",
        typeNameCandidates: ["Acceleration Gate"],
        positionOffset: { x: 0, y: 0, z: 9000 },
        destinationRoomKey: "room:lu-post",
        initialState: "unlocked",
        allowedShipsList: null,
        allowedRaces: [],
      },
    ],
    structureProfiles: [],
  },
  populationHints: {
    source: "lu_mission_sample",
    siteFamily: "mission",
    siteKind: "combat",
    encounters: [
      {
        key: "wave_01",
        label: "Listening Post Picket",
        supported: true,
        deadspace: true,
        trigger: "on_load",
        roomKey: "room:lu-entry",
        waveIndex: 1,
        amount: 3,
        maxSpawnEntries: 3,
        spawnQuery: "parity_guristas_missile_frigate",
        spawnEntries: [
          npcEntry("npc_001", "parity_guristas_missile_frigate", 2382, "Guristas Arrogator", { x: 18000, y: 0, z: 9000 }),
          npcEntry("npc_002", "parity_guristas_missile_frigate", 2382, "Guristas Arrogator", { x: 19500, y: 800, z: 11000 }),
          npcEntry("npc_003", "parity_guristas_rail_frigate", 2384, "Guristas Imputor", { x: 21000, y: -600, z: 8000 }),
        ],
      },
      {
        key: "wave_02",
        label: "Listening Post Guard",
        supported: true,
        deadspace: true,
        trigger: "on_room_active",
        roomKey: "room:lu-post",
        waveIndex: 2,
        amount: 3,
        maxSpawnEntries: 3,
        spawnQuery: "parity_guristas_missile_frigate",
        spawnEntries: [
          npcEntry("npc_004", "parity_guristas_missile_frigate", 2382, "Guristas Arrogator", { x: 15000, y: 0, z: 12000 }),
          npcEntry("npc_005", "parity_guristas_missile_frigate", 2382, "Guristas Arrogator", { x: 16500, y: 900, z: 13500 }),
          npcEntry("npc_006", "parity_guristas_missile_destroyer", 23313, "Listening Post Commander", { x: 20000, y: 0, z: 15000 }),
        ],
      },
    ],
    containers: [],
    hazards: [],
    environmentProps: [],  // filled from the stock dressing below (buildCombatDressing)
    completion: { mode: "kill_all", completeOnEncounterClear: true },
  },
};

// b28 (owner play-test: the combat site was barren). The post room takes the dressing of the stock L1
// security mission "The Guristas Spies" (security-mission:875, the two-room layout this site copies): the
// Guristas Bunker and its debris, each placed exactly as in that pocket. The warp-in room gets two pieces of
// that debris, at least 5 km from the acceleration gate. All are real static space objects (select, approach,
// orbit); none spawns anything.
const DRESSING_SOURCE = "security-mission:875";
const DRESSING_SOURCE_ROOM = "room:2710";
const ENTRY_DEBRIS = [
  { typeID: 10141, positionOffset: { x: -8000, y: 1500, z: 2000 } },
  { typeID: 10143, positionOffset: { x: 6000, y: -2500, z: -4000 } },
];
function buildCombatDressing() {
  const source = readResolvedPack(SECURITY_L1_PACK_PATH).templates[DRESSING_SOURCE];
  if (!source) throw new Error(`security L1 pack has no ${DRESSING_SOURCE}`);
  const props = source.populationHints.environmentProps.filter(prop => prop.roomKey === DRESSING_SOURCE_ROOM && prop.exact);
  const post = props.map(prop => {
    const row = JSON.parse(JSON.stringify(prop));
    delete row.roomID;
    return { ...row, key: `lu-dressing:${prop.objectID}`, source: `lu_mission_sample:${DRESSING_SOURCE}`, roomKey: "room:lu-post",
      objectTriggerSpawn: false };
  });
  const entry = ENTRY_DEBRIS.map((piece, index) => {
    const like = props.find(prop => prop.typeID === piece.typeID);
    if (!like) throw new Error(`${DRESSING_SOURCE} has no type ${piece.typeID}`);
    const row = JSON.parse(JSON.stringify(like));
    delete row.roomID;
    delete row.objectID;
    delete row.dunObjectID;
    return { ...row, key: `lu-dressing:entry-${index + 1}`, source: "lu_mission_sample", roomKey: "room:lu-entry",
      positionOffset: piece.positionOffset, sourcePosition: null, objectTriggerSpawn: false };
  });
  return [...entry, ...post];
}

function buildMiningTemplate() {
  const source = readResolvedPack(MINING_PACK_PATH).templates[`client-dungeon:${MINING_DUNGEON_ID}`];
  if (!source) {
    throw new Error(`mining pack has no client-dungeon:${MINING_DUNGEON_ID}`);
  }
  const template = JSON.parse(JSON.stringify(source));
  template.templateID = "lu-missions:sample-mining-1";
  template.source = "lu_mission_sample";
  template.siteFamily = "mission";
  template.siteOrigin = "agentMission";
  template.resolvedName = luTitle("Navy Survey Claim");
  template.title = luTitle("Navy Survey Claim");
  template.name = luTitle("Navy Survey Claim");
  template.provenance = {
    copiedFrom: `evejs.mining-missions 1.3.1 client-dungeon:${MINING_DUNGEON_ID}`,
    change: `rock quantity ${MINING_ROCK_QUANTITY}, objective ${MINING_QUANTITY} Banidine`,
  };
  const hints = template.populationHints;
  hints.missionID = 910000002;
  hints.missionName = luTitle("Navy Survey Claim");
  hints.objectiveTypeID = MINING_ORE_TYPE_ID;
  hints.objectiveQuantity = MINING_QUANTITY;
  for (const rock of hints.miningRocks) {
    if (rock.typeID !== MINING_ORE_TYPE_ID) {
      throw new Error(`unexpected rock type ${rock.typeID}`);
    }
    rock.quantity = MINING_ROCK_QUANTITY;
  }
  if (template.missionResource) {
    template.missionResource.objectiveQuantity = MINING_QUANTITY;
    template.missionResource.missionIDs = [910000002];
  }
  return template;
}

const data = {
  version: 1,
  spec: "internal-docs/reviewers/missions/SPEC-LU-missions-sample-20261109.md",
  station: STATION,
  agents: AGENTS,
  missions: MISSIONS,
  agentMissions: AGENT_MISSIONS,
  templates: {
    "lu-missions:sample-combat-1": { ...COMBAT_TEMPLATE,
      populationHints: { ...COMBAT_TEMPLATE.populationHints, environmentProps: buildCombatDressing() } },
    "lu-missions:sample-mining-1": buildMiningTemplate(),
  },
};

fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(data, null, 2)}\n`);
if (outArg < 0) console.log(`wrote ${path.relative(REPO_ROOT, OUTPUT_PATH)}`);
