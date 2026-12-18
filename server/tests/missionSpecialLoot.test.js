"use strict";

// b29: the 110 special mission profiles (CONCORD/DED, navy hulls, Khanid, Mordu's Legion, Thukker,
// haulers, drones, capsule) stopped dropping nothing. Each one maps to an LU rule table by hull
// group x size (tools/lu-mission-loot, generated.json); CONCORD/DED, empire navy hulls and the
// capsule stay empty until the owner decides.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const missionLoot = require("../src/_secondary/missionLoot");
const { missionLootFallbackTableID } = require("../src/space/npc/missionLootFallback");

const SOURCE = missionLoot.SOURCE_TABLE_ID;
const special = (profileID) => ({ profileID, lootTableID: SOURCE });

// group name -> [profile count, table ID or null]
const EXPECTED_GROUPS = Object.freeze({
  "Mission CONCORD Frigate": [6, null],
  "Mission CONCORD Cruiser": [5, null],
  "Mission CONCORD Battleship": [7, null],
  "Mission Faction Frigate": [5, null],
  "Mission Faction Cruiser": [8, null],
  "Mission Faction Battleship": [5, null],
  "Mission Generic Capsules": [1, null],
  "Mission Khanid Frigate": [8, "loot_lu_mission_khanid_small"],
  "Mission Khanid Cruiser": [5, "loot_lu_mission_khanid_medium"],
  "Mission Khanid Battleship": [5, "loot_lu_mission_khanid_large"],
  "Mission Mordu Frigate": [8, "loot_lu_mission_mordu_small"],
  "Mission Mordu Cruiser": [7, "loot_lu_mission_mordu_medium"],
  "Mission Mordu Battleship": [5, "loot_lu_mission_mordu_large"],
  "Mission Thukker Frigate": [4, "loot_lu_mission_thukker_small"],
  "Mission Thukker Cruiser": [2, "loot_lu_mission_thukker_medium"],
  "Mission Faction Haulers": [11, "loot_lu_mission_hauler_cargo"],
  "Mission Faction Transports": [6, "loot_lu_mission_freighter_cargo"],
  // 4 + 8 "drone" profiles; eight are overridden (HULL_OVERRIDES): two freight hulls get cargo, the
  // CONCORD surveillance drone, the four empire fighters and the Gallente Federation Civilians stay empty. 4 get salvage.
  "Mission Drone": [4, "loot_lu_mission_drone_salvage"],
  "Mission Fighter Drone": [8, "loot_lu_mission_drone_salvage"],
});
const OVERRIDES = Object.freeze({
  "Construction Freight": "loot_lu_mission_hauler_cargo",
  "Ore Supply Freight": "loot_lu_mission_hauler_cargo",
  "CONCORD Surveillance Drone": null,
  "Imperial Fighter": null,
  "State Fighter": null,
  "Federation Fighter": null,
  "Republic Fighter": null,
  "Gallente Federation Civilians": null,
});
const EMPIRE_NAVY_FIGHTERS = ["Imperial Fighter", "State Fighter", "Federation Fighter", "Republic Fighter"];

function staticSpecialProfiles() {
  const npcData = require("../src/space/npc/npcData");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  return npcData.listNpcProfiles()
    .filter((row) => row.lootTableID === SOURCE)
    .map((row) => ({ row, groupName: (registry.resolveItemByTypeID(row.shipTypeID) || {}).groupName }));
}

test("SL-1: the map covers exactly the 110 special profiles, 67 mapped and 43 ruled empty", needsReference, () => {
  const profiles = staticSpecialProfiles();
  assert.equal(profiles.length, 110);
  const mapKeys = [...missionLoot.PROFILE_TABLE_BY_ID.keys()].sort();
  assert.deepEqual(mapKeys, profiles.map((entry) => entry.row.profileID).sort());
  const mapped = [...missionLoot.PROFILE_TABLE_BY_ID.values()].filter(Boolean);
  assert.equal(mapped.length, 67);
  assert.equal(mapKeys.length - mapped.length, 43);
  for (const tableID of mapped) {
    assert.ok(missionLoot.TABLE_IDS.has(tableID), tableID);
  }
});

test("SL-2: per group counts and tables; overrides apply to the eight odd profiles", needsReference, () => {
  const seen = {};
  let overridden = 0;
  for (const { row, groupName } of staticSpecialProfiles()) {
    const tableID = missionLootFallbackTableID(row, groupName);
    assert.ok(Object.prototype.hasOwnProperty.call(EXPECTED_GROUPS, groupName), `unlisted group ${groupName}`);
    if (Object.prototype.hasOwnProperty.call(OVERRIDES, row.name)) {
      overridden += 1;
      assert.equal(tableID, OVERRIDES[row.name], `${row.profileID} override`);
      assert.ok(/drone/i.test(groupName), `${row.name} is in a drone group`);
      continue;
    }
    assert.equal(tableID, EXPECTED_GROUPS[groupName][1], `${row.profileID} (${groupName})`);
    seen[groupName] = (seen[groupName] || 0) + 1;
  }
  assert.equal(overridden, 8);
  for (const [group, [count]] of Object.entries(EXPECTED_GROUPS)) {
    const expected = group === "Mission Drone" ? count - 3 : group === "Mission Fighter Drone" ? count - 5 : count;
    assert.equal(seen[group], expected, group);
  }
  assert.equal(Object.values(EXPECTED_GROUPS).reduce((sum, [count]) => sum + count, 0), 110);
});

test("SL-2b: every CONCORD/DED and empire navy profile (empire fighters included) is empty", needsReference, () => {
  let checked = 0;
  for (const { row, groupName } of staticSpecialProfiles()) {
    const concord = /^Mission CONCORD /.test(groupName) || /concord|^DED /i.test(row.name);
    const navy = /^Mission Faction (Frigate|Cruiser|Battleship)$/.test(groupName) || EMPIRE_NAVY_FIGHTERS.includes(row.name);
    if (!concord && !navy) continue;
    checked += 1;
    assert.equal(missionLootFallbackTableID(row, groupName), null, `${row.profileID} must drop nothing`);
    assert.equal(missionLoot.PROFILE_TABLE_BY_ID.get(row.profileID), null, `${row.profileID} map entry`);
  }
  // CONCORD/DED 18 + surveillance drone, empire navy 18 + 4 fighters.
  assert.equal(checked, 18 + 1 + 18 + 4);
});

test("SL-3: controls: belt rats, storyline, generic placeholders and ruled-empty groups are unchanged", () => {
  const profile = (profileID, lootTableID) => ({ profileID, lootTableID });
  assert.equal(missionLootFallbackTableID(profile("generic_hostile", "loot_belt_normal_small"),
    "Asteroid Guristas Frigate"), null, "belt rat");
  assert.equal(missionLootFallbackTableID(
    profile("parity_storyline_mission_22236_angel_drug_addict", "parity_storyline_mission_pending_loot"),
    "Storyline Mission Frigate"), "loot_belt_normal_small", "storyline still belt");
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_generic_16583_aiko_temura", "parity_mission_generic_pending_loot"),
    "Mission Generic Frigates"), "loot_belt_normal_small", "generic placeholder still belt");
  // Ruled empty: the three groups the owner has not decided on.
  for (const id of [
    "parity_mission_special_entities_29228_concord_battleship",
    "parity_mission_special_entities_16105_ded_soldier_3rd_class",
    "parity_mission_special_entities_29236_amarr_battleship_vessel",
    "parity_mission_special_entities_27287_pirate_capsule",
    "parity_mission_special_entities_16104_concord_surveillance_drone",
    "parity_mission_special_entities_27898_imperial_fighter",
  ]) {
    assert.ok(missionLoot.PROFILE_TABLE_BY_ID.has(id), id);
    assert.equal(missionLootFallbackTableID(special(id), "Mission Faction Cruiser"), null, id);
  }
  // Not a special profile, or the special profile on another table: no change.
  assert.equal(missionLootFallbackTableID(special("parity_mission_special_entities_0_unknown"), "Mission Mordu Frigate"), null);
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_special_entities_16019_mordus_rookie", "loot_belt_normal_small"), "Mission Mordu Frigate"),
  null, "a mapped hull on a real table keeps it");
  // A mapped profile maps regardless of the group name passed in (lookup by profile).
  assert.equal(missionLootFallbackTableID(special("parity_mission_special_entities_16019_mordus_rookie"), ""),
    "loot_lu_mission_mordu_small");
});

test("SL-4: generated.json is what the build tool writes now", needsReference, () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { buildOutput, OUTPUT_PATH } = require("../../tools/lu-mission-loot/build");
  assert.equal(fs.readFileSync(OUTPUT_PATH, "utf8"), `${JSON.stringify(buildOutput(), null, 2)}\n`,
    `stale: run node tools/with-scratch-store.js --reference tools/lu-mission-loot/build.js (${path.basename(OUTPUT_PATH)})`);
});

test("SL-5: the tables reach the loot roller as stock-style rows", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  const started = require("../src/_secondary/missionLoot/server").exec();
  assert.deepEqual(started, { tables: 11, profiles: 110 });
  require("../src/_secondary/missionLoot/server").exec(); // idempotent
  for (const table of missionLoot.TABLES) {
    const row = npcData.getNpcLootTable(table.lootTableID);
    assert.ok(row, table.lootTableID);
    assert.equal(row.mode, "rule");
    assert.ok(row.selectors.length > 0);
  }
  assert.equal(missionLoot.TABLES.length, 11);
  const placeholder = npcData.getNpcLootTable(SOURCE);
  assert.deepEqual(placeholder.selectors, [], "stock table is untouched");
});

// Rule tables draw from the process-wide random source (source.seed only seeds the drop gate), so
// each roll reseeds it: the same seed then gives the same loot.
function rollFor(profileID, seed, extra = {}) {
  require("../src/common/random").setRandomSeed(`sl:${profileID}:${seed}`);
  const npcData = require("../src/space/npc/npcData");
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  const profile = npcData.getNpcProfile(profileID);
  assert.ok(profile, profileID);
  return rollNpcLootEntries(npcData.getNpcLootTable(profile.lootTableID), {
    source: { profileID, lootTableID: profile.lootTableID, npcTypeID: profile.shipTypeID, seed, ...extra },
  });
}

test("SL-6: seeded roll per group: each mapped group drops its own kind of loot", needsReference, () => {
  const samples = {
    mordu_s: "parity_mission_special_entities_16019_mordus_rookie",
    mordu_m: "parity_mission_special_entities_16027_mordus_bobcat",
    mordu_l: "parity_mission_special_entities_16034_mordus_phanti",
    khanid_s: "parity_mission_special_entities_11947_khanid_fighter",
    khanid_m: "parity_mission_special_entities_16173_khanid_hawk",
    khanid_l: "parity_mission_special_entities_16177_khanid_kazmaar",
    thukker_s: "parity_mission_special_entities_23955_thukker_mercenary_fighter",
    thukker_m: "parity_mission_special_entities_23956_thukker_mercenary_captain",
    hauler: "parity_mission_special_entities_2885_imperial_hauler",
    freighter: "parity_mission_special_entities_2879_imperial_freighter_vessel",
    drone: "parity_mission_special_entities_36846_burner_dragonfly",
  };
  const stats = {};
  for (const [key, profileID] of Object.entries(samples)) {
    let withLoot = 0;
    const groups = new Map();
    for (let seed = 1; seed <= 120; seed += 1) {
      const entries = rollFor(profileID, seed);
      if (entries.length > 0) withLoot += 1;
      for (const entry of entries) {
        groups.set(entry.itemType.groupName, (groups.get(entry.itemType.groupName) || 0) + 1);
      }
      // the same seed rolls the same loot
      if (seed <= 3) {
        assert.deepEqual(rollFor(profileID, seed).map((e) => [e.typeID, e.quantity]),
          entries.map((e) => [e.typeID, e.quantity]), `${key} seed ${seed}`);
      }
    }
    stats[key] = { withLoot, groups };
    assert.ok(withLoot >= 60, `${key}: most wrecks drop something (${withLoot}/120)`);
  }
  // drones and fighters: salvage only
  for (const group of stats.drone.groups.keys()) {
    assert.ok(/salvaged materials|commodities/i.test(group), `drone loot group ${group}`);
  }
  // cargo hulls: no weapons or modules
  for (const key of ["hauler", "freighter"]) {
    for (const group of stats[key].groups.keys()) {
      assert.ok(!/weapon|launcher|armor|shield|capacitor|propulsion/i.test(group), `${key}: ${group}`);
    }
    assert.ok(stats[key].groups.has("Mineral"), `${key} carries minerals`);
  }
  // Mordu: T1 and meta only, no faction items
  for (const key of ["mordu_s", "mordu_m", "mordu_l"]) {
    assert.ok(stats[key].groups.size > 1, key);
  }
});

test("SL-7: Khanid Navy and Thukker items are rare, never common", needsReference, () => {
  const runs = [
    ["parity_mission_special_entities_16177_khanid_kazmaar", /^Khanid Navy /],
    ["parity_mission_special_entities_16173_khanid_hawk", /^Khanid Navy /],
    ["parity_mission_special_entities_11947_khanid_fighter", /^Khanid Navy /],
    ["parity_mission_special_entities_23956_thukker_mercenary_captain", /^Thukker (Medium|Small) Shield Extender$|^Thukker Power Diagnostic System$/],
  ];
  for (const [profileID, pattern] of runs) {
    let rareWrecks = 0;
    const N = 1500;
    for (let seed = 1; seed <= N; seed += 1) {
      if (rollFor(profileID, seed).some((entry) => pattern.test(entry.name))) rareWrecks += 1;
    }
    console.log(`SL7_RARE ${profileID} ${rareWrecks}/${N}`);
    assert.ok(rareWrecks > 0, `${profileID}: rare item shows up at all`);
    assert.ok(rareWrecks <= N * 0.12, `${profileID}: ${rareWrecks}/${N} wrecks carry a rare item`);
  }
  // Mordu's Legion never drops faction-named items
  let faction = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    faction += rollFor("parity_mission_special_entities_16034_mordus_phanti", seed)
      .filter((entry) => /khanid|thukker|navy|faction|\bII\b/i.test(entry.name)).length;
  }
  assert.equal(faction, 0);
});

test("SL-8: ruled-empty groups always roll nothing", needsReference, () => {
  for (const id of [
    "parity_mission_special_entities_29228_concord_battleship",
    "parity_mission_special_entities_16110_ded_officer_3rd_class",
    "parity_mission_special_entities_29235_amarr_cruiser_vessel",
    "parity_mission_special_entities_27287_pirate_capsule",
    "parity_mission_special_entities_16104_concord_surveillance_drone",
    "parity_mission_special_entities_27901_republic_fighter",
  ]) {
    for (let seed = 1; seed <= 25; seed += 1) {
      assert.deepEqual(rollFor(id, seed), [], id);
    }
  }
});

test("SL-9: the rat loot multiplier still scales the chance to drop", needsReference, () => {
  // drone salvage drops 65% of the time at x1; x0.5 about half that; x5 is capped at 100%.
  const profileID = "parity_mission_special_entities_36846_burner_dragonfly";
  const drops = (multiplier) => {
    let n = 0;
    for (let seed = 1; seed <= 600; seed += 1) {
      if (rollFor(profileID, seed, { lootChanceMultiplier: multiplier }).length > 0) n += 1;
    }
    return n;
  };
  const half = drops(0.5);
  const one = drops(1);
  const five = drops(5);
  console.log(`SL9_DROPS x0.5=${half} x1=${one} x5=${five} of 600`);
  assert.ok(half < one && one < five, `${half} < ${one} < ${five}`);
  assert.equal(five, 600);
  // a cargo table (empty chance 10%) scales the same way
  const hauler = "parity_mission_special_entities_2885_imperial_hauler";
  let low = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    if (rollFor(hauler, seed, { lootChanceMultiplier: 0.5 }).length > 0) low += 1;
  }
  assert.ok(low < 600 * 0.7, `hauler at x0.5: ${low}/600 drop`);
});
