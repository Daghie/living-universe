"use strict";

// LU special mission loot (b29): the loot tables and profile map for the 110 "Mission Special
// Entity Hostiles" profiles that stock leaves on an empty placeholder table.
//
// Data is generated.json (tools/lu-mission-loot/build.js from tools/lu-mission-loot/rules.js).
// This module is pure: one Map lookup per kill, nothing per tick, no state. The tables reach
// the loot roller as a runtime NPC row source ("missionLoot", registered by server.js at boot and,
// idempotently, by missionLootFallback the first time a mapped profile is rolled), so
// npcData.getNpcLootTable resolves them like any stock table. No stock file is edited.

const generated = require("./generated.json");

const SOURCE_TABLE_ID = generated.sourceTableID;
const TABLES = Object.freeze(generated.tables.map((table) => Object.freeze(table)));
const TABLE_IDS = new Set(TABLES.map((table) => table.lootTableID));
const PROFILE_TABLE_BY_ID = new Map(Object.entries(generated.profiles));

// The profile's LU table ID, or null when the profile is not one of the 110 or is ruled empty.
function specialMissionLootTableID(profile) {
  if (!profile || String(profile.lootTableID || "") !== SOURCE_TABLE_ID) {
    return null;
  }
  return PROFILE_TABLE_BY_ID.get(String(profile.profileID || "")) || null;
}

// Rows for the NPC row source: loot tables only.
function getMissionLootRows(tableName) {
  return tableName === "npcLootTables" ? TABLES : [];
}

const ROW_SOURCE_KEY = "missionLoot";
let rowSourceRegistered = false;

// Registers the tables with the NPC catalog registry once. Safe to call any number of times.
function ensureRowSource() {
  if (rowSourceRegistered) {
    return true;
  }
  const registry = require("../../modApi").npcCatalogRegistry;
  const result = registry.registerRuntimeNpcRowSource({ key: ROW_SOURCE_KEY, getRows: getMissionLootRows });
  rowSourceRegistered = Boolean(result && result.success) ||
    Boolean(result && result.errorMsg === "NPC_ROW_SOURCE_KEY_TAKEN");
  return rowSourceRegistered;
}

module.exports = {
  SOURCE_TABLE_ID,
  TABLES,
  TABLE_IDS,
  PROFILE_TABLE_BY_ID,
  specialMissionLootTableID,
  getMissionLootRows,
  ensureRowSource,
  getPaperPrices: () => generated.paperPrices,
};
