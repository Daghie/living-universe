"use strict";

// +510 global combat missions, P4 group data (plan 11 section 5 P4), plus the review-34 display-name nit.
// P1/P2/P3 copied the host pirate faction's ships into every global site (a Mordu site spawned Guristas
// hulls); P4 gives each of the thirteen groups its OWN reference ships (globalRosters.js), so:
//   - every group the 810 sites use resolves to a non-empty roster of real hull types (the plan's
//     mandatory per-group hull-class table covers the SDE groups whose names carry no class: Sleeper,
//     Abyssal/Drifter, Triglavian Entities) and every site ship is one of its group's roster ships;
//   - every site ship has a real display name (review 34: 934 inserted twin ships had a null label;
//     difficultyCaps.shipFacts now returns the label putTwins writes back);
//   - every rat keeps the group's guaranteed-loot profile and table (owner 2 Dec 2026);
//   - every profile's behaviour is capped to the mission-room norm (the Clone Soldier belt behaviour
//     aggros at 200 km; P0 measured the 60 km mission norm);
//   - block 1 (1,170 old missions) is byte-identical.
//
// RED proof on the P3 head eb407dd90: globalRosters.js does not exist, so the roster/hull-class rows throw
// (MODULE_NOT_FOUND); the display-name row fails on the committed P3 catalog's 934 null labels; the
// old-sites row passes (control).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const CATALOG_PATH = path.join(GENERATED, "combat-global.json");
const COMBAT_PATH = path.join(GENERATED, "combat.json");
const LOOT_PATH = path.join(GENERATED, "combat-global-loot.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const combatCatalogData = JSON.parse(fs.readFileSync(COMBAT_PATH, "utf8"));
const lootData = JSON.parse(fs.readFileSync(LOOT_PATH, "utf8"));

const contentIds = require("../src/_secondary/luMissions/contentIds");
const GROUP_KEYS = contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS;
const PROFILE_PREFIX = "lu_global_";
// PORTIN: the port tree ships the 48M1 known-reds catalog (same 1,170 missions/dungeons/envelope/text/band,
// pay identical; decor scenery + 13 serpentis L5 'SafeGuard'->'Safeguard' labels + pay.4 sample count 180->193),
// frozen here so any P3/P4 build that moves a block-1 byte turns the old-sites row red.
// The block-1 ORIGINAL missions (the 13 original bases, 1,170 missions) are frozen: a digest over their rows, sites, decor, text and the
// shared tables. The 12 Dec 2026 variety batch appended nine more bases to combat.json, so the whole-file hash no longer applies; this
// digest was taken from the committed file BEFORE the batch and equals the one of the batch's file, i.e. nothing original moved.
const ORIGINAL_BASES = ["listeningPost", "supplyCacheRaid", "smugglerWaystation", "hiddenShipyard", "convoyAmbush", "commandRelay",
  "boosterLab", "gateCamp", "miningColonyRaid", "slaverCompound", "wreckYard", "fuelDepot", "asteroidHideout"];
// 16 Dec 2026 (pull request 772 rebuild): the 197 original sites that the rebuilt builder changes (listed in helpers/pr772RebuiltSites.js,
// owner: "(b) rebuild the combat mission data with the builder (one source of truth)") are excluded here and pinned in luMissionsCombatRebuiltSites.test.js.
const REBUILT_SITES = new Set(require("./helpers/pr772RebuiltSites").REBUILT_COMBAT_SITES);
function frozenBlock1Digest(data) {
  const isOriginal = (key) => ORIGINAL_BASES.includes(String(key).split(":")[0]);
  const hash = crypto.createHash("sha256");
  const rows = data.missions.filter((row) => ORIGINAL_BASES.includes(row.base) && !REBUILT_SITES.has(row.site));
  for (const row of rows) hash.update(JSON.stringify(row) + "\n");
  for (const key of Object.keys(data.sites).filter((key) => isOriginal(key) && !REBUILT_SITES.has(key)).sort()) hash.update(key + JSON.stringify(data.sites[key]) + "\n");
  for (const key of Object.keys(data.decor).filter(isOriginal).sort()) hash.update(key + JSON.stringify(data.decor[key]) + "\n");
  for (const row of rows) hash.update(row.textKey + JSON.stringify(data.text[row.textKey]) + "\n");
  hash.update(JSON.stringify([data.band, data.pay, data.envelope, data.dungeons, data.textCommon]));
  return hash.digest("hex");
}
const FROZEN_BLOCK1_DIGEST = "da7c17792a89ea496728a561d858d42c550f78ad45ae2127d088b538475639b8";
const SHIP_COUNT = 25810; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 25770 // // 25801 before the 16 Dec 2026 pull request 772 rebuild of combat.json with the builder (owner: "(b) rebuild the combat mission data with the builder (one source of truth)", helpers/pr772RebuiltSites.js); 27831 before the 12 Dec 2026 frigate cap (waveLimits.js); 16312 before the 12 Dec 2026 variety bases; 15827 after the L1-L2 behaviour-EWAR cap fix (Holy Binder webs swapped out, 12 Dec 2026); 15826 before the 12 Dec 2026 clone roster fix (Serpentis escorts replace DED/navy Soldiers)
const PROFILE_COUNT = 151; // 156 before the 12 Dec 2026 frigate cap (waveLimits.js); 155 after the 12 Dec 2026 variety bases (one more mission-only hull); 151 before the 12 Dec 2026 clone roster fix (Serpentis escorts replace DED/navy Soldiers)
const BEHAVIOR_COUNT = 32;
const MISSION_AGGRESSION_METERS = 60000;
const MISSION_LEASH_METERS = 90000;

const rosters = () => require("../../tools/lu-mission-builder/globalRosters");
const refs = () => require("../../tools/lu-mission-builder/references").createReferences();
const caps = () => require("../../tools/lu-mission-builder/difficultyCaps");

// Group keys may contain underscores (caldari_deserters), so the key is matched by its full prefix, not
// by splitting the profile ID on "_". With a groupKey given, only that key's prefix is tried.
function groupAndStock(profileID, groupKey = null) {
  const id = String(profileID || "");
  for (const key of (groupKey ? [groupKey] : GROUP_KEYS)) {
    const prefix = `lu_global_${key}_`;
    if (id.startsWith(prefix)) return { groupKey: key, stock: id.slice(prefix.length) };
  }
  return null;
}

// Every site ship must be one of its group's roster hulls, the same hull type, with its own display name.
function rosterViolations(data, rosterData, references) {
  const problems = [];
  for (const [siteKey, site] of Object.entries(data.sites || {})) {
    const groupKey = String(siteKey).split(":")[1];
    const roster = rosterData.rosters[groupKey];
    if (!roster) { problems.push(`${siteKey}: no roster for ${groupKey}`); continue; }
    const byID = new Map(Object.values(roster).flat().map((ship) => [ship.profileID, ship]));
    for (const wave of site.waves || []) {
      for (const [profileID, typeID, label] of wave.ships || []) {
        const parsed = groupAndStock(profileID, groupKey);
        if (!parsed) { problems.push(`${siteKey}: ${profileID} is not a ${groupKey} profile`); continue; }
        const ship = byID.get(parsed.stock);
        if (!ship) { problems.push(`${siteKey}: ${parsed.stock} is not in the ${groupKey} roster`); continue; }
        if (Number(ship.typeID) !== Number(typeID)) problems.push(`${siteKey}: ${parsed.stock} type ${typeID} is not the roster type ${ship.typeID}`);
        if (!label || label !== ship.name) problems.push(`${siteKey}: ${parsed.stock} label ${JSON.stringify(label)} is not its name ${JSON.stringify(ship.name)}`);
        const type = references.typeOf(typeID);
        if (!type || !(ship.ehp > 0) || !(ship.dps >= 0)) problems.push(`${siteKey}: ${parsed.stock} has no real hull type/stats`);
      }
    }
  }
  return problems;
}

// Groups whose roster has no ship at all (the row that must stay empty for every used group).
function rosterGapGroups(rosterData) {
  return GROUP_KEYS.filter((groupKey) => !Object.values((rosterData.rosters || {})[groupKey] || {}).flat().length);
}

function labelViolations(data) {
  const problems = [];
  for (const [siteKey, site] of Object.entries(data.sites || {})) {
    for (const wave of site.waves || []) {
      for (const ship of wave.ships || []) {
        if (typeof ship[2] !== "string" || !ship[2].trim()) problems.push(`${siteKey}: ${ship[0]} has a null display name`);
      }
    }
  }
  return problems;
}

function lootViolations(data, loot) {
  const problems = [];
  const tables = new Map((loot.tables || []).map((table) => [table.lootTableID, table]));
  for (const [siteKey, site] of Object.entries(data.sites || {})) {
    for (const wave of site.waves || []) {
      for (const [profileID, typeID] of wave.ships || []) {
        const profile = (loot.profiles || {})[profileID];
        if (!profile) { problems.push(`${siteKey}: ${profileID} has no mission-only loot profile`); continue; }
        if (Number(profile.shipTypeID) !== Number(typeID)) problems.push(`${siteKey}: ${profileID} loot profile hull ${profile.shipTypeID} != ${typeID}`);
        const table = tables.get(profile.lootTableID);
        if (!table) { problems.push(`${siteKey}: ${profileID} -> missing table ${profile.lootTableID}`); continue; }
        if (Number(table.emptyChance) !== 0) problems.push(`${profile.lootTableID}: emptyChance ${table.emptyChance}`);
        if (!(Number(table.minEntries) >= 1)) problems.push(`${profile.lootTableID}: minEntries ${table.minEntries}`);
        if (!Array.isArray(table.selectors) || table.selectors.length === 0) problems.push(`${profile.lootTableID}: no selectors`);
      }
    }
  }
  return problems;
}

test("P4 rosters: every group the 810 sites use has a non-empty roster of real hulls with a loot size", needsReference, () => {
  const references = refs();
  const { rosters: built } = rosters().buildGlobalRosters(references);
  const usedGroups = new Set(Object.keys(catalog.sites).map((siteKey) => siteKey.split(":")[1]));
  assert.deepEqual([...usedGroups].sort(), [...GROUP_KEYS].sort(), "all thirteen groups are used");
  for (const groupKey of GROUP_KEYS) {
    const byClass = built[groupKey];
    assert.ok(byClass, `${groupKey}: a roster object`);
    const ships = Object.values(byClass).flat();
    assert.ok(ships.length > 0, `${groupKey}: the roster is not empty`);
    for (const ship of ships) {
      assert.ok(references.typeOf(ship.typeID), `${groupKey}: ${ship.profileID} type ${ship.typeID} resolves`);
      assert.ok(ship.ehp > 0, `${groupKey}: ${ship.profileID} has real hull stats`);
      assert.ok(rosters().lootSizeOf(ship.hullClass), `${groupKey}: ${ship.profileID} hull ${ship.hullClass} has a loot size`);
      assert.ok(rosters().hullClassOf(references, ship.typeID) === ship.hullClass, `${groupKey}: ${ship.profileID} keeps its class`);
    }
  }
  // The roster coverage check bites: emptying one group's roster is caught.
  assert.deepEqual(rosterGapGroups({ rosters: built }), [], "no used group has an empty roster");
  const mutated = { ...built, sleepers: Object.fromEntries(Object.keys(built.sleepers).map((key) => [key, []])) };
  assert.deepEqual(rosterGapGroups({ rosters: mutated }), ["sleepers"], "an emptied group roster is caught");
});

test("P4 display names: no site ship has a null display name (review 34: 934 twins had one)", () => {
  assert.deepEqual(labelViolations(catalog), [], "every site ship carries a display name");
  const mutant = JSON.parse(JSON.stringify(catalog));
  const firstSiteKey = Object.keys(mutant.sites)[0];
  mutant.sites[firstSiteKey].waves[0].ships[0][2] = null;
  assert.ok(labelViolations(mutant).length > 0, "a null display name is caught");
});

test("P4 ships: every site ship is its group's own roster hull and keeps the guaranteed loot", needsReference, () => {
  const references = refs();
  const { rosters: built } = rosters().buildGlobalRosters(references);
  assert.deepEqual(rosterViolations(catalog, { rosters: built }, references), [], "every site ship is a group roster ship");

  let ships = 0;
  const profiles = new Set();
  for (const site of Object.values(catalog.sites)) {
    for (const wave of site.waves) {
      for (const [profileID] of wave.ships) { ships += 1; profiles.add(profileID); }
    }
  }
  assert.equal(ships, SHIP_COUNT, "the P4 catalog's ship count");
  assert.equal(profiles.size, PROFILE_COUNT, "distinct group hulls used");
  assert.deepEqual(lootViolations(catalog, lootData), [], "every rat keeps a never-empty loot table");

  // The rows bite: a host ship in a group site and an empty-capable loot table are each caught.
  const hostMutant = JSON.parse(JSON.stringify(catalog));
  const firstSiteKey = Object.keys(hostMutant.sites)[0];
  const groupKey = firstSiteKey.split(":")[1];
  const hostShip = ["lu_global_" + groupKey + "_parity_pithi_arrogator", 16981, "Pithi Arrogator"];
  hostMutant.sites[firstSiteKey].waves[0].ships[0] = hostShip;
  assert.ok(rosterViolations(hostMutant, { rosters: built }, references).length > 0, "a non-roster hull is caught");
  const lootMutant = JSON.parse(JSON.stringify(lootData));
  lootMutant.tables[0].emptyChance = 0.5;
  assert.ok(lootViolations(catalog, lootMutant).length > 0, "an empty-capable table is caught");
});

test("P4 hull classes: the explicit table covers the SDE groups whose names carry no class", needsReference, () => {
  const references = refs();
  const table = rosters();
  // The reference's own mapper returns null for these (the plan's section 2 note).
  for (const typeID of [30211, 30202, 30196, 47957, 48252]) {
    assert.equal(references.hullClassOfType(typeID), null, `${typeID}: no class from the SDE group name`);
  }
  assert.equal(table.hullClassOf(references, 30211), "frigate", "Emergent Escort");
  assert.equal(table.hullClassOf(references, 30202), "cruiser", "Awakened Escort");
  assert.equal(table.hullClassOf(references, 30196), "battleship", "Sleepless Sentinel");
  assert.equal(table.hullClassOf(references, 30188), "battleship", "Sleepless Patroller");
  assert.equal(table.hullClassOf(references, 48241), "frigate", "Lucid Escort");
  assert.equal(table.hullClassOf(references, 48252), "battleship", "Lucid Deepwatcher");
  assert.equal(table.hullClassOf(references, 47957), "battleship", "Drifter Assault Battleship");
  assert.equal(table.hullClassOf(references, 56326), "frigate", "Aroused Hypnosian Agonizer");
  assert.equal(table.hullClassOf(references, 56320), "battleship", "Aroused Hypnosian Eristikon");
  // The 2,560 dps reference Drifter battleship is over the group ceiling and never fielded.
  const { rosters: built } = table.buildGlobalRosters(references);
  assert.ok(!Object.values(built.drifters).flat().some((ship) => ship.typeID === 34561),
    "the 2,560 dps Drifter battleship (type 34561) is not in the Drifter roster");
});

test("P4 mission-safe behaviour: every copied profile's behaviour is capped to the mission room", needsReference, () => {
  const references = refs();
  const behaviorRows = new Map((lootData.behaviorProfiles || [])
    .map((row) => [row.behaviorProfileID, row]));
  assert.equal(behaviorRows.size, BEHAVIOR_COUNT, "the mission-safe behaviour rows are committed");
  const overNorm = [];
  for (const [profileID, profile] of Object.entries(lootData.profiles)) {
    const parsed = groupAndStock(profileID);
    const stock = references.profiles().get(parsed.stock);
    assert.ok(stock, `${profileID}: stock profile exists`);
    const stockBehavior = references.behaviorProfile(stock.behaviorProfileID);
    assert.ok(stockBehavior, `${profileID}: stock behaviour exists`);
    const behavior = behaviorRows.get(profile.behaviorProfileID) || references.behaviorProfile(profile.behaviorProfileID);
    assert.ok(behavior, `${profileID}: behaviour ${profile.behaviorProfileID} resolves`);
    assert.ok(Number(behavior.aggressionRangeMeters) <= MISSION_AGGRESSION_METERS,
      `${profileID}: aggression ${behavior.aggressionRangeMeters} <= ${MISSION_AGGRESSION_METERS}`);
    assert.ok(Number(behavior.leashRangeMeters) <= MISSION_LEASH_METERS,
      `${profileID}: leash ${behavior.leashRangeMeters} <= ${MISSION_LEASH_METERS}`);
    if (Number(stockBehavior.aggressionRangeMeters) > MISSION_AGGRESSION_METERS ||
        Number(stockBehavior.leashRangeMeters) > MISSION_LEASH_METERS) {
      overNorm.push({ profileID, stockBehavior, behavior });
      assert.match(profile.behaviorProfileID, /^lu_global_mission_/, `${profileID}: names the capped copy`);
    }
  }
  assert.ok(overNorm.length > 0, "the stock set really has over-norm behaviours (the cap bites)");
  assert.ok(overNorm.some(({ stockBehavior }) => /clone_soldier/i.test(stockBehavior.behaviorProfileID)),
    "the Clone Soldier belt behaviour (200 km) is among the capped ones");
  // The rows are addressable at runtime through the global loot row source.
  const npcData = require("../src/space/npc/npcData");
  require("../src/_secondary/luMissions/globalLoot").ensureRowSource();
  const sample = (lootData.behaviorProfiles || [])[0];
  assert.ok(sample, "a sample mission-safe behaviour row");
  const resolved = npcData.getNpcBehaviorProfile(sample.behaviorProfileID);
  assert.ok(resolved, `${sample.behaviorProfileID} resolves through npcData`);
  assert.ok(Number(resolved.aggressionRangeMeters) <= MISSION_AGGRESSION_METERS,
    "the runtime row is the capped copy");
});

test("old sites pass unchanged: the original 1,170 block-1 missions are frozen (digest), block 1 now holds 1,650", () => {
  assert.equal(frozenBlock1Digest(combatCatalogData), FROZEN_BLOCK1_DIGEST, "the original block-1 missions are frozen");
  assert.equal(combatCatalogData.missions.filter((row) => row.design < 39).length, 1170, "block 1 keeps its 1,170 original missions");
  assert.equal(combatCatalogData.missions.length, 1650, "plus 480 variety missions");
  for (const row of combatCatalogData.missions) {
    assert.equal(contentIds.parseContentID(row.contentID).kind, "combat", `old ID ${row.contentID} keeps its kind`);
    assert.ok(row.contentID < contentIds.COMBAT_GLOBAL_BASE, `old ID ${row.contentID} stays out of block 2`);
  }
  assert.equal(catalog.missions.length, 1392, "the new catalog is the 1392 block-2+3 missions");
  for (const row of catalog.missions) assert.equal(contentIds.parseContentID(row.contentID).kind, "combatGlobal");
});
