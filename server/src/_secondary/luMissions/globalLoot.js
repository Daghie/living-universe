"use strict";

// +510 global combat missions (owner 2 Dec 2026): every rat destroyed in these missions drops loot.
//
// generated/combat-global-loot.json (tools/lu-mission-builder/buildCombatGlobalLoot.js) carries:
//   - one guaranteed loot table per (group, hull size) used, the belt selectors of that size with
//     emptyChance 0 and at least one entry (the stock belt tables are 0.22/0.18/0.08 empty);
//   - one mission-only NPC profile per (group, stock profile) the sites use: the stock row with only the
//     ID (lu_global_<group>_<stock>) and the loot table replaced, so a belt rat's own loot never changes;
//   - the mission-safe behaviour copies those profiles name when the stock behaviour reaches outside a
//     mission room (P4: aggression > 60 km or leash > 90 km, e.g. the Clone Soldier belt behaviour).
//
// This module is pure: the rows reach npcData through a runtime NPC row source ("luGlobalMissionLoot",
// registered at boot by _secondary/luMissionsGlobalLoot and, idempotently, by ensureRowSource in tests).
// One Map lookup per spawn and per wreck, nothing per tick, no state.

const fs = require("node:fs");
const path = require("node:path");

const FILE = path.join(__dirname, "generated", "combat-global-loot.json");
const ROW_SOURCE_KEY = "luGlobalMissionLoot";
const TABLE_PREFIX = "lu_global_";
const PROFILE_PREFIX = "lu_global_";
const NO_ROWS = Object.freeze([]);

let loaded = false;
let data = null;
let rowSourceRegistered = false;

function load() {
  if (!loaded) {
    loaded = true;
    try {
      data = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch (_error) {
      data = null;
    }
  }
  return data;
}

function tables() {
  const file = load();
  return file && Array.isArray(file.tables) ? file.tables : NO_ROWS;
}

function profiles() {
  const file = load();
  return file && file.profiles && typeof file.profiles === "object" ? Object.values(file.profiles) : NO_ROWS;
}

function behaviorProfiles() {
  const file = load();
  return file && Array.isArray(file.behaviorProfiles) ? file.behaviorProfiles : NO_ROWS;
}

function lootProfileOf(profileID) {
  const file = load();
  return (file && file.profiles && file.profiles[String(profileID)]) || null;
}

function isGlobalMissionProfileID(profileID) {
  return String(profileID || "").startsWith(PROFILE_PREFIX);
}

function getGlobalLootRows(tableName) {
  if (tableName === "npcProfiles") return profiles();
  if (tableName === "npcLootTables") return tables();
  if (tableName === "npcBehaviorProfiles") return behaviorProfiles();
  return NO_ROWS;
}

// Registers the rows with the NPC catalog registry once. Safe to call any number of times; a missing
// generated file is reported by the caller (no rows, the sites cannot spawn their rats).
function ensureRowSource() {
  if (rowSourceRegistered) return true;
  if (!load()) return false;
  const registry = require("../../modApi").npcCatalogRegistry;
  const result = registry.registerRuntimeNpcRowSource({ key: ROW_SOURCE_KEY, getRows: getGlobalLootRows });
  rowSourceRegistered = Boolean(result && result.success) ||
    Boolean(result && result.errorMsg === "NPC_ROW_SOURCE_KEY_TAKEN");
  return rowSourceRegistered;
}

module.exports = {
  FILE,
  ROW_SOURCE_KEY,
  TABLE_PREFIX,
  PROFILE_PREFIX,
  load,
  tables,
  profiles,
  behaviorProfiles,
  lootProfileOf,
  isGlobalMissionProfileID,
  getGlobalLootRows,
  ensureRowSource,
  _testing: { reset() { loaded = false; data = null; rowSourceRegistered = false; } },
};
