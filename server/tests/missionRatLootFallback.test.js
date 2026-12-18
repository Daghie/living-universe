"use strict";

// b23 M-2: mission rats drop normal loot. Mission and storyline mission NPC profiles point at
// empty placeholder loot tables; their wrecks now roll the belt table for their hull size
// (Market ruling, 9 Nov: belt tables by hull size, no deadspace tables).
// Spec: internal-docs/reviewers/missions/SPEC-b23-missions-M1-M3-DRAFT-20261109.md section B2.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const { missionLootFallbackTableID, MISSION_LOOT_FALLBACK_RULES } = require("../src/space/npc/missionLootFallback");

const profile = (profileID, lootTableID) => ({ profileID, lootTableID });

test("B2-1: pure rule: mission rats with a placeholder table map to the belt table by hull group", () => {
  const generic = profile("parity_mission_generic_16583_aiko_temura", "parity_mission_generic_pending_loot");
  assert.equal(missionLootFallbackTableID(generic, "Mission Generic Frigates"), "loot_belt_normal_small");
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_caldari_state_45462_caldari_ca_destroyer", "parity_mission_caldari_state_pending_loot"),
    "Mission Caldari State Destroyer"), "loot_belt_normal_small");
  assert.equal(missionLootFallbackTableID(generic, "Mission Generic Cruisers"), "loot_belt_normal_medium");
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_amarr_empire_24957_imperial_avenger", "parity_mission_amarr_empire_pending_loot"),
    "Mission Amarr Empire Battlecruiser"), "loot_belt_normal_medium");
  assert.equal(missionLootFallbackTableID(generic, "Mission Generic Battleships"), "loot_belt_normal_large");
  // Coordinator call Q1: storyline mission rats get the same rule.
  assert.equal(missionLootFallbackTableID(
    profile("parity_storyline_mission_22236_angel_drug_addict", "parity_storyline_mission_pending_loot"),
    "Storyline Mission Frigate"), "loot_belt_normal_small");
  assert.equal(missionLootFallbackTableID(
    profile("parity_storyline_mission_x", "parity_storyline_mission_pending_loot"),
    "Storyline Battleship"), "loot_belt_normal_large");
});

test("B2-1b: no hull size, no fallback: haulers, drones and capsules keep their table", () => {
  const generic = profile("parity_mission_generic_x", "parity_mission_generic_pending_loot");
  for (const groupName of ["Mission Faction Haulers", "Mission Drone", "Mission Generic Capsules", "", null]) {
    assert.equal(missionLootFallbackTableID(generic, groupName), null, String(groupName));
  }
});

test("B2-3/B2-4: controls: belt, homefront, special-entity and real-table profiles are unchanged", () => {
  assert.equal(missionLootFallbackTableID(profile("generic_hostile", "loot_belt_normal_small"),
    "Asteroid Guristas Frigate"), null, "belt rat");
  assert.equal(missionLootFallbackTableID(
    profile("parity_homefront_operations_77552_dominant_drekavac", "parity_homefront_operations_pending_loot"),
    "Homefront Operations Enemy Battlecruiser"), null, "homefront rat");
  assert.equal(missionLootFallbackTableID(profile("parity_guristas_missile_frigate", "loot_belt_normal_small"),
    "Asteroid Guristas Frigate"), null, "profile with a real table");
  // Special entities have their own second rule (b29, missionSpecialLoot.test.js); a profile that is
  // not in its map, or is ruled empty (CONCORD, empire navy hulls, capsule), keeps the empty table.
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_special_entities_29228_concord_battleship", "parity_mission_special_entities_pending_loot"),
    "Mission CONCORD Battleship"), null, "ruled-empty special entity keeps its table");
  assert.equal(missionLootFallbackTableID(
    profile("parity_mission_special_entities_0_not_in_the_map", "parity_mission_special_entities_pending_loot"),
    "Mission Faction Cruiser"), null, "special entity outside the 110");
  // A mission profile that already has a real table keeps it.
  assert.equal(missionLootFallbackTableID(profile("parity_mission_generic_x", "loot_belt_normal_small"),
    "Mission Generic Frigates"), null);
  assert.equal(missionLootFallbackTableID(null, "Mission Generic Frigates"), null);
});

test("B2-1c: the rule's tables are real belt tables and cover the in-scope reference profiles", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  for (const rule of MISSION_LOOT_FALLBACK_RULES.hullTables) {
    const table = npcData.getNpcLootTable(rule.lootTableID);
    assert.ok(table && /^loot_belt_normal_/.test(table.lootTableID), rule.lootTableID);
  }
  const inScope = npcData.listNpcProfiles().filter((row) =>
    MISSION_LOOT_FALLBACK_RULES.placeholderTableIDs.includes(row.lootTableID));
  const counts = { small: 0, medium: 0, large: 0, none: 0 };
  for (const row of inScope) {
    const type = registry.resolveItemByTypeID(row.shipTypeID);
    const tableID = missionLootFallbackTableID(row, type && type.groupName);
    counts[tableID ? tableID.replace("loot_belt_normal_", "") : "none"] += 1;
  }
  console.log("M2_SCOPE " + JSON.stringify({ profiles: inScope.length, ...counts }));
  assert.ok(inScope.length >= 1000, "about 988 mission + 269 storyline profiles");
  assert.ok(counts.small > 0 && counts.medium > 0 && counts.large > 0);
  assert.ok(counts.none <= inScope.length * 0.05, "nearly every in-scope profile has a hull size");
});

test("B2-2: a killed mission rat's loot roll uses the fallback table (seeded)", needsReference, () => {
  const npcData = require("../src/space/npc/npcData");
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  const placeholder = npcData.getNpcLootTable("parity_mission_generic_pending_loot");
  assert.ok(placeholder, "placeholder table present");
  const roll = (source, seed) => rollNpcLootEntries(placeholder, { source: { ...source, seed } });
  const missionFrigate = { profileID: "parity_mission_generic_16583_aiko_temura",
    lootTableID: "parity_mission_generic_pending_loot", npcTypeID: 16583 };
  let dropped = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
    if (roll(missionFrigate, seed).length > 0) dropped += 1;
  }
  console.log("M2_FRIGATE_WRECKS_WITH_LOOT " + dropped + "/40");
  assert.ok(dropped >= 20, "small belt loot: most wrecks drop something (22% empty by design)");
  // Control: the same placeholder for a homefront rat stays empty.
  const homefront = { profileID: "parity_homefront_operations_77552_dominant_drekavac",
    lootTableID: "parity_mission_generic_pending_loot", npcTypeID: 77552 };
  for (let seed = 1; seed <= 10; seed += 1) {
    assert.deepEqual(roll(homefront, seed), [], "non-mission profile unchanged");
  }
});
