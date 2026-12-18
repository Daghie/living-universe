"use strict";

// Mission builder v1 (#565): LU combat missions from the committed catalog generated/combat.json
// (built by tools/lu-mission-builder/buildCombat.js; generated, never hand-edited).
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.4, 2.5, 12 A/D.
//
// The catalog is compact (ships, rooms, decor references, words); this module expands one row into:
//   - the mission shell registered with missionAuthority (one content ID = one fixed mission), and
//   - its site template, answered through templateRegistry for "lu-missions:gen:combat:..." IDs,
// both deterministically (positions are computed from the row, never random), so every boot and every
// call gives the same mission and the same site. Templates are built per call (accept, materialise and
// the mission tracker read them; never per tick).

const { combatContentID, combatTemplateID, PIRATE_FACTION_IDS, PIRATE_FACTION_KEYS, MAX_LEVEL } = require("./contentIds");
const { luTitle } = require("./shells");
// Engine reads go through the named mod API: a mod file never imports engine paths directly
// (modApi.test.js); the domain loads on first use.
const engine = require("../../modApi");

const KIND = "combat";
const CATALOG_FILE = "combat.json";
const SOURCE = "lu_missions_gen";
const ROOM_SPACING_M = 31457280; // rooms 2^25 m apart along x, like the stock and sample sites
const ACCELERATION_GATE_TYPE_ID = 17831;
const EXPIRATION_MINUTES = 10080;
// The combat ID plan: 22 designs x 3 jobs (design index 0-65; 0-17 v1, 18-38 combat mix B2, 39-65 the 12 Dec 2026 variety batch)
// x the pirate factions each design runs x levels 1-5 (a test ties this to the catalog). Placeholders cover exactly these IDs.
const DESIGN_COUNT = 66;
// Variety batch: the factions a design runs for, by base index (design / 3). The first thirteen bases run for all six.
// The builder (tools/lu-mission-builder/combatDesigns.js `factions`) must agree; a test ties the two.
const BASE_FACTIONS = Object.freeze({
  13: Object.freeze(["guristas", "angels", "blood", "sanshas", "serpentis"]), // beaconRace
  14: Object.freeze(["guristas", "angels", "blood", "sanshas"]), // siegeBattery
  15: Object.freeze(["angels", "blood", "sanshas", "serpentis"]), // bloodPit
  16: Object.freeze(["guristas", "angels", "blood", "serpentis"]), // blackMarket
  17: Object.freeze(["rogue_drones"]), // droneHive
  18: Object.freeze(["angels", "blood", "sanshas", "serpentis"]), // researchLab
  19: Object.freeze(["guristas", "angels", "blood", "serpentis"]), // ransomHulk
  20: Object.freeze(["guristas", "angels", "blood", "serpentis"]), // stolenArmory
  21: Object.freeze(["blood", "sanshas"]), // cultSanctum
});
function designRunsFor(design, factionKey) {
  const factions = BASE_FACTIONS[Math.floor(Number(design) / 3)];
  return !factions || factions.includes(factionKey);
}
const PLACEHOLDER_DUNGEON_ID = 213; // a real level 1 stock security dungeon the client resolves (sample C1)

function text(value) {
  return { messageID: null, text: String(value), metadata: null, tokens: null };
}

function rowsOf(catalog) {
  return (catalog && Array.isArray(catalog.missions)) ? catalog.missions : [];
}

function siteOf(catalog, row) {
  const site = catalog.sites && catalog.sites[row.site];
  if (!site || !Array.isArray(site.rooms) || !Array.isArray(site.waves)) throw new Error(`combat ${row.contentID}: no site ${row.site}`);
  return site;
}

function textOf(catalog, row) {
  const words = catalog.text && catalog.text[row.textKey];
  if (!words) throw new Error(`combat ${row.contentID}: no text ${row.textKey}`);
  // Text dedupe (b31 drones): constant lines live once in catalog.textCommon; the briefing is the offer line on one paragraph.
  const lines = { ...(catalog.textCommon || {}), ...words.lines };
  const offered = lines["messages.mission.offered.agentsays"];
  if (!lines["messages.mission.briefing"] && offered) lines["messages.mission.briefing"] = offered.replace(/<br><br>/g, " ");
  return { ...words, lines };
}

// The items recover jobs bring back (combatDesigns.js itemTypeID); held here because shells are also built before the
// item registry is loaded. luMissionsCombatObjectives checks them against the item data.
const RECOVER_ITEM_NAMES = Object.freeze({
  2595: "Encoded Data Chip", 2900: "Recovered Data Core", 11013: "Drug Contact List", 11635: "Personal Information Data",
  17893: "High-Tech Data Chip", 19730: "Communications Logs", 27276: "Black Box", 28190: "MicroLink Encoder/Decoder",
  28896: "Router Encryption Key", 28975: "Cargo Manifest", 29150: "Encrypted Ship Log", 29278: "Physical Samples",
  29936: "Accounting Records",
});

// the objective, worded as short as live's. Most players never read the story.
function objectiveLine(row) {
  if (row.job === "destroy" && row.target) return `Destroy the ${row.target.label}.`;
  if (row.job === "recover") return `Retrieve the ${RECOVER_ITEM_NAMES[row.itemTypeID] || "item"}.`;
  return "Destroy all enemies.";
}

// The objective goes first in the offer, the briefing and the in-progress reply (placeholder shells have no site).
function withObjective(catalog, row, lines) {
  if (!(catalog.sites && catalog.sites[row.site])) return lines;
  const objective = objectiveLine(row);
  const out = { ...lines };
  for (const [key, gap] of [["messages.mission.offered.agentsays", "<br><br>"], ["messages.mission.briefing", " "],
    ["messages.root.missioninprogress.agentsays", "<br><br>"]]) {
    if (out[key]) out[key] = `${objective}${gap}${out[key]}`;
  }
  return out;
}

function buildShell(catalog, row) {
  const words = textOf(catalog, row);
  const dungeonID = Number(catalog.dungeons && catalog.dungeons[`${row.factionKey}:${row.level}`]);
  if (!(dungeonID > 0)) throw new Error(`combat ${row.contentID}: no client dungeon for ${row.factionKey}:${row.level}`);
  const recover = row.job === "recover" && row.itemTypeID > 0;
  return {
    missionID: row.contentID,
    contentTemplate: "agent.missionTemplatizedContent_BasicKillMission",
    nameID: null,
    contentTags: [],
    messages: {},
    localizedName: text(luTitle(words.title)),
    localizedMessages: Object.fromEntries(Object.entries(withObjective(catalog, row, words.lines))
      .map(([key, value]) => [key, text(value)])),
    hasStandingRewards: false,
    fixedLpRewardAlpha: 0,
    fixedLpRewardOmega: 0,
    expirationTime: EXPIRATION_MINUTES,
    agentTypeID: null,
    corporationID: null,
    factionID: null,
    initialAgentGiftTypeID: null,
    initialAgentGiftQuantity: null,
    nodeGraphID: null,
    missionTemplateID: row.templateID,
    killMission: recover
      ? { dungeonID, objectiveTypeID: row.itemTypeID, objectiveQuantity: 1 }
      : { dungeonID, objectiveQuantity: 0 },
    courierMission: null,
    missionRewards: null,
    clientObjectives: null,
    extraStandings: null,
    remoteCompletable: null,
    missionKind: "encounter",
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

// Per-group placement (followup2 W93 round 2, DIAG-missions-20261128 options A + D) -----------------------
// Every wave used to stand on ONE ring 20-30 km from the room's warp-in: inside the stock 50 km NPC
// acquisition floor, so a whole wave aggroed at once. Now the ships of each wave stand in 1-3 groups; group
// centres lie on a ray whose heading is seeded by the site key (same site, same layout on every boot and
// every call). The room's first group is 44-46 km out; every later group is 10.1-11.8 km past the one before
// (owner range 10-12 km, margin left for metre rounding) and its ring stays beyond the stock 50 km floor, so
// at warp-in only the opener group is inside it. A group's ring is sized from the ships in that group only
// (4 km + 0.6 km x sqrt(count), the old formula). Waves of more than 8 ships are split in two, more than 16
// in three. A destroy job's lu-target stands at the centre of its wave's first group, so that group guards it
// at spawn; that first group's ring is widened to at least the structure's static type radius + 3 km, so no
// guard ship spawns inside the structure's own ball (a 9.2 km post would swallow a 4.6-6.2 km ring).
// A `split` wave (the rest of a wave too big to arrive at once, waveLimits.js) stands where its wave stood: it
// only arrives once that one is dead, and a new spot for every part put ships up to 157 km from the warp-in.
// Likewise a wave that would land beyond GROUP_MAX_CENTRE_M (many-wave sites) takes the second group's spot.
// Positions only: no trigger, acquisition or catalog-shape change. Aggro is per group (followup3
// passive-until-close, DIAG-missions-20261128 option B): every NPC entry carries `luPassive` (the site
// passive behaviour, never the stock `passive`, so the kill bounty is kept) and its `groupIndex`; a site
// pass or a hit wakes that group only (luMissions/passiveWake).
const OPENER_MIN_M = 44000;
const OPENER_SPREAD_M = 2000;
const GROUP_SPACING_MIN_M = 10100;
const GROUP_SPACING_SPREAD_M = 1700;
const ACQUISITION_FLOOR_M = 50000; // stock npcBehaviorLoop NPC_MIN_ACQUISITION_RANGE_METERS
const GROUP_CLEAR_SLACK_M = 100;
const GROUP_MAX_CENTRE_M = 95000;
const WAVE_SPLIT_AT = 8;
const WAVE_SPLIT_DEEP_AT = 16;
const GROUP_RING_BASE_M = 4000;
const GROUP_RING_SQRT_M = 600;
const STRUCTURE_RADIUS_FALLBACK_M = 10000; // static type radius when the SDE type record has none
const STRUCTURE_GUARD_CLEARANCE_M = 3000; // destroy first-group ring clears the structure's ball by 3 km

function siteSeed(siteKey) {
  let hash = 2166136261;
  for (let index = 0; index < siteKey.length; index += 1) {
    hash ^= siteKey.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededFraction(seed, salt) {
  let hash = (seed + Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35) >>> 0;
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

function groupCountOf(shipCount) {
  if (shipCount > WAVE_SPLIT_DEEP_AT) return 3;
  if (shipCount > WAVE_SPLIT_AT) return 2;
  return 1;
}

function groupSizesOf(shipCount, groupCount) {
  const base = Math.floor(shipCount / groupCount);
  const extra = shipCount % groupCount;
  return Array.from({ length: groupCount }, (_, index) => base + (index < extra ? 1 : 0));
}

function groupRingRadiusOf(shipCount) {
  return GROUP_RING_BASE_M + Math.round(GROUP_RING_SQRT_M * Math.sqrt(shipCount));
}

// The killable structure's ball radius is its static item type radius: the dungeon spawner reads
// typeRecord.radius for a killableStructure (dungeonUniverseSiteService buildKillableStructure). A type
// record without a usable radius falls back to 10 km, so the guard ring still clears any plausible ball.
function structureRadiusOf(typeID) {
  const typeRecord = engine.itemTypeRegistry.resolveItemByTypeID(typeID);
  const radius = Number(typeRecord && typeRecord.radius);
  return Number.isFinite(radius) && radius > 0 ? radius : STRUCTURE_RADIUS_FALLBACK_M;
}

// Every wave's ship offsets, split into groups: returns the per-ship offsets by wave index and the group
// centres/radii by room (groups in wave order) so the layout can be read back. `objective`, when given,
// names the destroy target's wave and static typeID: that wave's first group rings the structure.
// Builds no state.
function buildGroupLayout(siteKey, site, objective = null) {
  const seed = siteSeed(siteKey);
  const objectiveWave = objective && Number.isInteger(objective.waveIndex) ? objective.waveIndex : -1;
  const guardRingRadius = objectiveWave >= 0
    ? structureRadiusOf(objective.typeID) + STRUCTURE_GUARD_CLEARANCE_M
    : 0;
  const waveIndexesByRoom = new Map();
  site.waves.forEach((wave, waveIndex) => {
    if (!waveIndexesByRoom.has(wave.room)) waveIndexesByRoom.set(wave.room, []);
    waveIndexesByRoom.get(wave.room).push(waveIndex);
  });
  const offsetsByWave = new Map();
  const groupIndexByWave = new Map(); // waveIndex -> per-ship ordinal of its group within that wave
  const groupsByRoom = new Map();
  for (const [roomIndex, waveIndexes] of waveIndexesByRoom) {
    const roomSeed = (seed ^ Math.imul(roomIndex + 1, 0x27d4eb2d)) >>> 0;
    const heading = seededFraction(roomSeed, 0) * 2 * Math.PI;
    const ux = Math.cos(heading);
    const uz = Math.sin(heading);
    // Pass 1: the room's groups in wave order, with the ring each one will get. The objective wave's first
    // group gets the guard ring: wide enough that its ships stand outside the structure's own ball.
    const plan = [];
    let guardPlaced = false;
    let origin = null; // the first group of the latest wave that is not a split part
    for (const waveIndex of waveIndexes) {
      const ships = site.waves[waveIndex].ships;
      const sizes = groupSizesOf(ships.length, groupCountOf(ships.length));
      sizes.forEach((size, groupOrdinal) => {
        let radius = groupRingRadiusOf(size);
        if (!guardPlaced && waveIndex === objectiveWave) {
          radius = Math.max(radius, guardRingRadius);
          guardPlaced = true;
        }
        const echo = site.waves[waveIndex].split ? origin : null;
        const group = { waveIndex, size, radius, groupOrdinal, echo };
        plan.push(group);
        if (!echo && groupOrdinal === 0) origin = group;
      });
      offsetsByWave.set(waveIndex, new Array(ships.length));
      groupIndexByWave.set(waveIndex, new Array(ships.length));
    }
    // Pass 2: place the centres on the room's ray. The opener stands 44-46 km out. The first later group is
    // 10.1-11.8 km past the one before, but also far enough that its whole ring clears the 50 km acquisition
    // floor; if that floor needs more room than one spacing, the opener moves out instead (still <= 46 km).
    let distance = OPENER_MIN_M + seededFraction(roomSeed, 1) * OPENER_SPREAD_M;
    const spread = plan.filter((group) => !group.echo); // the groups that take their own spot on the ray
    if (spread.length > 1) {
      const firstLaterFloor = ACQUISITION_FLOOR_M + spread[1].radius + GROUP_CLEAR_SLACK_M;
      distance = Math.max(distance, firstLaterFloor - (GROUP_SPACING_MIN_M + GROUP_SPACING_SPREAD_M));
    }
    const cursorByWave = new Map();
    const roomGroups = [];
    plan.forEach((group, ordinal) => {
      let shared = group.echo;
      if (ordinal > 0 && !shared) {
        const spacing = GROUP_SPACING_MIN_M + seededFraction(roomSeed, 10 + ordinal) * GROUP_SPACING_SPREAD_M;
        const next = Math.max(distance + spacing, ACQUISITION_FLOOR_M + group.radius + GROUP_CLEAR_SLACK_M);
        if (next > GROUP_MAX_CENTRE_M && roomGroups.length > 1) {
          shared = roomGroups[1];
        } else distance = next;
      }
      const centerX = shared ? shared.centerX : Math.round(ux * distance);
      const centerZ = shared ? shared.centerZ : Math.round(uz * distance);
      Object.assign(group, { centerX, centerZ });
      // Whatever stands where the structure's guards stand keeps clear of the structure too.
      const guard = roomGroups.find((entry) => entry.waveIndex === objectiveWave);
      if (guard && guard.centerX === centerX && guard.centerZ === centerZ) group.radius = Math.max(group.radius, guardRingRadius);
      const phase = seededFraction(roomSeed, 500 + ordinal) * 2 * Math.PI;
      const offsets = offsetsByWave.get(group.waveIndex);
      const groupIndexes = groupIndexByWave.get(group.waveIndex);
      const cursor = cursorByWave.get(group.waveIndex) || 0;
      for (let index = 0; index < group.size; index += 1) {
        const angle = phase + (2 * Math.PI * index) / group.size;
        offsets[cursor + index] = {
          x: centerX + Math.round(group.radius * Math.cos(angle)),
          y: ((index % 5) - 2) * 700,
          z: centerZ + Math.round(group.radius * Math.sin(angle)),
        };
        groupIndexes[cursor + index] = group.groupOrdinal;
      }
      cursorByWave.set(group.waveIndex, cursor + group.size);
      roomGroups.push({ waveIndex: group.waveIndex, size: group.size, radius: group.radius, centerX, centerZ,
        ...(shared ? { shared: true } : {}) });
    });
    groupsByRoom.set(roomIndex, roomGroups);
  }
  return { offsetsByWave, groupsByRoom, groupIndexByWave };
}

function buildEncounters(row, site, ownerID) {
  const layout = buildGroupLayout(row.site, site,
    row.job === "destroy" && row.target ? { waveIndex: row.targetWave, typeID: row.target.typeID } : null);
  const encounters = [];
  site.waves.forEach((wave, waveIndex) => {
    const room = site.rooms[wave.room];
    const key = `wave_${String(waveIndex + 1).padStart(2, "0")}`;
    const positions = layout.offsetsByWave.get(waveIndex);
    const groupIndexes = layout.groupIndexByWave.get(waveIndex);
    const spawnEntries = wave.ships.map(([profileID, typeID, label], index) => ({
      key: `${key}_npc_${String(index + 1).padStart(2, "0")}`,
      entityKind: "npc",
      profileID,
      spawnQuery: profileID,
      typeID,
      label,
      ownerID,
      positionOffset: positions[index],
      // Passive until woken (luMissions/passiveWake): per-group index, and the LU flag the site reads
      // exactly like stock `passive` while careerLessonRuntime.isPassiveSiteNpc (bounty 0) stays off.
      groupIndex: groupIndexes[index],
      luPassive: true,
    }));
    if (row.job === "destroy" && row.target && waveIndex === row.targetWave) {
      // Stand the objective structure at the centre of its wave's first group, so that group's ring of ships
      // guards it at spawn. That group's ring is at least the structure's static type radius + 3 km, so every
      // guard ship stands at least 3 km outside the structure's ball.
      const firstGroup = layout.groupsByRoom.get(wave.room).find((group) => group.waveIndex === waveIndex);
      // The overview name says what to do with it: most players never read the briefing.
      spawnEntries.push({ key: "lu-target", entityKind: "killableStructure", typeID: row.target.typeID,
        label: row.target.overviewLabel || `${row.target.label} [DESTROY]`, ownerID, positionOffset: { x: firstGroup.centerX, y: 0, z: firstGroup.centerZ } });
    }
    const encounter = {
      key,
      label: wave.label,
      supported: true,
      deadspace: true,
      trigger: wave.trigger,
      roomKey: room.key,
      waveIndex: waveIndex + 1,
      // Design 12 D: amount and maxSpawnEntries always written, never below the entries list.
      amount: spawnEntries.length,
      maxSpawnEntries: spawnEntries.length,
      spawnQuery: wave.ships[0][0],
      spawnEntries,
    };
    if (wave.trigger === "timer") encounter.delaySeconds = Number(wave.delaySeconds) || 0;
    if (wave.maxAlive) encounter.maxAlive = wave.maxAlive;
    if (wave.trigger === "wave_cleared") encounter.prerequisiteKey = `wave_${String(waveIndex).padStart(2, "0")}`;
    encounters.push(encounter);
  });
  return encounters;
}

function buildProps(catalog, site) {
  const props = [];
  site.rooms.forEach((room) => {
    const decor = (catalog.decor && catalog.decor[room.decorKey]) || [];
    decor.forEach((prop, index) => {
      props.push({
        ...prop,
        key: `lu-dressing:${room.key.replace(/^room:/, "")}:${index + 1}`,
        source: `${SOURCE}:${room.decorKey}`,
        exact: true,
        roomKey: room.key,
        objectTriggerSpawn: false,
        sourcePosition: null,
      });
    });
  });
  return props;
}

function completionOf(row) {
  if (row.job === "destroy") {
    return { mode: "objective_target_destroyed", objectiveTargets: [{ key: "lu-target" }] };
  }
  if (row.job === "recover") {
    return { objectiveMode: "dungeon_fetch", completeObjectiveOnEncounterClear: false,
      cargo: { typeID: row.itemTypeID, quantity: 1 } };
  }
  return { objectiveMode: "destroy_all_encounters" };
}

function fetchObjectiveOf(row, site, encounters) {
  if (row.job !== "recover") return null;
  const waveIndex = site.waves.findIndex((wave) => wave.commander === true);
  const encounter = encounters[waveIndex];
  if (!encounter) throw new Error(`combat ${row.contentID}: recover job without a commander wave`);
  const commander = encounter.spawnEntries[0];
  return {
    objectiveTypeID: row.itemTypeID,
    objectiveQuantity: 1,
    mechanic: "container_on_trigger_kill",
    triggerEntity: { typeID: commander.typeID },
    triggerEncounterKey: encounter.key,
    triggerSpawnKey: commander.key,
  };
}

function buildTemplate(catalog, row) {
  const words = textOf(catalog, row);
  const site = siteOf(catalog, row);
  const ownerID = PIRATE_FACTION_IDS[row.factionKey];
  const title = luTitle(words.title);
  const roomProfiles = site.rooms.map((room, index) => ({
    roomKey: room.key,
    label: room.label,
    position: [index * ROOM_SPACING_M, 0, 0],
    initialState: index === 0 ? "active" : "pending",
    objectiveKeys: [],
  }));
  const gateProfiles = site.rooms.slice(0, -1).map((room, index) => ({
    key: `gate_${String(index + 1).padStart(3, "0")}`,
    gateKey: `gate:${site.rooms[index + 1].key.replace(/^room:/, "")}`,
    typeID: ACCELERATION_GATE_TYPE_ID,
    label: "Acceleration Gate",
    roomKey: room.key,
    typeNameCandidates: ["Acceleration Gate"],
    positionOffset: { x: 0, y: 0, z: 9000 },
    destinationRoomKey: site.rooms[index + 1].key,
    // A clear job needs every ship dead, so its gates open as each pocket is cleared (the site runtime unlocks a
    // locked gate then). Destroy and recover jobs only need their target, so their gates stay open.
    initialState: row.job === "clear" ? "locked" : "unlocked",
    allowedShipsList: null,
    allowedRaces: [],
  }));
  const encounters = buildEncounters(row, site, ownerID);
  const fetchObjective = fetchObjectiveOf(row, site, encounters);
  return {
    templateID: row.templateID,
    source: SOURCE,
    sourcePriority: 0,
    sourceConfidence: "authored",
    siteFamily: "mission",
    siteKind: "combat",
    siteOrigin: "agentMission",
    sourceDungeonID: Number(catalog.dungeons[`${row.factionKey}:${row.level}`]),
    resolvedName: title,
    title,
    name: title,
    factionID: ownerID,
    difficulty: row.level,
    entryRoomKey: site.rooms[0].key,
    siteSceneProfile: { source: SOURCE, roomProfiles, gateProfiles, structureProfiles: [] },
    populationHints: {
      source: SOURCE,
      siteFamily: "mission",
      siteKind: "combat",
      encounters,
      containers: [],
      hazards: [],
      environmentProps: buildProps(catalog, site),
      completion: completionOf(row),
      ...(fetchObjective ? { fetchObjective } : {}),
    },
  };
}

// Checks a row against its own IDs so a stale or hand-edited catalog cannot register a mismatched mission.
function checkRow(row) {
  const ids = { design: row.design, factionKey: row.factionKey, level: row.level };
  if (row.contentID !== combatContentID(ids) || row.templateID !== combatTemplateID(ids)) {
    throw new Error(`combat row ${row.contentID}: IDs do not match design ${row.design} ${row.factionKey} L${row.level}`);
  }
}

function indexCatalog(catalog) {
  const byContentID = new Map();
  const byTemplateKey = new Map();
  const byLevelFaction = new Map(); // "level:factionKey" -> [contentID]
  for (const row of rowsOf(catalog)) {
    checkRow(row);
    byContentID.set(row.contentID, row);
    byTemplateKey.set(`${row.design}:${row.factionKey}:${row.level}`, row);
    const key = `${row.level}:${row.factionKey}`;
    if (!byLevelFaction.has(key)) byLevelFaction.set(key, []);
    byLevelFaction.get(key).push(row.contentID);
  }
  for (const list of byLevelFaction.values()) list.sort((a, b) => a - b);
  return { byContentID, byTemplateKey, byLevelFaction };
}

// When combat.json cannot be read or built: one plain shell per combat content ID, so missions pilots already
// accepted keep resolving (the stock reconcile then keeps them); the generator offers nothing without a catalog.
function placeholderShells() {
  const shells = [];
  for (let design = 0; design < DESIGN_COUNT; design += 1) {
    for (const factionKey of PIRATE_FACTION_KEYS) {
      if (!designRunsFor(design, factionKey)) continue;
      for (let level = 1; level <= MAX_LEVEL; level += 1) {
        const ids = { design, factionKey, level };
        shells.push(buildShell({ dungeons: { [`${factionKey}:${level}`]: PLACEHOLDER_DUNGEON_ID },
          text: { placeholder: { title: "Combat Mission", lines: {
            "messages.mission.briefing": "This mission's details are not available on this server right now.",
            "messages.root.missioninprogress.agentsays": "Finish the job or quit it; I cannot tell you more right now.",
          } } } }, { contentID: combatContentID(ids), templateID: combatTemplateID(ids), factionKey, level,
          textKey: "placeholder", job: "clear" }));
      }
    }
  }
  return shells;
}

/** The content kind for content.js: shells of every row, and the gen: template source. */
function contentKind() {
  return {
    kind: KIND,
    file: CATALOG_FILE,
    fallbackShells: placeholderShells,
    shells: (catalog) => {
      const index = indexCatalog(catalog);
      return [...index.byContentID.values()].map((row) => buildShell(catalog, row));
    },
    templateSource: (catalog) => {
      const index = indexCatalog(catalog);
      return (parsed) => {
        const row = index.byTemplateKey.get(`${parsed.design}:${parsed.factionKey}:${parsed.level}`);
        return row ? buildTemplate(catalog, row) : null;
      };
    },
  };
}

module.exports = { KIND, CATALOG_FILE, SOURCE, DESIGN_COUNT, BASE_FACTIONS, designRunsFor, siteOf, RECOVER_ITEM_NAMES, objectiveLine, buildShell, placeholderShells, buildTemplate, indexCatalog, contentKind, buildGroupLayout };
