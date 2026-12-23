"use strict";

// Mission builder v1 (#565): the LU combat catalog (975 missions since combat mix B2, 22 Nov 2026; 1170 with rogue drones, b31 step 5), its site templates and the combat generator.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.4, 2.5, 3, 4, 6, 8, 12 A/C/D.
// No world, no server: the catalog is the committed generated/combat.json; the agent index, security and
// settings are injected. The last test rebuilds the catalog from reference data (skipped without it).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const contentIds = require("../src/_secondary/luMissions/contentIds");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const { createCombatMissions, lpSecurityFactor, menuSizeOf, DEFAULT_MENU_SIZE } = require("../src/_secondary/luMissions/combatMissions");
const { DAY_MS } = require("../src/_secondary/luMissions/picker");

const CATALOG_PATH = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const kind = combatCatalog.contentKind();
const templateOf = kind.templateSource(catalog);

const SITE_CAPS = { npcsPerWave: 96, gates: 6, containers: 24, exactProps: 512 };

function template(row) {
  return templateOf(contentIds.parseTemplateID(row.templateID));
}

// ---- catalog ---------------------------------------------------------------------------------------------

// Variety batch (12 Dec 2026): 1170 original missions (39 designs x 6 factions x 5 levels) plus 480 from nine more bases (design 39-65),
// each run for the pirate factions its `factions` list names (a drone hive is for drones only).
const ORIGINAL_DESIGNS = 39;
const { DESIGNS: DESIGN_SPECS } = require("../../tools/lu-mission-builder/combatDesigns");
const designSpecOf = (row) => DESIGN_SPECS.find((design) => design.key === row.base);
test("1650 combat missions: 1170 from the 39 original designs x 6 factions x levels 1-5 plus 480 from the 27 variety designs, IDs in the combat block, 1:1 with templates", () => {
  assert.equal(catalog.missions.length, 1650);
  assert.equal(catalog.missions.filter((row) => row.design < ORIGINAL_DESIGNS).length, 1170);
  assert.equal(combatCatalog.DESIGN_COUNT, 66);
  assert.equal(new Set(catalog.missions.map((row) => row.base)).size, 22);
  const ids = new Set();
  for (const row of catalog.missions) {
    assert.ok(!ids.has(row.contentID), `duplicate ${row.contentID}`);
    ids.add(row.contentID);
    const parsed = contentIds.parseContentID(row.contentID);
    assert.deepEqual(parsed, { kind: "combat", design: row.design, factionKey: row.factionKey, level: row.level });
    assert.equal(contentIds.templateIDForContent(row.contentID), row.templateID);
    assert.equal(contentIds.contentIDForTemplate(row.templateID), row.contentID);
  }
  for (let design = 0; design < 66; design += 1) {
    for (const factionKey of contentIds.PIRATE_FACTION_KEYS) {
      for (let level = 1; level <= 5; level += 1) {
        const id = contentIds.combatContentID({ design, factionKey, level });
        // the combat catalog and the server-side faction table agree on which (design, faction) pairs exist
        assert.equal(ids.has(id), combatCatalog.designRunsFor(design, factionKey), `${design} ${factionKey} L${level}`);
      }
    }
  }
  for (const design of DESIGN_SPECS) {
    if (!design.factions) continue;
    assert.deepEqual([...combatCatalog.BASE_FACTIONS[DESIGN_SPECS.indexOf(design)]], design.factions, `${design.key}: factions`);
  }
});

test("every shell: 'LU - ' title, kill mission on a real client dungeon of its faction and level, words filled", () => {
  const shells = kind.shells(catalog);
  assert.equal(shells.length, 1650);
  for (const shell of shells) {
    const row = catalog.missions.find((mission) => mission.contentID === shell.missionID);
    assert.match(shell.localizedName.text, /^LU - \S/);
    assert.equal(shell.missionKind, "encounter");
    assert.equal(shell.contentTemplate, "agent.missionTemplatizedContent_BasicKillMission");
    assert.equal(shell.missionTemplateID, row.templateID);
    assert.equal(shell.killMission.dungeonID, catalog.dungeons[`${row.factionKey}:${row.level}`]);
    assert.ok(shell.killMission.dungeonID > 0);
    if (row.job === "recover") {
      assert.equal(shell.killMission.objectiveTypeID, row.itemTypeID);
      assert.equal(shell.killMission.objectiveQuantity, 1);
    } else {
      assert.equal(shell.killMission.objectiveTypeID, undefined);
    }
    for (const line of Object.values(shell.localizedMessages)) {
      assert.ok(line.text.length > 10);
      assert.doesNotMatch(line.text, /[{}]/);
    }
    assert.equal(shell.fixedLpRewardAlpha, 0, "LP is authored per offer, not on the shell");
  }
});

test("every site template: mission family, caps of design 12 D, one completion mode per job", () => {
  for (const row of catalog.missions) {
    const site = template(row);
    assert.ok(site, `no template ${row.templateID}`);
    assert.equal(site.templateID, row.templateID);
    assert.equal(site.siteFamily, "mission");
    assert.equal(site.difficulty, row.level);
    const hints = site.populationHints;
    const rooms = site.siteSceneProfile.roomProfiles.map((room) => room.roomKey);
    assert.equal(site.entryRoomKey, rooms[0]);
    assert.ok(site.siteSceneProfile.gateProfiles.length <= SITE_CAPS.gates);
    assert.equal(site.siteSceneProfile.gateProfiles.length, rooms.length - 1);
    assert.ok(site.siteSceneProfile.gateProfiles.every((gate) => gate.initialState === (row.job === "clear" ? "locked" : "unlocked")),
      `${row.templateID}: only a clear job locks its gates`);
    assert.ok(hints.containers.length <= SITE_CAPS.containers);
    assert.ok(hints.environmentProps.length <= SITE_CAPS.exactProps);
    assert.ok(hints.environmentProps.length > 0, "real stock scenery in every site");
    assert.ok(hints.environmentProps.every((prop) => prop.exact === true && rooms.includes(prop.roomKey) && prop.typeID > 0));
    const keys = new Set();
    for (const encounter of hints.encounters) {
      assert.ok(rooms.includes(encounter.roomKey));
      assert.equal(encounter.amount, encounter.spawnEntries.length);
      assert.ok(encounter.maxSpawnEntries >= encounter.amount, "maxSpawnEntries >= amount on every wave");
      assert.ok(encounter.amount <= SITE_CAPS.npcsPerWave);
      assert.ok(encounter.spawnQuery, "every wave carries a spawnQuery (DUSS drops waves without one)");
      if (encounter.trigger === "wave_cleared") assert.ok(hints.encounters.some((other) => other.key === encounter.prerequisiteKey));
      for (const entry of encounter.spawnEntries) {
        assert.ok(!keys.has(entry.key));
        keys.add(entry.key);
        if (entry.entityKind === "npc") {
          assert.ok(entry.profileID && entry.typeID > 0);
          assert.equal(entry.ownerID, contentIds.PIRATE_FACTION_IDS[row.factionKey]);
        }
      }
    }
    const structures = hints.encounters.flatMap((encounter) => encounter.spawnEntries)
      .filter((entry) => entry.entityKind === "killableStructure");
    if (row.job === "destroy") {
      assert.equal(structures.length, 1);
      assert.equal(structures[0].key, "lu-target");
      assert.equal(structures[0].typeID, row.target.typeID);
      assert.deepEqual(hints.completion, { mode: "objective_target_destroyed", objectiveTargets: [{ key: "lu-target" }] });
    } else {
      assert.equal(structures.length, 0);
    }
    if (row.job === "recover") {
      const fetch = hints.fetchObjective;
      assert.equal(fetch.mechanic, "container_on_trigger_kill");
      assert.equal(fetch.objectiveTypeID, row.itemTypeID);
      const trigger = hints.encounters.find((encounter) => encounter.key === fetch.triggerEncounterKey);
      const commander = trigger && trigger.spawnEntries.find((entry) => entry.key === fetch.triggerSpawnKey);
      assert.ok(commander, "the trigger is a real spawn entry");
      assert.equal(commander.typeID, fetch.triggerEntity.typeID);
      assert.equal(trigger.spawnEntries.length, 1, "the commander wave is the commander alone");
      assert.equal(hints.completion.objectiveMode, "dungeon_fetch");
    } else {
      assert.equal(hints.fetchObjective, undefined);
    }
    if (row.job === "clear") assert.equal(hints.completion.objectiveMode, "destroy_all_encounters");
  }
});

test("sites stay inside 70-130 % of the stock median hit points of their level (owner Q1 = A)", () => {
  assert.deepEqual(catalog.band, { min: 0.7, max: 1.3 });
  assert.equal(Object.keys(catalog.sites).length, 1650, "b31 Variety V1: one site per job (1170 original + 480 variety)");
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    assert.ok(site.stats.ratio >= 0.7 && site.stats.ratio <= 1.3, `${siteKey} at ${site.stats.ratio}`);
  }
});

// T3/T4/T6 b31 Variety V1 (owner orders 43/44, design DESIGN-missions-variety-20261123.md sections 4 and 6): each job of a
// base has its own site with its own flavour and ships, so an agent's 39 offers are 39 different fights.
const shipKey = (site) => JSON.stringify(site.waves.map((wave) => wave.ships.map(([profileID]) => profileID).sort()));
test("T3 per base, faction and level: the 3 jobs have 3 sites, 3 different flavours, at least 2 different ship sets", () => {
  const groups = new Map();
  for (const row of catalog.missions) {
    const key = `${row.base}:${row.factionKey}:${row.level}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  assert.equal(groups.size, 13 * 6 * 5 + 32 * 5, "390 original + 160 variety (design, faction, level) groups");
  for (const [key, rows] of groups) {
    assert.equal(rows.length, 3, key);
    const sites = rows.map((row) => catalog.sites[row.site]);
    const fixedFlavour = designSpecOf(rows[0]).flavour; // variety designs may fix one flavour for all three jobs
    assert.equal(new Set(rows.map((row) => row.site)).size, 3, `${key}: 3 sites`);
    assert.equal(new Set(sites.map((site) => site.flavour)).size, fixedFlavour ? 1 : 3, `${key}: flavours`);
    if (fixedFlavour) assert.ok(sites.every((site) => site.flavour === fixedFlavour), `${key}: fixed flavour ${fixedFlavour}`);
    // Rogue drones at L1 (b31 step 5): the stock L1 drone roster is two cheap frigates (Infester, Render) that each take ~1/3 of the
    // site, so the 3 jobs can share one ship set; their sites still differ by flavour, rooms and waves (T4 stays 39 fights).
    if (!(rows[0].factionKey === "rogue_drones" && rows[0].level === 1) && !fixedFlavour && rows[0].design < ORIGINAL_DESIGNS) assert.ok(new Set(sites.map(shipKey)).size >= 2, `${key}: ship sets`);
    // same design rooms and decor (picker layout rule); L4/L5 non-classic sites may add one approach room in front
    const tail = Math.min(...sites.map((site) => site.rooms.length));
    for (const site of sites) assert.deepEqual(site.rooms.slice(-tail), sites[0].rooms.slice(-tail), `${key}: same rooms and decor`);
  }
});

test("T4 per agent bucket (faction x level): every offer is a distinct fight (rooms + waves + ships); 39 originals plus the variety designs", () => {
  const buckets = new Map();
  for (const row of catalog.missions) {
    const key = `${row.factionKey}:${row.level}`;
    if (!buckets.has(key)) buckets.set(key, new Set());
    const site = catalog.sites[row.site];
    buckets.get(key).add(JSON.stringify([site.rooms.map((room) => room.decorKey), site.waves.map((wave) => wave.trigger), shipKey(site)]));
  }
  assert.equal(buckets.size, 30);
  for (const [key, fights] of buckets) {
    const [factionKey, level] = key.split(":");
    const offers = catalog.missions.filter((row) => row.factionKey === factionKey && String(row.level) === level).length;
    assert.ok(offers >= 39, `${key}: at least the 39 original offers`);
    // original designs: every offer is its own fight. A variety design's one-room site can look alike across two of its
    // three jobs when the faction's hull pool is tiny (blood L1 frigates), so allow up to two repeats per variety base.
    const varietyBases = new Set(catalog.missions.filter((row) => row.factionKey === factionKey && String(row.level) === level &&
      row.design >= ORIGINAL_DESIGNS).map((row) => row.base)).size;
    // L1 rogue drones field two hulls: with waves coming by kills instead of the clock (12 Dec 2026), its three jobs
    // can share a line-up and differ by objective only (as T3 already allows for their ship sets).
    const floor = key === "rogue_drones:1" ? 34 : Math.max(39, offers - 2 * varietyBases);
    assert.ok(fights.size >= floor, `${key}: ${fights.size} distinct of ${offers}`);
  }
});

test("T6 b31 wave patterns: only on_load/on_room_active/wave_cleared/timer; timers only in the last room (15-90 s); rooms open as written; 3 patterns per base", () => {
  const allowed = new Set(["on_load", "on_room_active", "wave_cleared", "timer"]);
  const patterns = new Map();
  for (const row of catalog.missions) {
    const site = catalog.sites[row.site];
    const key = `${row.base}:${row.factionKey}:${row.level}`;
    if (!patterns.has(key)) patterns.set(key, new Set());
    patterns.get(key).add(site.pattern);
    assert.match(String(site.pattern), /^(classic|reinforce|trickle)$/, row.site);
    site.waves.forEach((wave, index) => {
      assert.ok(allowed.has(wave.trigger), `${row.site} wave ${index} trigger ${wave.trigger}`);
      if (wave.trigger === "timer") {
        assert.equal(wave.room, site.rooms.length - 1, `${row.site}: timer only in the last room (no onward gate, R17 C2)`);
        assert.ok(wave.delaySeconds >= 15 && wave.delaySeconds <= 90, `${row.site}: delay ${wave.delaySeconds}`);
      }
      const firstOfRoom = site.waves.findIndex((other) => other.room === wave.room) === index;
      if (firstOfRoom) assert.equal(wave.trigger, wave.room === 0 ? "on_load" : "on_room_active", `${row.site} room ${wave.room}`);
    });
    assert.ok(site.waves.at(-1).commander && site.waves.at(-1).room === site.rooms.length - 1, `${row.site}: commander last`);
  }
  for (const [key, set] of patterns) {
    const base = key.split(":")[0];
    const fixed = DESIGN_SPECS.find((design) => design.key === base).pattern;
    assert.equal(set.size, fixed ? 1 : 3, `${key}: patterns`);
    if (fixed) assert.deepEqual([...set], [fixed], `${key}: fixed pattern`);
  }
});

// T17 b31 briefing bands (owner order 52 item 5, design ADDENDUM 52 B3): one briefing per level of a design, job and
// faction (3 bands x 2 variants); the 450 v1 missions (bases 0-5) keep one title at every level.
test("T17 briefings: every text resolves (M5); no two levels of one design/job/faction share the offer text; 3 bands; v1 titles frozen", () => {
  const groups = new Map();
  for (const row of catalog.missions) {
    const key = `${row.base}:${row.job}:${row.factionKey}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const v1Bases = new Set(catalog.missions.filter((row) => row.design < 18).map((row) => row.base));
  assert.equal(v1Bases.size, 6);
  // M5 (R16): every row's text key resolves and every line is a non-empty string with no token left.
  for (const row of catalog.missions) {
    const text = catalog.text[row.textKey];
    assert.ok(text && typeof text.title === "string" && text.title.length > 0, `${row.contentID} title`);
    for (const [name, line] of Object.entries(text.lines)) {
      assert.ok(typeof line === "string" && line.length > 0 && !/\{\w+\}|undefined/.test(line), `${row.contentID} ${name}`);
    }
  }
  for (const [key, rows] of groups) {
    assert.equal(rows.length, 5, key);
    const says = rows.map((row) => catalog.text[row.textKey].lines["messages.mission.offered.agentsays"]);
    assert.equal(new Set(says).size, 5, `${key}: 5 different briefings`);
    assert.equal(new Set(rows.map((row) => row.textKey.split(":").at(-2))).size, 3, `${key}: 3 bands`);
    const titles = new Set(rows.map((row) => catalog.text[row.textKey].title));
    if (v1Bases.has(rows[0].base)) assert.equal(titles.size, 1, `${key}: v1 title frozen`);
    else assert.equal(titles.size, 3, `${key}: a title per band`);
  }
});

// T16 b31 layouts per level (owner order 52 / 63, design ADDENDUM 52 B2): rooms and waves (commander included) per level.
test("T16 layouts per level: L1 1 room 2 waves, L2 1-2 rooms 3 waves, L3 2-3 rooms 3-4 waves, L4 3-4 rooms 4-5, L5 3-4 rooms 5; L4/L5 have both 3 and 4", () => {
  const roomCounts = { 4: new Set(), 5: new Set() };
  const spec = { 1: [[1, 1], [2, 2]], 2: [[1, 2], [3, 3]], 3: [[2, 3], [3, 4]], 4: [[3, 4], [4, 5]], 5: [[3, 4], [5, 5]] };
  // The variety designs (12 Dec 2026) may cap their rooms and floor their waves (design `maxRooms`/`minWaves`), so this
  // ladder is the original 13 bases' contract; the variety designs have their own test below.
  for (const row of catalog.missions.filter((mission) => mission.design < ORIGINAL_DESIGNS)) {
    const site = catalog.sites[row.site];
    const [[roomsLow, roomsHigh], [wavesLow, wavesHigh]] = spec[row.level];
    assert.ok(site.rooms.length >= roomsLow && site.rooms.length <= roomsHigh, `${row.site}: ${site.rooms.length} rooms`);
    if (roomCounts[row.level]) roomCounts[row.level].add(site.rooms.length);
    // A `split` wave is the rest of the one before it (tools/lu-mission-builder/waveLimits.js).
    const waves = site.waves.filter((wave) => !wave.split).length;
    assert.ok(waves >= wavesLow && waves <= wavesHigh, `${row.site}: ${waves} waves`);
    for (let room = 0; room < site.rooms.length; room += 1) {
      assert.ok(site.waves.some((wave) => wave.room === room && !wave.commander), `${row.site}: room ${room} has a wave`);
      assert.ok(Array.isArray(catalog.decor[site.rooms[room].decorKey]), `${row.site}: room ${room} decor`);
    }
  }
  for (const level of [4, 5]) assert.deepEqual([...roomCounts[level]].sort(), [3, 4], `L${level} room counts (coord Q-C4 = A)`);
});

test("variety designs: fixed wave lists end in one commander, timers stay in the last room and land within 90 s, and rooms respect maxRooms/minWaves", () => {
  const variety = catalog.missions.filter((row) => row.design >= ORIGINAL_DESIGNS);
  assert.equal(variety.length, 480);
  for (const row of variety) {
    const site = catalog.sites[row.site];
    const spec = designSpecOf(row);
    assert.equal(site.waves.filter((wave) => wave.commander).length, 1, `${row.site}: exactly one commander`);
    assert.ok(site.waves.at(-1).commander, `${row.site}: the commander is the last wave`);
    if (spec.maxRooms) assert.ok(site.rooms.length <= spec.maxRooms, `${row.site}: ${site.rooms.length} rooms`);
    if (spec.minWaves) assert.ok(site.waves.length >= spec.minWaves, `${row.site}: ${site.waves.length} waves`);
    if (spec.pattern) assert.equal(site.pattern, spec.pattern, `${row.site}: fixed pattern`);
    if (spec.markObjective && row.job === "destroy") {
      assert.match(row.target.overviewLabel, /\[DESTROY\]$/, `${row.site}: the overview label names the job`);
    }
    const timers = site.waves.filter((wave) => wave.trigger === "timer");
    // finite by construction: a timer wave is an entry in this list, never a repeating spawn
    assert.ok(timers.length <= site.waves.length - 1, `${row.site}: timers are a fixed part of the list`);
    for (const wave of timers) assert.ok(wave.delaySeconds > 0 && wave.delaySeconds <= 90, `${row.site}: delay ${wave.delaySeconds}`);
  }
  // Beacon Race reinforces on timers from the first level on; a Drone Hive is for rogue drones only
  for (const row of variety.filter((mission) => mission.base === "beaconRace")) {
    assert.ok(catalog.sites[row.site].waves.some((wave) => wave.trigger === "timer"), `${row.site}: reinforcements on a timer`);
  }
  assert.deepEqual([...new Set(variety.filter((row) => row.base === "droneHive").map((row) => row.factionKey))], ["rogue_drones"]);
});

// S1 b31 (R17): the 39 offers at one agent (faction x level) do not all open with the same sentence.
test("S1 briefing openings: every faction x level bucket uses at least 3 different opening sentences", () => {
  const openings = new Map();
  for (const row of catalog.missions) {
    const key = `${row.factionKey}:${row.level}`;
    if (!openings.has(key)) openings.set(key, new Set());
    openings.get(key).add(catalog.text[row.textKey].lines["messages.mission.offered.agentsays"].split(". ")[0]);
  }
  assert.equal(openings.size, 30);
  for (const [key, set] of openings) assert.ok(set.size >= 3, `${key}: ${set.size} openings`);
});

test("templates are deterministic and every call gets its own copy", () => {
  const row = catalog.missions.find((mission) => mission.job === "destroy" && mission.level === 4);
  const first = template(row);
  const second = template(row);
  assert.deepEqual(first, second);
  first.populationHints.encounters.length = 0;
  assert.ok(template(row).populationHints.encounters.length > 0);
});

test("a hand-edited row whose IDs disagree is refused", () => {
  const broken = JSON.parse(JSON.stringify(catalog));
  broken.missions[0].level = broken.missions[0].level === 1 ? 2 : 1;
  assert.throws(() => combatCatalog.indexCatalog(broken), /IDs do not match/);
});

// ---- generator -------------------------------------------------------------------------------------------

const AGENTS = {
  101: { band: "highsec", level: 1, pirateKey: "guristas", solarSystemID: 1001 },
  104: { band: "highsec", level: 4, pirateKey: "serpentis", solarSystemID: 1001 },
  105: { band: "highsec", level: 5, pirateKey: "serpentis", solarSystemID: 1001 },
  201: { band: "lowsec", level: 1, pirateKey: "angels", solarSystemID: 2001 },
  205: { band: "lowsec", level: 5, pirateKey: "blood", solarSystemID: 2001 },
  301: { band: "nullsec", level: 4, pirateKey: "sanshas", solarSystemID: 3001 },
  401: { band: "highsec", level: 2, pirateKey: null, solarSystemID: 1001 },
};
const SECURITY = { 1001: 0.9, 2001: 0.3, 3001: -0.4 };

function agentRecord(agentID, extra = {}) {
  return { agentID, level: AGENTS[agentID].level, missionKind: "encounter", solarSystemID: AGENTS[agentID].solarSystemID,
    isInSpace: false, ...extra };
}

function generator(overrides = {}, { ordinary = () => true, connectionsOf = undefined } = {}) {
  const settings = { enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4, ...overrides };
  let indexReads = 0;
  const combat = createCombatMissions({
    catalog,
    agentIndex: { get: (agentID) => { indexReads += 1; return AGENTS[agentID] ? { agentID, ...AGENTS[agentID] } : null; } },
    isOrdinarySecurityAgent: ordinary,
    securityOf: (systemID) => SECURITY[systemID],
    settings: () => settings,
    ...(connectionsOf ? { connectionsOf } : {}),
  });
  return { combat, settings, indexReads: () => indexReads };
}

test("claims: high-sec L1-L4, low-sec L1-L5 (owner Q5 = B), never null-sec, L5 high-sec, no pirate or switch off", () => {
  const { combat, settings } = generator();
  assert.equal(combat.claims(agentRecord(101)), true);
  assert.equal(combat.claims(agentRecord(104)), true);
  assert.equal(combat.claims(agentRecord(105)), false);
  assert.equal(combat.claims(agentRecord(201)), true);
  assert.equal(combat.claims(agentRecord(205)), true);
  assert.equal(combat.claims(agentRecord(301)), false);
  assert.equal(combat.claims(agentRecord(401)), false);
  assert.equal(combat.claims(agentRecord(101, { missionKind: "mining" })), false);
  assert.equal(combat.claims(agentRecord(101, { isInSpace: true })), false);
  settings.lowSecMinLevel = 2;
  assert.equal(combat.claims(agentRecord(201)), false);
  settings.highSecMaxLevel = 5;
  assert.equal(combat.claims(agentRecord(105)), true);
  settings.enabled = false;
  assert.equal(combat.claims(agentRecord(101)), false);
  assert.equal(combat.offer(agentRecord(101), 9000001, Date.now()), null);
  const storyline = generator({}, { ordinary: () => false }).combat;
  assert.equal(storyline.claims(agentRecord(101)), false);
});

test("offers: the agent's level and local pirate, deterministic, a menu of at most luMissionsCombatMenuSize per agent and day", () => {
  const nowMs = 2000 * DAY_MS + 5000;
  const a = generator().combat;
  const b = generator().combat;
  const seen = new Set();
  for (let n = 0; n < 12; n += 1) {
    const one = a.offer(agentRecord(104), 9000001, nowMs);
    const two = b.offer(agentRecord(104), 9000001, nowMs);
    assert.equal(one.missionID, two.missionID, "same inputs, same offer in another process");
    const row = catalog.missions.find((mission) => mission.contentID === one.missionID);
    assert.equal(row.level, 4);
    assert.equal(row.factionKey, "serpentis");
    seen.add(one.missionID);
  }
  assert.ok(seen.size >= 10 && seen.size <= 12, `menu of 16 (default): 12 offers give at least 10 missions ${[...seen]}`);
  // Menus change with the day for at least some agents.
  let changed = 0;
  for (const agentID of [101, 104, 201, 205]) {
    const today = new Set();
    const tomorrow = new Set();
    const g = generator().combat;
    for (let n = 0; n < 10; n += 1) today.add(g.offer(agentRecord(agentID), 9000002, nowMs).missionID);
    for (let n = 0; n < 10; n += 1) tomorrow.add(g.offer(agentRecord(agentID), 9000002, nowMs + DAY_MS).missionID);
    if ([...today].sort().join() !== [...tomorrow].sort().join()) changed += 1;
  }
  assert.ok(changed >= 2);
});

// Owner order item 7 (22 Nov 2026): a menu of 3 made pilots meet the same missions again and again.
test("mix: 8 offers in a row at one agent in one day give at least 5 missions and no repeat within any 5", () => {
  const nowMs = 2000 * DAY_MS + 5000;
  for (const agentID of [101, 104, 201, 205]) {
    for (const characterID of [9000101, 9000102, 9000103]) {
      const { combat } = generator();
      const picks = [];
      for (let n = 0; n < 8; n += 1) picks.push(combat.offer(agentRecord(agentID), characterID, nowMs).missionID);
      assert.ok(new Set(picks).size >= 5, `agent ${agentID} pilot ${characterID}: ${picks}`);
      for (let i = 0; i + 5 <= picks.length; i += 1) {
        assert.equal(new Set(picks.slice(i, i + 5)).size, 5, `agent ${agentID} pilot ${characterID} repeats: ${picks}`);
      }
    }
  }
});

test("mix: with 3 or more site layouts in the menu, 8 offers in a row never show the same layout twice running", () => {
  const { dailyMenu, dayIndex } = require("../src/_secondary/luMissions/picker");
  const byID = new Map(catalog.missions.map((row) => [row.contentID, row]));
  let checked = 0;
  for (let dayOffset = 0; dayOffset < 5; dayOffset += 1) {
    const nowMs = (2000 + dayOffset) * DAY_MS + 5000;
    for (const agentID of [101, 104, 201, 205]) {
      const agent = AGENTS[agentID];
      const bucket = catalog.missions.filter((row) => row.level === agent.level && row.factionKey === agent.pirateKey)
        .map((row) => row.contentID);
      const menu = dailyMenu({ agentID, day: dayIndex(nowMs), candidates: bucket, size: DEFAULT_MENU_SIZE });
      if (new Set(menu.map((id) => byID.get(id).base)).size < 3) continue;
      for (const characterID of [9000121, 9000122]) {
        const { combat } = generator();
        const bases = [];
        for (let n = 0; n < 8; n += 1) bases.push(byID.get(combat.offer(agentRecord(agentID), characterID, nowMs).missionID).base);
        for (let i = 1; i < bases.length; i += 1) assert.notEqual(bases[i], bases[i - 1], `agent ${agentID}: ${bases}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 20, `checked ${checked}`);
});

test("mix: luMissionsCombatMenuSize sets the menu (3: every entry offered, site variety first; 39 = the whole bucket of 39)", () => {
  const nowMs = 2000 * DAY_MS + 5000;
  const byID = new Map(catalog.missions.map((row) => [row.contentID, row]));
  const small = generator({ menuSize: 3 }).combat;
  const picks = [];
  for (let n = 0; n < 9; n += 1) picks.push(small.offer(agentRecord(104), 9000110, nowMs).missionID);
  assert.equal(new Set(picks).size, 3, `${picks}`);
  // Site variety first (R14 nit, 22 Nov): with two sites on a menu of 3 the lone site comes every other offer, so a
  // mission can return after one other; the same site never comes twice running while the menu has another.
  const bases = picks.map((id) => byID.get(id).base);
  if (new Set(bases).size > 1) {
    for (let i = 1; i < bases.length; i += 1) assert.notEqual(bases[i], bases[i - 1], `${picks}`);
  } else {
    // One site only: no mission comes back within 3 offers.
    for (let i = 0; i + 3 <= picks.length; i += 1) assert.equal(new Set(picks.slice(i, i + 3)).size, 3, `${picks}`);
  }
  const big = generator({ menuSize: 39 }).combat;
  const all = new Set();
  for (let n = 0; n < 60; n += 1) all.add(big.offer(agentRecord(104), 9000111, nowMs).missionID);
  assert.ok(all.size > 8 && all.size <= 39, `bucket cap ${all.size}`);
  // Default 16 pinned (code and schema, owner request 5 Dec 2026); a value outside 3-39 or not a whole number falls back to it.
  assert.equal(DEFAULT_MENU_SIZE, 16);
  const schema = require("../src/config/schema").find((entry) => entry.key === "luMissionsCombatMenuSize");
  assert.deepEqual([schema.defaultValue, schema.minValue, schema.maxValue, schema.integer], [16, 3, 39, true]);
  for (const bad of [undefined, null, "x", 2, 40, 100, -1, 8.5, NaN]) assert.equal(menuSizeOf(bad), 16, `bad ${bad}`);
  assert.equal(menuSizeOf(3), 3);
  assert.equal(menuSizeOf(39), 39);
  const fallback = generator({ menuSize: 1000 }).combat;
  const seenFallback = new Set();
  for (let n = 0; n < 24; n += 1) seenFallback.add(fallback.offer(agentRecord(104), 9000113, nowMs).missionID);
  assert.ok(seenFallback.size >= 12 && seenFallback.size <= 16, `bad setting -> menu of 16 (${seenFallback.size})`);
});

test("mix: a share-roll miss (stock offer) is not remembered as an LU offer", () => {
  const { combat, settings } = generator({ sharePercent: 0 });
  assert.equal(combat.offer(agentRecord(104), 9000112, 0), null);
  assert.deepEqual(combat._testing.recentOf(9000112, 104), []);
  settings.sharePercent = 100;
  const offer = combat.offer(agentRecord(104), 9000112, 0);
  assert.deepEqual(combat._testing.recentOf(9000112, 104), [offer.missionID]);
});

test("share 0 % leaves the agent to stock; the offer is a fresh clone of the shell", () => {
  const stock = generator({ sharePercent: 0 }).combat;
  assert.equal(stock.offer(agentRecord(101), 9000003, Date.now()), null);
  assert.equal(stock.stats().shareStock, 1);
  const lu = generator().combat;
  const offer = lu.offer(agentRecord(101), 9000003, 0);
  offer.localizedName.text = "changed";
  offer.missionRewards.reward.rewardQuantity = 1;
  const again = generator().combat.offer(agentRecord(101), 9000003, 0);
  assert.match(again.localizedName.text, /^LU - /);
  assert.ok(again.missionRewards.reward.rewardQuantity > 1);
});

test("T13 b31 pay table (owner order 54): L1 = stock median, L2-L5 = the approved table, ISK/bonus/LP x2.5+ a level", () => {
  const approved = {
    1: { isk: 46000, bonusISK: 43750, baseLP: 71.187259, bonusMinutes: 128 },
    2: { isk: 130000, bonusISK: 120000, baseLP: 200, bonusMinutes: 120 },
    3: { isk: 380000, bonusISK: 350000, baseLP: 550, bonusMinutes: 360 },
    4: { isk: 1000000, bonusISK: 900000, baseLP: 1500, bonusMinutes: 360 },
    5: { isk: 2600000, bonusISK: 2400000, baseLP: 4000, bonusMinutes: 360 },
  };
  for (const level of [1, 2, 3, 4, 5]) {
    const { isk, bonusISK, baseLP, bonusMinutes } = catalog.pay[level];
    assert.deepEqual({ isk, bonusISK, baseLP, bonusMinutes }, approved[level], `L${level} pay`);
  }
  for (const level of [1, 2, 3, 4, 5]) {
    assert.ok(catalog.pay[level].stock && catalog.pay[level].stock.isk > 0, `L${level} keeps the stock median as reference`);
  }
  assert.deepEqual(catalog.pay[1].stock, approved[1], "L1 is the stock median, unchanged");
  for (const level of [2, 3, 4, 5]) {
    for (const field of ["isk", "bonusISK", "baseLP"]) {
      assert.ok(catalog.pay[level][field] >= 2.5 * catalog.pay[level - 1][field], `L${level} ${field} >= 2.5 x L${level - 1}`);
    }
  }
});

test("pay = the level table (L1 the stock median): ISK, bonus (>= 1 ISK), bonus window, LP x the stock security factor", () => {
  assert.equal(lpSecurityFactor(0.9), 1.6288 - 0.9);
  assert.equal(lpSecurityFactor(0.34), 1.6288 - 0.3);
  assert.equal(lpSecurityFactor(-0.04), 1.6288);
  assert.equal(lpSecurityFactor(2), 0.1);
  const pay = catalog.pay;
  const { combat } = generator();
  const high = combat.offer(agentRecord(101), 9000004, 0);
  assert.deepEqual(high.missionRewards, {
    reward: { rewardTypeID: 29, rewardQuantity: Math.round(pay[1].isk) },
    bonusReward: { rewardTypeID: 29, rewardQuantity: Math.round(pay[1].bonusISK) },
    bonusTimeInterval: pay[1].bonusMinutes,
  });
  assert.equal(high.fixedLpRewardAlpha, Math.round(pay[1].baseLP * (1.6288 - 0.9)));
  assert.equal(high.fixedLpRewardOmega, high.fixedLpRewardAlpha);
  const low = combat.offer(agentRecord(205), 9000004, 0);
  assert.equal(low.missionRewards.reward.rewardQuantity, Math.round(pay[5].isk));
  assert.equal(low.fixedLpRewardAlpha, Math.round(pay[5].baseLP * (1.6288 - 0.3)));
  const half = generator({ rewardPercent: 50 }).combat.offer(agentRecord(101), 9000004, 0);
  assert.equal(half.missionRewards.reward.rewardQuantity, Math.round(pay[1].isk * 0.5));
  assert.equal(half.fixedLpRewardAlpha, Math.round(pay[1].baseLP * (1.6288 - 0.9) * 0.5));
  const { rewardsFor } = combat._testing;
  const tiny = rewardsFor(1, 1001, 0.0001);
  assert.equal(tiny.missionRewards.bonusReward.rewardQuantity, 1, "review change C: never a 0 bonus");
  assert.equal(tiny.fixedLp, 1);
});

test("a pilot with Division Connections gets the stock LP bonus on LU LP too (stock multiplies computed LP)", () => {
  const calls = [];
  const { combat } = generator({}, { connectionsOf: (characterID, missionKind) => {
    calls.push([characterID, missionKind]);
    return characterID === 9000006 ? 1.5 : 1;
  } });
  const skilled = combat.offer(agentRecord(104), 9000006, 0);
  const unskilled = combat.offer(agentRecord(104), 9000007, 0);
  const base = catalog.pay[4].baseLP * (1.6288 - 0.9);
  assert.equal(skilled.fixedLpRewardAlpha, Math.round(base * 1.5));
  assert.equal(unskilled.fixedLpRewardAlpha, Math.round(base));
  assert.deepEqual(calls[0], [9000006, "encounter"]);
  assert.equal(skilled.missionRewards.reward.rewardQuantity, unskilled.missionRewards.reward.rewardQuantity,
    "ISK is not a Connections matter (Negotiation is applied by stock to both)");
});

test("the menu day comes from the injected world clock (design 2.2 simNow), not the caller's time", () => {
  const make = (clockMs) => createCombatMissions({ catalog, agentIndex: { get: (id) => ({ agentID: id, ...AGENTS[id] }) },
    isOrdinarySecurityAgent: () => true, securityOf: () => 0.9, clock: () => clockMs,
    settings: () => ({ enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4 }) });
  const pick = (g, nowMs) => g.offer(agentRecord(104), 9000030, nowMs).missionID;
  // Same world day, wildly different caller times: same offer.
  assert.equal(pick(make(5000 * DAY_MS + 10), 0), pick(make(5000 * DAY_MS + 10), 999 * DAY_MS));
  // Different world days for the same caller time: the menus differ for at least one of several days.
  const picks = new Set();
  for (let day = 0; day < 6; day += 1) picks.add(pick(make((5000 + day) * DAY_MS), 0));
  assert.ok(picks.size > 1);
});

test("an offer costs one index read and no scan", () => {
  const { combat, indexReads } = generator();
  combat.offer(agentRecord(104), 9000005, 0);
  assert.ok(indexReads() <= 1);
});

// ---- build freshness ---------------------------------------------------------------------------------------

const DATA_DIR = path.join(__dirname, "..", "..", "_local", "gameStore", "data");
const needsData = {
  skip: fs.existsSync(path.join(DATA_DIR, "itemTypes", "data.json")) && fs.existsSync(path.join(DATA_DIR, "typeDogma", "data.json"))
    ? false
    : "itemTypes/typeDogma reference tables absent (docs/RUNNING.md)",
};

test("the committed catalog is exactly a fresh build from reference data (not stale, no build failures)", needsData, () => {
  const { buildCombat, serialise } = require("../../tools/lu-mission-builder/buildCombat");
  const { catalog: fresh, failures } = buildCombat();
  assert.deepEqual(failures, []);
  assert.equal(serialise(fresh), fs.readFileSync(CATALOG_PATH, "utf8"));
});

test("pinned IDs (review b29 #2): a reordered design, a changed target or a vanished ID is refused; new IDs are free", () => {
  const { pinnedChanges } = require("../../tools/lu-mission-builder/buildCombat");
  const committed = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  assert.deepEqual(pinnedChanges(committed, committed), []);
  // a rebuild after reordering two designs: the same IDs now carry another design/job
  const swapped = JSON.parse(JSON.stringify(committed));
  const [one, two] = swapped.missions.filter((row) => row.level === 1 && row.factionKey === committed.missions[0].factionKey);
  [one.base, two.base] = [two.base, one.base];
  [one.job, two.job] = [two.job, one.job];
  assert.equal(pinnedChanges(committed, swapped).length, 2);
  // a changed destroy target
  const retargeted = JSON.parse(JSON.stringify(committed));
  const destroy = retargeted.missions.find((row) => row.job === "destroy");
  destroy.target.typeID += 1;
  assert.match(pinnedChanges(committed, retargeted)[0], /would change/);
  // a vanished ID is refused, an added ID is free
  const shorter = JSON.parse(JSON.stringify(committed));
  const dropped = shorter.missions.pop();
  assert.match(pinnedChanges(committed, shorter)[0], new RegExp(`content ID ${dropped.contentID} disappeared`));
  assert.deepEqual(pinnedChanges(shorter, committed), []);
});

test("design order is pinned: design index 0-65 = the 22 site keys in shipped order x clear/destroy/recover (IDs players hold)", () => {
  const BASES = ["listeningPost", "supplyCacheRaid", "smugglerWaystation", "hiddenShipyard", "convoyAmbush", "commandRelay",
    "boosterLab", "gateCamp", "miningColonyRaid", "slaverCompound", "wreckYard", "fuelDepot", "asteroidHideout",
    "beaconRace", "siegeBattery", "bloodPit", "blackMarket", "droneHive", "researchLab", "ransomHulk", "stolenArmory", "cultSanctum"];
  const JOBS = ["clear", "destroy", "recover"];
  for (const row of catalog.missions) {
    assert.equal(row.base, BASES[Math.floor(row.design / 3)], `${row.contentID}`);
    assert.equal(row.job, JOBS[row.design % 3], `${row.contentID}`);
  }
  const { DESIGNS } = require("../../tools/lu-mission-builder/combatDesigns");
  assert.deepEqual(DESIGNS.map((design) => design.key), BASES);
});

// Review B2 MUST 1 (22 Nov 2026): the 70-130 % band bounds the ships, not the target; v1's targets were 1,200-3,500 hit
// points below L3 and 9,500-25,000 from L3. Same source as the engine (typeDogma shield 263 + armour 265 + hull 9).
test("destroy targets: a group 319 structure with at most 3,500 hit points below L3 and 25,000 from L3", needsData, () => {
  const types = new Map(JSON.parse(fs.readFileSync(path.join(DATA_DIR, "itemTypes", "data.json"), "utf8")).types
    .map((type) => [Number(type.typeID), type]));
  const dogma = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "typeDogma", "data.json"), "utf8")).typesByTypeID;
  const bad = new Set();
  let checked = 0;
  for (const row of catalog.missions.filter((mission) => mission.job === "destroy")) {
    const type = types.get(Number(row.target.typeID));
    const a = (dogma[String(row.target.typeID)] || {}).attributes || {};
    const hp = (Number(a[263]) || 0) + (Number(a[265]) || 0) + (Number(a[9]) || 0);
    const cap = row.level >= 3 ? 25000 : 3500;
    checked += 1;
    if (!type || Number(type.groupID) !== 319 || !(hp > 0) || hp > cap) {
      bad.add(`${row.base} ${row.level >= 3 ? "L3-5" : "L1-2"} ${row.target.label} (${row.target.typeID}, group ${type && type.groupID}, ${hp} hp)`);
    }
  }
  assert.equal(checked, 550);
  assert.deepEqual([...bad], []);
});

// Review B2 MUST 2: fallback words (Debris, Cloud, Walkway) are a second tier, not part of one prop count.
test("decor: a room's own words win; its fallback words count only when no unused room matches them", () => {
  const { pickDecorRoom } = require("../../tools/lu-mission-builder/buildCombat");
  const prop = (typeID, typeName) => ({ typeID, typeName, exact: true, positionOffset: { x: typeID * 1000, y: 0, z: 0 } });
  const habitation = { id: "t1:hab", props: [1, 2, 3].map((i) => prop(100 + i, "Habitation Module - Prison")) };
  const debris = { id: "t2:debris", props: Array.from({ length: 20 }, (_, i) => prop(200 + i, "Debris Field")) };
  const rooms = [debris, habitation];
  const used = new Set();
  const options = { fallback: ["Debris"] };
  assert.equal(pickDecorRoom(rooms, ["Habitation"], used, options).source, "t1:hab");
  let second = null;
  assert.doesNotThrow(() => { second = pickDecorRoom(rooms, ["Habitation"], used, options); });
  assert.equal(second && second.source, "t2:debris");
  assert.throws(() => pickDecorRoom(rooms, ["Habitation"], used, options), /no stock decor room/);
});

test("decor (B2 bases): scenery the faction already shows is skipped while another matching room is left", () => {
  const { pickDecorRoom } = require("../../tools/lu-mission-builder/buildCombat");
  const prop = (typeID, typeName, x) => ({ typeID, typeName, exact: true, positionOffset: { x, y: 0, z: 0 } });
  const bunkers = (id) => ({ id, props: [prop(300, "Angel Bunker", 5000), prop(300, "Angel Bunker", 9000), prop(301, "Angel Wall", 7000)] });
  const levelOne = bunkers("l1:room1");
  const levelTwo = bunkers("l2:room1"); // the same stock room under another level's template
  const other = { id: "l3:room2", props: [prop(302, "Angel Bunker", 4000)] };
  const used = new Set();
  const first = pickDecorRoom([levelOne, levelTwo, other], ["Bunker"], used, { usedScenery: new Set() });
  const usedScenery = new Set([first.scenery]);
  assert.equal(pickDecorRoom([levelOne, levelTwo, other], ["Bunker"], used, { usedScenery }).source, "l3:room2");
  assert.equal(pickDecorRoom([levelOne, levelTwo, other], ["Bunker"], used, { usedScenery }).source,
    first.source === "l1:room1" ? "l2:room1" : "l1:room1", "only the repeat is left: it is taken");
});

// ---- staff lever ---------------------------------------------------------------------------------------------

test("/lumission clear: test lever only, any accepted LU mission with a site; a combat recover item is handed over", async () => {
  const { createTestCommand } = require("../src/_secondary/luMissions/testCommand");
  const marked = [];
  const satisfiedAt = new Map();
  const granted = [];
  let record = null;
  const command = (leverOn) => createTestCommand({
    runtime: { getMissionRecord: () => record },
    agents: { getAgentByID: (agentID) => ({ agentID, stationID: 60000004 }) },
    missionAuthority: { isLuExternalMissionID: (id) => id >= 910000000 && id <= 910999999,
      getMissionByID: (id) => (id === 910200201 ? { killMission: { dungeonID: 213, objectiveTypeID: 2595, objectiveQuantity: 1 } }
        : { killMission: { dungeonID: 213, objectiveQuantity: 0 } }) },
    itemStore: { ITEM_FLAGS: { HANGAR: 4 }, grantItemsToOwnerLocation: (...args) => { granted.push(args); return { success: true }; } },
    characters: { getCharacterRecord: () => ({ balance: 0 }) },
    // like the runtime: the first call sets the time, later calls return the instance with the old time
    dungeons: { markInstanceObjectiveSatisfied: (instanceID, options) => {
      if (!satisfiedAt.has(instanceID)) { marked.push([instanceID, options.reason]); satisfiedAt.set(instanceID, options.nowMs); }
      return { instanceID, objectiveSatisfiedAtMs: satisfiedAt.get(instanceID) };
    } },
    isLeverOn: () => leverOn,
  });
  const session = { characterID: 90000010 };
  assert.match(await command(false).run(session, "clear 3001"), /test command/);
  record = { contentID: 2345, runtimeStatus: "accepted", dungeonInstanceID: 5 };
  assert.match(await command(true).run(session, "clear 3001"), /only an accepted LU mission with a site/);
  record = { contentID: 910200001, runtimeStatus: "offered", dungeonInstanceID: 5 };
  assert.match(await command(true).run(session, "clear 3001"), /only an accepted LU mission with a site/);
  record = { contentID: 910100001, runtimeStatus: "accepted", dungeonInstanceID: null };
  assert.match(await command(true).run(session, "clear 3001"), /has no site/);
  record = { contentID: 910300011, runtimeStatus: "accepted", dungeonInstanceID: 6,
    cargo: { typeID: 1230, quantity: 5000, hasCargo: true } };
  assert.match(await command(true).run(session, "clear 3001"), /site 6 cleared$/, "mining: site only, ore is deliver's job");
  record = { contentID: 910200001, runtimeStatus: "accepted", dungeonInstanceID: 7,
    cargo: { typeID: 1, quantity: 1, hasCargo: false } };
  assert.match(await command(true).run(session, "clear 3001"), /site 7 cleared$/);
  // As in a live record (Gridcheck G1 18 Nov): a kill mission's cargo is a placeholder, the item is the objective.
  record = { contentID: 910200201, runtimeStatus: "accepted", dungeonInstanceID: 8,
    cargo: { typeID: 3, quantity: 1, hasCargo: false } };
  assert.match(await command(true).run(session, "clear 3001"), /2595 placed in your hangar at 60000004/);
  // A second call on the same site neither marks again nor grants the item again.
  assert.match(await command(true).run(session, "clear 3001"), /site 8 was already cleared/);
  assert.deepEqual(marked, [[6, "lumission-clear"], [7, "lumission-clear"], [8, "lumission-clear"]]);
  assert.equal(granted.length, 1);
  assert.deepEqual(granted[0].slice(0, 3), [90000010, 60000004, 4]);
});

// ---- Monitor rows (agreed with LU Monitor Server 4bcd450a, 18 Nov) -------------------------------------------

test("Monitor: per-kind registered/offers/offerFaults/unavailable/enabled/setting and the boot counts", () => {
  const { createLuMissionFramework } = require("../src/_secondary/luMissions/framework");
  const content = require("../src/_secondary/luMissions/content");
  const registered = [];
  const missionAuthority = { registerExternalMissions: (shells) => {
    registered.push(...shells);
    return { accepted: shells.map((shell) => shell.missionID), refused: [] };
  } };
  const templateRegistry = { setSource() {}, setLog() {} };
  const result = content.registerContent({ missionAuthority, templateRegistry,
    kinds: [content.coreKinds()[0], combatCatalog.contentKind()], readCatalog: () => catalog });
  assert.equal(result.counts.combat, 1650);
  assert.deepEqual(content.bootCounts(), { combat: 1650, combatGlobal: 0, mining: 0, stationCourier: 0, retired: 0 });

  const framework = createLuMissionFramework({ missionRuntime: { setExternalMissionHooks() {} }, missionAuthority,
    registerShells: false, bootCounts: () => content.bootCounts() });
  const { combat } = generator();
  framework.addGenerator(combat);
  framework.addGenerator({ kind: "broken", claims: () => true, offer: () => { throw new Error("boom"); } });
  framework.offerProvider(agentRecord(101), 9000020);
  framework.offerProvider(agentRecord(301), 9000020); // combat does not claim null-sec -> broken generator faults
  const stats = framework.stats();
  assert.deepEqual(stats.boot, { combat: 1650, combatGlobal: 0, mining: 0, stationCourier: 0, retired: 0 });
  const row = stats.generators.combat;
  assert.equal(row.registered, 1650);
  assert.equal(row.offers, 1);
  assert.equal(row.offerFaults, 0);
  assert.equal(row.unavailable, 0);
  assert.equal(row.enabled, true);
  assert.equal(row.setting, "luMissionsCombatEnabled");
  assert.equal(stats.generators.broken.offerFaults, 1);
  assert.equal(stats.offerFaults, 1);
});

// ---- wiring (luMissions/server.js -> generatorsCombat.js) -----------------------------------------------------

test("wiring: switch off builds nothing; on builds the combat generator on the shared index; a bad catalog warns", () => {
  const { buildCombatGenerators, combatSettings } = require("../src/_secondary/luMissions/generatorsCombat");
  const sharedIndex = require("../src/_secondary/luMissions/sharedIndex");
  sharedIndex._testing.reset();
  const warnings = [];
  const log = { warn: (line) => warnings.push(line), info() {} };
  const engine = {
    agentAuthority: { listAgents: () => [] },
    securityBands: { getSecurityBand: () => "highsec" },
    pirateFactionPolicy: { resolvePirateFactionKeyForSystem: () => "guristas" },
    missionAuthority: { isOrdinarySecurityAgent: () => true },
    worldData: { getSolarSystemByID: () => ({ security: 0.9 }) },
    standingRuntime: { getCharacterDivisionConnectionsLpMultiplier: () => 1 },
    livingSimClock: { simNow: () => 0 },
  };
  assert.deepEqual(buildCombatGenerators({ engine, config: {}, log }), []);
  require("../src/_secondary/luMissions/content")._testing.resetCatalogs();
  const on = buildCombatGenerators({ engine, config: { luMissionsCombatEnabled: true }, log, readCatalog: () => catalog });
  assert.equal(on.length, 1);
  assert.equal(on[0].kind, "combat");
  assert.equal(on[0].stats().registered, 1650);
  // Nothing parsed yet in this process (the first of luMissionsContent / luMissions parses it once at boot).
  require("../src/_secondary/luMissions/content")._testing.resetCatalogs();
  const broken = buildCombatGenerators({ engine, config: { luMissionsCombatEnabled: true }, log,
    readCatalog: () => { throw new Error("bad json"); } });
  assert.deepEqual(broken, []);
  assert.match(warnings[0], /combat is on but its catalog did not load/);
  assert.deepEqual(combatSettings({}), { enabled: false, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1,
    highSecMaxLevel: 4, menuSize: 16 });
  assert.equal(combatSettings({ luMissionsCombatMenuSize: 12 }).menuSize, 12);
  sharedIndex._testing.reset();
});

test("S2: the generator reuses the catalog the content registration parsed (one parse per boot)", () => {
  const { buildCombatGenerators } = require("../src/_secondary/luMissions/generatorsCombat");
  const content = require("../src/_secondary/luMissions/content");
  const sharedIndex = require("../src/_secondary/luMissions/sharedIndex");
  sharedIndex._testing.reset();
  let reads = 0;
  content._testing.resetCatalogs();
  content.registerContent({ missionAuthority: { registerExternalMissions: (shells) => ({ accepted: shells.map((x) => x.missionID), refused: [] }) },
    templateRegistry: { setSource() {} }, kinds: [combatCatalog.contentKind()], readCatalog: () => { reads += 1; return catalog; } });
  assert.equal(reads, 1);
  const engine = { agentAuthority: { listAgents: () => [] }, securityBands: { getSecurityBand: () => null },
    pirateFactionPolicy: { resolvePirateFactionKeyForSystem: () => null }, livingSimClock: { simNow: () => 0 } };
  const built = buildCombatGenerators({ engine, config: { luMissionsCombatEnabled: true }, log: { warn() {}, info() {} },
    readCatalog: () => { reads += 1; return catalog; } });
  assert.equal(built.length, 1);
  assert.equal(reads, 1, "no second parse");
  sharedIndex._testing.reset();
});

test("S4: a faulting combat catalog still registers a placeholder for every combat ID, ERROR logged", () => {
  const content = require("../src/_secondary/luMissions/content");
  assert.equal(combatCatalog.DESIGN_COUNT, Math.max(...catalog.missions.map((row) => row.design)) + 1);
  const registered = [];
  const errors = [];
  const sources = [];
  const result = content.registerContent({
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells); return { accepted: shells.map((x) => x.missionID), refused: [] }; } },
    templateRegistry: { setSource: (kind) => sources.push(kind) },
    kinds: [content.coreKinds()[0], combatCatalog.contentKind()],
    readCatalog: () => { throw new SyntaxError("Unexpected token in JSON"); },
    log: { warn() {}, info() {}, error: (line) => errors.push(line) },
  });
  assert.deepEqual(result.faults, ["combat"]);
  assert.deepEqual(result.fallback, ["combat"]);
  assert.ok(!sources.includes("combat"), "no template source (no new sites)");
  const ids = new Set(registered.map((shell) => shell.missionID));
  for (const row of catalog.missions) assert.ok(ids.has(row.contentID), `placeholder for ${row.contentID}`);
  const placeholders = registered.filter((shell) => shell.missionID >= 910200000 && shell.missionID < 910300000);
  assert.equal(placeholders.length, 1650);
  assert.ok(placeholders.every((shell) => /^LU - /.test(shell.localizedName.text) && shell.killMission.dungeonID > 0));
  assert.match(errors[0], /content combat not registered: Unexpected token.*1650 placeholder missions keep its accepted missions/);
});

test("S4: a missing combat catalog (broken install) also registers the placeholders", () => {
  const content = require("../src/_secondary/luMissions/content");
  const registered = [];
  const errors = [];
  const result = content.registerContent({
    missionAuthority: { registerExternalMissions: (shells) => { registered.push(...shells); return { accepted: shells.map((x) => x.missionID), refused: [] }; } },
    templateRegistry: { setSource() {} },
    kinds: [combatCatalog.contentKind()],
    readCatalog: () => { const error = new Error("ENOENT: no such file"); error.code = "ENOENT"; throw error; },
    log: { warn() {}, info() {}, error: (line) => errors.push(line) },
  });
  assert.deepEqual(result.missing, ["combat"]);
  assert.deepEqual(result.fallback, ["combat"]);
  assert.equal(registered.length, 1650);
  assert.match(errors[0], /catalog combat.json missing; 1650 placeholder missions/);
});

// C3 b31 (R17): size pin. combat.json after C4 = 5.38 MB (JSON.parse ~10.4 ms, heap +7.8 MB, measured 23 Nov); a
// growth past 6 MB (e.g. drones, layouts) must be a conscious change of this row.
test("C3 size pin: combat.json <= 9 MB, 1650 sites (one per job), 1650 texts (one per level)", () => {
  // 6 MB with 1170 missions; 8.5 MB with the 480 variety missions (12 Dec 2026), a conscious change of this row.
  assert.ok(fs.statSync(CATALOG_PATH).size <= 9 * 1024 * 1024, `combat.json ${fs.statSync(CATALOG_PATH).size} bytes`);
  assert.equal(Object.keys(catalog.sites).length, 1650);
  assert.equal(Object.keys(catalog.text).length, 1650);
});

// b31 step 5 (drones) text dedupe: constant lines live once in catalog.textCommon, the briefing is derived from the offer line,
// and every old mission still shows byte-identical text (hash of title + all lines of the 975 pre-drone missions, taken 23 Nov
// on 982405e8a before the dedupe).
test("text dedupe: no repeated constant lines, briefing derived, shell text identical to before", () => {
  const common = catalog.textCommon;
  assert.ok(common && common["messages.mission.accepted.agentsays"] && common["messages.mission.declined.agentsays"], "textCommon holds the constant lines");
  for (const [key, words] of Object.entries(catalog.text)) {
    assert.ok(!("messages.mission.briefing" in words.lines), `${key}: briefing is derived, not stored`);
    for (const name of Object.keys(common)) assert.ok(!(name in words.lines), `${key}: ${name} stored once in textCommon`);
  }
  assert.ok(JSON.stringify(catalog.text).length <= 1700000, // 1.1 MB before the 480 variety missions (12 Dec 2026)
     `text ${JSON.stringify(catalog.text).length} bytes`);
  const hash = require("crypto").createHash("sha256");
  let count = 0;
  for (const row of catalog.missions) {
    if (row.factionKey === "rogue_drones" || row.design >= ORIGINAL_DESIGNS) continue;
    const shell = combatCatalog.buildShell(catalog, row);
    const lines = Object.entries(shell.localizedMessages).sort().map(([k, v]) => `${k}=${v.text}`).join("|");
    hash.update(`${row.contentID}|${shell.localizedName.text}|${lines}\n`);
    count += 1;
  }
  assert.equal(count, 975);
  // Re-pinned 12 Dec 2026: every offer, briefing and in-progress line now opens with its objective (objectiveLine).
  assert.equal(hash.digest("hex"), "df7e0c889bc9b6ea92825351ba1a2933ab49682cf59c96993bb69279ac4bd252");
});

test("MW5 the reward percent setting says that the global missions are not scaled by it", () => {
  const setting = require("../src/config/schema/xeve").find((entry) => entry.key === "luMissionsCombatRewardPercent");
  assert.match(setting.description.join(" "), /global missions .*not scaled by it: they keep their own pay/);
});

test("MW11 a quit or completion of a mission accepted before a restart is counted by all four generators", () => {
  const { buildCombatGenerators } = require("../src/_secondary/luMissions/generatorsCombat");
  const { buildGeneratorsB } = require("../src/_secondary/luMissions/generatorsB");
  const sharedIndex = require("../src/_secondary/luMissions/sharedIndex");
  sharedIndex._testing.reset();
  const history = {}; // what the pilot's saved mission history holds after the restart
  const engine = {
    agentAuthority: { listAgents: () => [] },
    securityBands: { getSecurityBand: () => "highsec" },
    pirateFactionPolicy: { resolvePirateFactionKeyForSystem: () => "guristas" },
    missionAuthority: { isOrdinarySecurityAgent: () => true },
    livingSimClock: { simNow: () => 0 },
    agentMissionRuntime: { getMissionRecord: () => null },
    missionRuntimeState: { getCharacterStateSnapshot: (characterID) => ({ history: history[characterID] || [] }) },
  };
  const log = { warn() {}, info() {} };
  const config = { luMissionsCombatEnabled: true, luMissionsCombatGlobalEnabled: true, luMissionsMiningEnabled: true,
    luMissionsStationCourierEnabled: true };
  const generators = [...buildCombatGenerators({ engine, config, log }), ...buildGeneratorsB({ engine, config, log })];
  assert.equal(generators.length, 4);
  for (const generator of generators) {
    const mine = generator.shells[0].missionID;
    history[7] = [{ agentID: 3001, contentID: mine, runtimeStatus: "quit" }];
    generator.onEvent({ characterID: 7, agentID: 3001, event: "quit" });
    history[7] = [{ agentID: 3001, contentID: mine, runtimeStatus: "completed" }];
    generator.onEvent({ characterID: 7, agentID: 3001, event: "completed" });
    history[7] = [{ agentID: 3001, contentID: 12345, runtimeStatus: "quit" }];
    generator.onEvent({ characterID: 7, agentID: 3001, event: "quit" });
    // The newest row ended as something else than the event: that mission is not the one just closed.
    history[7] = [{ agentID: 3001, contentID: mine, runtimeStatus: "expired" }];
    generator.onEvent({ characterID: 7, agentID: 3001, event: "quit" });
    const stats = generator.stats();
    assert.deepEqual([stats.quits, stats.completed], [1, 1], generator.kind);
  }
  sharedIndex._testing.reset();
});
