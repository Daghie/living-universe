"use strict";

// Mission builder v1 (#565) build tools: the reference data the generated catalogs are built and checked
// against. Read-only, loaded once per run. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md
// sections 2.5 and 12.
//
//   - the stock security mission packs (content-packs/, committed): what stock missions of each level spawn;
//   - npcProfiles (_local/gameStore/data, built from tools/DatabaseCreator/setupInputs/seeds since stock 261126.2): the exact NPC profiles a site may name;
//   - itemTypes and typeDogma (_local/gameStore/data, generated reference data): ship group (hull class),
//     hit points and damage, so a ship is never classed by its name (some "destroyer" names are battleships).
// No world or market database is read.

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const SECURITY_PACKS = Object.freeze({
  1: "evejs-security-missions-level-1-1.2.1.json",
  2: "evejs-security-missions-level-2-1.2.1.json",
  3: "evejs-security-missions-level-3-1.2.1.json",
  4: "evejs-security-missions-level-4-1.2.2.json",
  5: "evejs-security-missions-level-5-1.2.2.json",
});
const MIN_LAUNCH_DURATION_MS = 500;
const HULL_CLASSES = Object.freeze(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"]);

// Stock 261126.2 slimmed its pack templates: the layout, rooms, objectives and mission fields are rebuilt at load time
// from the built tables (_local/gameStore/data). Offline tools read the same resolved view the server reads
// (contentPacks/generatedResourceBinding.readPackTemplates) instead of the bare pack JSON. The 480 MB core payload
// is read once per process and shared by every pack.
let sharedBasePayload = null;
function readResolvedPack(file, repoRoot = REPO_ROOT) {
  const { readPackTemplates } = require(path.join(repoRoot, "server", "src", "contentPacks", "generatedResourceBinding.js"));
  const raw = fs.readFileSync(file, "utf8");
  const pack = JSON.parse(raw);
  if (!sharedBasePayload) {
    sharedBasePayload = require(path.join(repoRoot, "server", "src", "services", "dungeon", "dungeonAuthorityPayload.js"))
      .readCoreDungeonAuthorityPayload({ dataDir: path.join(repoRoot, "_local", "gameStore", "data") }); // the real tables, also when a test runs on a scratch store
  }
  return { pack, raw, templates: readPackTemplates(pack, { basePayload: sharedBasePayload, dataDir: path.join(repoRoot, "_local", "gameStore", "data") }) };
}

function readJson(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`lu-mission-builder: reference file missing: ${file} (generate reference data first, docs/RUNNING.md)`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Hull class from the ship's group name ("Deadspace Guristas Frigate", "Asteroid Angel Cartel BattleCruiser").
function hullClassOfGroupName(groupName) {
  const name = String(groupName || "").toLowerCase();
  if (/battle ?cruiser/.test(name)) return "battlecruiser";
  if (/battleship/.test(name)) return "battleship";
  if (/destroyer/.test(name)) return "destroyer";
  if (/cruiser/.test(name)) return "cruiser";
  if (/frigate/.test(name)) return "frigate";
  return null;
}

function createReferences({ repoRoot = REPO_ROOT, dataDir = path.join(repoRoot, "_local", "gameStore", "data") } = {}) {
  const cache = {};
  const once = (key, load) => (cache[key] === undefined ? (cache[key] = load()) : cache[key]);

  // PIN L5 (coord 28 Nov, owner rule: LU missions stay as they are): stock 261126.2 replaced the placeholder rosters of
  // 13 level-5 single-faction templates (old: 8-56 "faction battleship" entries) by real Burner missions (1-5 ships).
  // LU's level-5 sizing, rosters and pinned dungeons come from the old spawn lists, kept in legacyL5Encounters.json
  // (the pack 1.1.9 encounters of those templates, unchanged). Everything else of the template is stock's.
  const applyLegacyEncounters = (level, templates) => {
    if (level !== 5) return templates;
    const legacy = readJson(path.join(__dirname, "legacyL5Encounters.json"));
    for (const [templateID, encounters] of Object.entries(legacy)) {
      if (!templates[templateID]) throw new Error(`legacyL5Encounters.json names ${templateID}, which the stock pack no longer has`);
      templates[templateID].populationHints.encounters = JSON.parse(JSON.stringify(encounters));
    }
    return templates;
  };
  const securityPack = (level) => once(`pack${level}`, () => applyLegacyEncounters(level,
    readResolvedPack(path.join(repoRoot, "content-packs", SECURITY_PACKS[level]), repoRoot).templates));

  const profiles = () => once("profiles", () => {
    const map = new Map();
    for (const row of readJson(path.join(dataDir, "npcProfiles", "data.json")).profiles) {
      map.set(row.profileID, row);
    }
    return map;
  });

  const itemTypes = () => once("itemTypes", () => {
    const map = new Map();
    for (const row of readJson(path.join(dataDir, "itemTypes", "data.json")).types) map.set(Number(row.typeID), row);
    return map;
  });

  const dogma = () => once("dogma", () => readJson(path.join(dataDir, "typeDogma", "data.json")).typesByTypeID);

  // The stock loot tables, by ID: the mission loot builders copy their selectors (belt-tier loot) rather
  // than authoring item names of their own.
  const lootTable = (lootTableID) => once(`loot:${lootTableID}`, () => {
    const file = readJson(path.join(dataDir, "npcLootTables", "data.json"));
    const rows = file.lootTables || Object.values(file)[0] || [];
    return rows.find((row) => row.lootTableID === lootTableID) || null;
  });

  function typeOf(typeID) {
    return itemTypes().get(Number(typeID)) || null;
  }

  function hullClassOfType(typeID) {
    const type = typeOf(typeID);
    return type ? hullClassOfGroupName(type.groupName) : null;
  }

  // Effective hit points (shield + armor + hull, each over its average resonance) and damage per second
  // (turrets: damage x multiplier / rate of fire; missiles: the missile's damage x the NPC's missile
  // multiplier / launch duration). A "dogma-lite" estimate for comparing sites, not combat truth.
  function statsOfType(typeID) {
    const row = dogma()[String(Number(typeID))];
    if (!row) return null;
    const a = row.attributes || {};
    const n = (id, fallback = 0) => (Number.isFinite(Number(a[id])) ? Number(a[id]) : fallback);
    const avg = (...ids) => ids.reduce((sum, id) => sum + n(id, 1), 0) / ids.length;
    const layer = (hp, resonance) => (hp > 0 ? hp / Math.max(0.05, resonance) : 0);
    const ehp = layer(n(263), avg(271, 272, 273, 274)) + layer(n(265), avg(267, 268, 269, 270)) +
      layer(n(9), avg(974, 975, 976, 977));
    let dps = 0;
    const turretDamage = n(114) + n(116) + n(117) + n(118);
    if (turretDamage > 0 && n(51) > 0) dps += turretDamage * n(64, 1) / (n(51) / 1000);
    const missileTypeID = n(507);
    // Many NPC types carry a placeholder launch duration of 1 ms with a missile type: no real launcher.
    if (missileTypeID > 0 && n(506) >= MIN_LAUNCH_DURATION_MS) {
      const missile = dogma()[String(missileTypeID)];
      const m = (missile && missile.attributes) || {};
      const missileDamage = ["114", "116", "117", "118"].reduce((sum, id) => sum + (Number(m[id]) || 0), 0);
      dps += missileDamage * n(645, 1) / (n(506) / 1000);
    }
    return { ehp: Math.round(ehp), dps: Math.round(dps * 10) / 10 };
  }

  // Raw hit points (shield + armour + hull), what a pilot has to shoot through on a structure.
  function hitPointsOfType(typeID) {
    const a = (dogma()[String(Number(typeID))] || {}).attributes || {};
    return (Number(a[263]) || 0) + (Number(a[265]) || 0) + (Number(a[9]) || 0);
  }

  // The SDE dogma attribute map of a hull (what the runtime NPC EWAR model reads: npcEntityEwarCatalog).
  function attributeMapOfType(typeID) {
    const row = dogma()[String(Number(typeID))];
    return (row && row.attributes) || {};
  }

  // The retail behaviour profile an NPC profile points at (P4: the mission loot builder caps its
  // aggression/leash for mission rooms, e.g. the Clone Soldier belt behaviour aggros at 200 km).
  const behaviorProfiles = () => once("behaviorProfiles", () => {
    const map = new Map();
    for (const row of readJson(path.join(dataDir, "npcBehaviorProfiles", "data.json")).behaviorProfiles) {
      map.set(row.behaviorProfileID, row);
    }
    return map;
  });

  function behaviorProfile(behaviorProfileID) {
    return behaviorProfiles().get(behaviorProfileID) || null;
  }

  return { securityPack, profiles, itemTypes, lootTable, typeOf, hullClassOfType, statsOfType, hitPointsOfType,
    attributeMapOfType, behaviorProfile };
}

module.exports = { readResolvedPack, REPO_ROOT, SECURITY_PACKS, HULL_CLASSES, hullClassOfGroupName, createReferences };
