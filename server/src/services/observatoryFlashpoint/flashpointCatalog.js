"use strict";

// The old community import classified this EDENCOM site as an Angel anomaly.
// This catalog owns its encounter data independently of those generic hints.
// Type IDs, geometry, dogma and component ranges are client data. Wave counts
// are an explicit reconstruction: the public client has no NPC fleet roster.

const geometry = require("./flashpointGeometry.json");

const TEMPLATE_ID = "evejs:observatory-flashpoint";
const SITE_FAMILY = "observatory_flashpoint";
const POCHVEN_REGION_ID = 10000070;
const ENTRY_ROOM_KEY = "room:lobby";
const ROOM_KEY = "room:observatory";
const GATE_KEY = "gate:observatory-assault";

const SOURCE_REFS = Object.freeze({
  site: "https://wiki.eveuniversity.org/Observatory_Flashpoint",
  invasion: "https://www.eveonline.com/news/view/patch-notes-version-22-02",
  convergence: "https://www.eveonline.com/news/view/patch-notes-version-23-01",
});

const EMPIRES = {
  amarr: { factionID: 500003, corporationID: 1000084, dreadnought: 52964, dreadWreck: 53261,
    frigate: 54009, interceptor: 54011, logistics: 54012, cruiser: 54013,
    ewar: 54014, battlecruiser: 54015, battleship: 54017 },
  caldari: { factionID: 500001, corporationID: 1000035, dreadnought: 52965, dreadWreck: 53266,
    frigate: 54036, interceptor: 54038, logistics: 54039, cruiser: 54040,
    ewar: 54041, battlecruiser: 54042, battleship: 54044 },
  gallente: { factionID: 500004, corporationID: 1000120, dreadnought: 52966, dreadWreck: 53271,
    frigate: 54063, interceptor: 54065, logistics: 54066, cruiser: 54067,
    ewar: 54068, battlecruiser: 54069, battleship: 54071 },
  minmatar: { factionID: 500002, corporationID: 1000051, dreadnought: 52967, dreadWreck: 53276,
    frigate: 54090, interceptor: 54092, logistics: 54093, cruiser: 54094,
    ewar: 54095, battlecruiser: 54096, battleship: 54098 },
};

// Server node graph 887 chooses from five slots, doubling the former owner's
// navy. Its enum is Caldari=1, Gallente=2, Minmatar=3, Amarr=4.
const FACTION_WEIGHTINGS = [
  { empire: "caldari", systemIDs: [30045328, 30001381, 30045329, 30002797, 30001372,
    30031392, 30002737, 30001445, 30001413, 30000192, 30000157, 30010141,
    30020141, 30002770, 30040141, 30000206] },
  { empire: "gallente", systemIDs: [30002652, 30003046, 30002702, 30005005, 30005029] },
  { empire: "minmatar", systemIDs: [30002079, 30002411] },
];

function empireChoices(systemID) {
  const favored = FACTION_WEIGHTINGS.find((entry) => entry.systemIDs.includes(Number(systemID)))?.empire || "amarr";
  return ["caldari", "gallente", "minmatar", "amarr"].flatMap((empire) =>
    empire === favored ? [empire, empire] : [empire]);
}

function chooseEmpire(systemID, rng = Math.random) {
  const choices = empireChoices(systemID);
  const roll = Number(rng());
  return choices[Math.min(choices.length - 1, Math.max(0, Math.floor((Number.isFinite(roll) ? roll : 0) * choices.length)))];
}

function wave(empire, name, composition) {
  const navy = EMPIRES[empire];
  const origin = name === "lobby" ? { x: -22017.541015625, y: 0, z: 34435.62060546875 } :
    name === "initial" ? { x: 0, y: 0, z: 4773.078125 } :
      name.startsWith("observatory") ? { x: 0, y: 0, z: -12000 } :
        { x: 0, y: 0, z: -37471.00390625 };
  return composition.map(([role, count], index) => ({
    key: `${empire}:${name}:${role}`,
    role,
    typeID: navy[role],
    count,
    ownerID: 500027,
    factionID: 500027,
    empireFactionID: navy.factionID,
    corporationID: navy.corporationID,
    // Each group gets its own NPC encounter key and targeting decision.
    positionOffset: { x: origin.x + index * 2500, y: origin.y + (index % 2 ? -1 : 1) * 3000, z: origin.z },
    authority: "reconstructed_server_composition",
  }));
}

function buildWaveSets() {
  return Object.fromEntries(Object.keys(EMPIRES).map((empire) => {
    const initial = wave(empire, "initial", [["cruiser", 3], ["battleship", 2], ["logistics", 1], ["ewar", 1]]);
    const reinforcement = wave(empire, "reinforcement", [["frigate", 2], ["cruiser", 3], ["battlecruiser", 2], ["logistics", 1]]);
    const dreadReinforcements = [
      wave(empire, "dread-1", [["interceptor", 2], ["battleship", 2], ["ewar", 1]]),
      wave(empire, "dread-2", [["cruiser", 2], ["battleship", 2], ["logistics", 1]]),
    ];
    const postDreadWaves = [
      wave(empire, "observatory-1", [["interceptor", 2], ["cruiser", 2], ["battleship", 2]]),
      wave(empire, "observatory-2", [["frigate", 2], ["cruiser", 2], ["logistics", 1], ["ewar", 1]]),
    ];
    return [empire, {
      lobby: wave(empire, "lobby", [["frigate", 2], ["cruiser", 2]]),
      initial,
      reinforcement,
      dreadReinforcements,
      postDreadWaves,
      postDread: postDreadWaves.flat(),
    }];
  }));
}

const CONFIG = {
  version: 1,
  templateID: TEMPLATE_ID,
  siteFamily: SITE_FAMILY,
  regionID: POCHVEN_REGION_ID,
  regionalSiteLimit: 3,
  boundarySentryCount: 6,
  entryRoomKey: ENTRY_ROOM_KEY,
  roomKey: ROOM_KEY,
  gateKey: GATE_KEY,
  roomOffset: clone(geometry.roomOffset),
  pocketRadiusMeters: 60000,
  gateKeyRequired: false,
  gateUnlockMode: "lobby_guards_destroyed",
  allowedShipsList: 796,
  dreadSpawnDistanceMeters: { min: 0, max: 40000 },
  dreadDamageMultiplier: 5.25,
  superSiegeDamageMultiplier: 1.15,
  pylonRadiusMeters: 5000,
  pylonDamageMultiplier: 2,
  pylonPilotsForFriendlySiege: 8,
  wreckDisruptionRadiusMeters: 15000,
  wreckDisruptionStrength: 10,
  observatoryDisruptionRadiusMeters: 500000,
  cacheInteractionRangeMeters: 2500,
  diagramTypeID: 53291,
  dataTypeID: 86216,
  waveSets: buildWaveSets(),
  // Reactive spawner 86279/table 802 admits a Triglavian lobby force with
  // 100 initial points and a 300-point ceiling. Its server roster is private;
  // these hull counts are the local reconstruction around that exact anchor.
  lobbyFriendly: [
    { key: "liminal-damavik", typeID: 52182, count: 2, ownerID: 500026, factionID: 500026,
      corporationID: 1000298, role: "lobbyFriendly", positionOffset: { x: -1000, y: 0, z: 36000 },
      authority: "reconstructed_server_composition", sourceSpawnerTypeID: 86279, sourceSpawnTableID: 802 },
    { key: "liminal-vedmak", typeID: 52183, count: 1, ownerID: 500026, factionID: 500026,
      corporationID: 1000298, role: "lobbyFriendly", positionOffset: { x: 2000, y: 0, z: 36000 },
      authority: "reconstructed_server_composition", sourceSpawnerTypeID: 86279, sourceSpawnTableID: 802 },
  ],
  dreadnoughts: Object.fromEntries(Object.entries(EMPIRES).map(([key, navy]) => [key, navy.dreadnought])),
  dreadWrecks: Object.fromEntries(Object.entries(EMPIRES).map(([key, navy]) => [key, navy.dreadWreck])),
  structures: {
    observatory: { ...clone(geometry.observatory), key: "stellar-observatory", typeID: 53047, label: "CONCORD Stellar Observatory" },
    pylon: { key: "weapon-overcharge", typeID: 52700, label: "Weapon Overcharge Subpylon", roomKey: ROOM_KEY },
    pylons: geometry.pylons.map((pylon, index) => ({ ...clone(pylon), key: `overcharge-${index + 1}`, label: "Weapon Overcharge Subpylon" })),
    cache: { ...clone(geometry.cache), key: "schematic-cache", typeID: 53294, label: "Triglavian Biocombinative Schematic Cache" },
    dreadWreck: { key: "enemy-dread-wreck", typeID: 53261, label: "EDENCOM Dreadnought Wreck", roomKey: ROOM_KEY },
    observatoryWreck: { key: "observatory-wreck", typeID: 53320, label: "CONCORD Stellar Observatory Wreck",
      roomKey: ROOM_KEY, positionOffset: clone(geometry.observatory.positionOffset) },
  },
  friendlyDread: { ...clone(geometry.friendlyDread), key: "allied-zirnitra", typeID: 53390, label: "Liminal Zirnitra",
    ownerID: 500026, factionID: 500026 },
  boundarySentry: { key: "threshold-werpost", typeID: 86100, label: "Threshold Werpost",
    ownerID: 500026, factionID: 500026, roomKey: ROOM_KEY, damagePerSecond: 10000 },
  boundarySentries: geometry.sentries.map((sentry, index) => ({ ...clone(sentry), key: `threshold-werpost-${index + 1}`, label: "Threshold Werpost" })),
  spawnerComponents: clone(geometry.spawners),
  timers: {
    firstSiegeMs: 30000,
    siegeMs: 180000,
    cooldownMs: 120000,
    superSiegeCycle: 3,
    failureMs: 45 * 60 * 1000,
    reinforcementIntervalMs: 60000,
  },
  provenance: {
    typeAuthority: "client_static_data",
    componentAuthority: "client_static_3670638",
    positionAuthority: "client_static_3670638",
    gateRoutingAuthority: "reconstructed_from_named_client_warpin_anchor",
    geometry: clone(geometry.source),
    npcCompositionAuthority: "reconstructed_server_composition",
    // Server-only population and precise triggers are not present in the client.
    assumptions: [
      "Wave hull counts and reinforcement spacing are reconstructed; no current retail capture is available.",
      "The third siege cycle overheats by 15 percent; exact current super-siege escalation is not published.",
    ],
    sourceRefs: Object.values(SOURCE_REFS),
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createTemplate(clientTemplate = {}) {
  const rooms = [
    { roomKey: ENTRY_ROOM_KEY, label: "Observatory Assault Conduit", pocketID: 27464,
      stage: "entry", initialState: "active", position: { x: 0, y: 0, z: 0 } },
    { roomKey: ROOM_KEY, label: "Stellar Observatory", pocketID: 27462, stage: "room", initialState: "pending",
      position: clone(CONFIG.roomOffset) },
  ];
  const gate = {
    gateKey: GATE_KEY,
    typeID: 53328,
    label: "Observatory Assault Conduit",
    fromObjectID: 1098354,
    roomKey: ENTRY_ROOM_KEY,
    destinationRoomKey: ROOM_KEY,
    allowedShipsList: 796,
    initialState: "locked",
    positionOffset: clone(geometry.gate.positionOffset),
    source: "client_static_3670638",
  };
  return {
    templateID: TEMPLATE_ID,
    source: "evejs",
    sourcePriority: 200,
    sourceConfidence: { label: "Exact client geometry and components; reconstructed server population", score: 80 },
    sourceDungeonID: 8922,
    dungeonNameID: 569574,
    resolvedName: "Observatory Flashpoint",
    title: "Observatory Flashpoint",
    sourceUrl: SOURCE_REFS.site,
    archetypeID: 65,
    factionID: 500027,
    factionKey: "edencom",
    factionScope: "anywhere",
    siteFamily: SITE_FAMILY,
    siteKind: "anomaly",
    siteOrigin: "universe_dungeon",
    difficulty: 9,
    entryObjectTypeID: 28356,
    entryRoomKey: ENTRY_ROOM_KEY,
    observatoryFlashpoint: true,
    randomSpawnEligible: false,
    securityBands: [],
    clientObjectives: clone(clientTemplate.clientObjectives || { nodeGraphID: 886, objectiveChainID: 83 }),
    objectiveMetadata: clone(clientTemplate.objectiveMetadata || {}),
    rooms,
    connections: [clone(gate)],
    siteSceneProfile: {
      source: "authored_observatory_flashpoint",
      exactClientContent: true,
      authoritativeScene: true,
      authoritativeRoomProfiles: true,
      roomProfiles: rooms,
      gateProfiles: [gate],
      structureProfiles: [],
    },
    populationHints: {
      source: "site_specific_observatory_flashpoint",
      exactClientContent: true,
      siteFamily: SITE_FAMILY,
      siteKind: "anomaly",
      encounters: [],
      environmentProps: clone(geometry.environmentProps),
      containers: [],
      hazards: [],
      objectiveMarkers: [],
      observatoryFlashpoint: clone(CONFIG),
      exactContentCaps: { environmentProps: geometry.environmentProps.length, gates: 1 },
      completion: {
        objectiveMode: SITE_FAMILY,
        completeObjectiveOnEncounterClear: false,
        completeOnContainersResolved: false,
      },
    },
    provenance: clone(CONFIG.provenance),
  };
}

function applyFlashpointContent(payload) {
  const templatesByID = { ...payload.templatesByID };
  const clientTemplate = templatesByID["client-dungeon:8922"] || templatesByID[TEMPLATE_ID] || {};
  // Historic and community placeholders must not escape into pirate selection.
  for (const id of ["client-dungeon:8603", "client-dungeon:8922", "eve-university:Observatory_Flashpoint"]) {
    delete templatesByID[id];
  }
  templatesByID[TEMPLATE_ID] = createTemplate(clientTemplate);
  return { ...payload, templatesByID };
}

module.exports = {
  TEMPLATE_ID,
  SITE_FAMILY,
  POCHVEN_REGION_ID,
  ENTRY_ROOM_KEY,
  ROOM_KEY,
  GATE_KEY,
  EMPIRES,
  FACTION_WEIGHTINGS,
  empireChoices,
  chooseEmpire,
  SOURCE_REFS,
  CONFIG,
  geometry,
  ENCOUNTER: CONFIG,
  createTemplate,
  applyFlashpointContent,
};
