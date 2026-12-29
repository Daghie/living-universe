"use strict";

// Which loot table the dropping NPC rolls. Most roll their own; a hauler or
// transport rolls minerals; an NPC on a table of a grade it does not drop
// (npcLootGrade.js), or on a placeholder that gives it nothing it should have,
// rolls another. An incursion's NPC always rolls its own.
//
// Defined here rather than in npcEncounters.json so it reaches installed servers
// with a code update; static tables change only on a data refresh.

const { NPC_CLASS, npcLootGradeKey } = require("./npcLootGrade");

// Normal-grade loot for any hull: no selector names a size band, so each takes
// the band of the dropping hull (npcLoot.selectorForHullSizeBand). Shaped like
// the normal belt tables, without their salvage: a wreck's loot holds none.
const NORMAL_HULL_LOOT_TABLE = Object.freeze({
  lootTableID: "npc_normal_hull_loot",
  name: "Normal Loot - Sized to the Hull",
  description: "Normal-grade modules and charges sized to the dropping NPC's hull. "
    + "Rolled by agent-mission NPCs, empire customs NPCs and NPCs whose table is of a grade they do not drop.",
  mode: "rule",
  minEntries: 1,
  maxEntries: 3,
  emptyChance: 0.18,
  allowDuplicates: false,
  selectors: Object.freeze([
    Object.freeze({ kind: "ammo", tier: "low", weight: 6, quantityMin: 25, quantityMax: 100 }),
    Object.freeze({ kind: "module", tier: "low", weight: 3 }),
    Object.freeze({ kind: "utility", tier: "low", weight: 2 }),
  ]),
});

// Hauler and transport cargo: refined minerals only, weighted toward the low
// tiers, in retail-sized stacks. Retail gives no table; the shape follows the
// player reports summarised in doc/PARITY_NPC_RAT_LOOT_TABLE_PLAN.md (Haulers and
// transports):
//   - Tritanium is the common drop; each tier up carries 70% less (Backstage Lore
//     wiki: "haulers with 3.1M Tritanium ... 70% less minerals by each step"), so
//     a tier's weight and its stack are both 0.3 times the tier below's.
//   - The Tritanium stack scales with the NPC's bounty to the power 1.5, anchored
//     at about 25M Tritanium for the 1M-bounty haulers (2008 forum thread). That
//     curve also gives the 250k "Hauler" tier 3.1M (Backstage's common drop) and
//     the 750k tier 16M (the thread's ~12.5M). Bounties above 1M size as 1M.
//   - A stack rolls between half its cap and its cap; 2 to 5 minerals per kill.
// The NPC's sizeBounty (npcDropIdentity.js) is its bounty, or its hull's size.
// The table wins over the NPC's weapons and tank (npcWeaponFit.js): its
// entries name their minerals, so no weapon, ammo, mining or tank pool is cut for
// it. A Serpentis belt hauler (a miner by its turret) or an armed transport drops
// minerals, never its weapon family.
const MINERAL_TYPE_IDS_BY_TIER = Object.freeze([
  34, // Tritanium
  35, // Pyerite
  36, // Mexallon
  37, // Isogen
  38, // Nocxium
  39, // Zydrine
  40, // Megacyte
  11399, // Morphite
]);
const MINERAL_TIER_STEP = 0.3;
const TOP_TRITANIUM_STACK = 25_000_000;
const TOP_SIZE_BOUNTY = 1_000_000;
const SIZE_BOUNTY_EXPONENT = 1.5;
const MINERAL_WEIGHT_SCALE = 10_000;

// The largest Tritanium stack an NPC of this size bounty drops.
function tritaniumStackCap(sizeBounty) {
  const size = Math.min(TOP_SIZE_BOUNTY, Math.max(0, Number(sizeBounty) || 0)) / TOP_SIZE_BOUNTY;
  return Math.round(TOP_TRITANIUM_STACK * (size ** SIZE_BOUNTY_EXPONENT));
}

// The NPC's mineral table. The authored table's required and guaranteed drops
// (a mission's objective items) stay in it.
function transportMineralLootTable(identity, authoredLootTable) {
  const tritaniumCap = tritaniumStackCap(identity.transport.sizeBounty);
  return Object.freeze({
    lootTableID: "npc_transport_minerals",
    name: "Hauler and Transport Minerals",
    description: "Refined minerals in stacks sized by the hauler's bounty or hull. "
      + "Rolled by belt pirate haulers and pirate, mission, empire and civilian transports.",
    minEntries: 2,
    maxEntries: 5,
    allowDuplicates: false,
    entries: Object.freeze(MINERAL_TYPE_IDS_BY_TIER.map((typeID, tier) => {
      const maxQuantity = Math.max(1, Math.round(tritaniumCap * (MINERAL_TIER_STEP ** tier)));
      return Object.freeze({
        typeID,
        weight: Math.max(1, Math.round(MINERAL_WEIGHT_SCALE * (MINERAL_TIER_STEP ** tier))),
        minQuantity: Math.max(1, Math.floor(maxQuantity / 2)),
        maxQuantity,
      });
    })),
    guaranteedEntries: authoredLootTable.guaranteedEntries || [],
    requiredDrops: authoredLootTable.requiredDrops || [],
  });
}

// Tables that give the NPCs on them normal loot instead: the agent-mission
// placeholders (empty, so mission NPCs dropped nothing) and the catch-all that
// rolled any published type (empire customs NPCs).
const NORMAL_LOOT_TABLE_IDS = new Set([
  "generic_random_any",
  "parity_mission_generic_pending_loot",
  "parity_mission_amarr_empire_pending_loot",
  "parity_mission_caldari_state_pending_loot",
  "parity_mission_gallente_federation_pending_loot",
  "parity_mission_minmatar_republic_pending_loot",
  "parity_storyline_mission_pending_loot",
  "parity_mission_special_entities_pending_loot",
]);

// Tables whose loot is special grade. A normal NPC on one (the commander groups
// mix faction spawns with Ace, Deuce, Psycho, ... rats) rolls normal loot.
const SPECIAL_GRADE_TABLE_ID_PATTERN =
  /^(?:loot_[a-z_]+_belt_commander|parity_[a-z_]+_(?:officer|deadspace)|parity_deadspace_overseer_pending_loot)$/;

const OFFICER_TABLE_ID_BY_PIRATE = Object.freeze({
  guristas: "parity_guristas_officer",
  angel: "parity_angel_officer",
  blood: "parity_blood_raider_officer",
  sansha: "parity_sansha_officer",
  serpentis: "parity_serpentis_officer",
});

function isEmptyRuleTable(lootTable) {
  return (
    (!Array.isArray(lootTable.selectors) || lootTable.selectors.length === 0) &&
    !["entries", "guaranteedEntries", "requiredDrops"].some((field) => (
      Array.isArray(lootTable[field]) && lootTable[field].length > 0
    )) &&
    !lootTable.baseRuleID &&
    !lootTable.baseLootTableID
  );
}

// The table the dropping NPC rolls: a hauler's or transport's mineral table;
// else its own, unless that table is of a grade the NPC does not drop or gives it
// nothing it should have. An incursion's NPC always rolls its own: the incursion
// owns its death wreck and its loot (the Distress Beacon's Civilian Orca, on the
// mission special-entities placeholder, leaves only its cargo). identity is the
// NPC's drop identity (npcDropIdentity.js); getLootTable reads a table by ID
// (npcData.getNpcLootTable).
function resolveLootTableForNpc(lootTable, identity, getLootTable) {
  if (identity && identity.incursionActor) {
    return lootTable;
  }
  if (lootTable && typeof lootTable === "object" && identity && identity.transport) {
    return transportMineralLootTable(identity, lootTable);
  }
  const npcGrade = identity && identity.grade;
  if (
    !lootTable ||
    typeof lootTable !== "object" ||
    !npcLootGradeKey(npcGrade) ||
    npcGrade.npcClass === NPC_CLASS.UNGRADED
  ) {
    return lootTable;
  }
  const lootTableID = String(lootTable.lootTableID || "").trim();
  if (NORMAL_LOOT_TABLE_IDS.has(lootTableID)) {
    return NORMAL_HULL_LOOT_TABLE;
  }
  if (npcGrade.npcClass === NPC_CLASS.NORMAL && SPECIAL_GRADE_TABLE_ID_PATTERN.test(lootTableID)) {
    return NORMAL_HULL_LOOT_TABLE;
  }
  // Six frigate and cruiser officers sit on an empty placeholder table.
  if (npcGrade.npcClass === NPC_CLASS.OFFICER && isEmptyRuleTable(lootTable)) {
    const officerTableID = OFFICER_TABLE_ID_BY_PIRATE[npcGrade.pirate];
    const officerTable = officerTableID && typeof getLootTable === "function"
      ? getLootTable(officerTableID)
      : null;
    return officerTable || lootTable;
  }
  return lootTable;
}

// Tables that exist only in code, for the loot cache warm-up.
function listCodeLootTables() {
  return [NORMAL_HULL_LOOT_TABLE];
}

module.exports = {
  listCodeLootTables,
  resolveLootTableForNpc,
};
