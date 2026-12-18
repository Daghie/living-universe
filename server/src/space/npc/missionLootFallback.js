"use strict";

// LU b23 M-2: mission rats drop normal loot.
//
// Stock NPC data points every mission and storyline mission rat profile at an explicitly empty
// placeholder loot table ("*_pending_loot"), so their wrecks were always empty. Until mission loot
// parity is modelled, those rats roll the ordinary belt table for their hull size: low-tier T1/meta
// loot, with faction, deadspace and officer items excluded by the belt tables' own selectors.
// Market ruling (9 Nov 2026): belt tables by hull size only, never the pirate deadspace tables.
// npcLoot.rollNpcLootEntries asks this module once per roll; it is a pure lookup.
//
// Spec: internal-docs/reviewers/missions/SPEC-b23-missions-M1-M3-DRAFT-20261109.md section B2.

const missionSpecialLoot = require("../../_secondary/missionLoot");

const MISSION_LOOT_FALLBACK_RULES = Object.freeze({
  profilePrefixes: Object.freeze(["parity_mission_", "parity_storyline_mission_"]),
  // The spec's placeholder tables. parity_mission_special_entities_pending_loot (CONCORD, faction,
  // Khanid/Mordu/Thukker hulls, haulers, drones) is deliberately not listed here: it has its own
  // second rule (LU b29, _secondary/missionLoot) that maps each of its 110 profiles to a table.
  placeholderTableIDs: Object.freeze([
    "parity_mission_generic_pending_loot",
    "parity_mission_amarr_empire_pending_loot",
    "parity_mission_caldari_state_pending_loot",
    "parity_mission_gallente_federation_pending_loot",
    "parity_mission_minmatar_republic_pending_loot",
    "parity_storyline_mission_pending_loot",
  ]),
  // Matched in order against the hull's group name from type data (lower case). "cruiser" also
  // covers battlecruiser groups. A hull with no match (haulers, drones, capsules) keeps its table.
  hullTables: Object.freeze([
    Object.freeze({ groupNameIncludes: "battleship", lootTableID: "loot_belt_normal_large" }),
    Object.freeze({ groupNameIncludes: "cruiser", lootTableID: "loot_belt_normal_medium" }),
    Object.freeze({ groupNameIncludes: "destroyer", lootTableID: "loot_belt_normal_small" }),
    Object.freeze({ groupNameIncludes: "frigate", lootTableID: "loot_belt_normal_small" }),
  ]),
});

// profile: { profileID, lootTableID } (an NPC profile, native entity record or loot roll source).
// groupName: the hull type's group name. Returns the fallback loot table ID, or null to keep the
// profile's own table.
function missionLootFallbackTableID(profile, groupName, rules = MISSION_LOOT_FALLBACK_RULES) {
  const profileID = String(profile && profile.profileID || "");
  const lootTableID = String(profile && profile.lootTableID || "");
  // Second rule (LU b29): the 110 special mission profiles. A profile map lookup, not a hull rule;
  // profiles ruled empty (CONCORD/DED, empire navy hulls, the capsule) keep their empty table.
  if (lootTableID === missionSpecialLoot.SOURCE_TABLE_ID) {
    const tableID = profileID.startsWith("parity_mission_") ? missionSpecialLoot.specialMissionLootTableID(profile) : null;
    if (tableID) {
      missionSpecialLoot.ensureRowSource();
    }
    return tableID;
  }
  if (
    !rules.placeholderTableIDs.includes(lootTableID) ||
    !rules.profilePrefixes.some((prefix) => profileID.startsWith(prefix))
  ) {
    return null;
  }
  const group = String(groupName || "").toLowerCase();
  if (!group) {
    return null;
  }
  const rule = rules.hullTables.find((entry) => group.includes(entry.groupNameIncludes));
  return rule ? rule.lootTableID : null;
}

module.exports = {
  MISSION_LOOT_FALLBACK_RULES,
  missionLootFallbackTableID,
};
