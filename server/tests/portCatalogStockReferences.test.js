"use strict";

// Port 261126.2 (R23 condition 2a): the committed LU mission catalogs are self-contained copies, but every
// STOCK thing they point at must still exist in the stock data of this build. The offline builders
// (tools/lu-mission-*) are tracked separately; this row guards what the running server actually uses.
// Checked: item typeIDs (ships, ore, objects), NPC profile IDs, security/mining dungeon (client-dungeon) IDs.
// The bite is in the file: every category is mutated to a missing ID and must be reported.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const repoRoot = path.join(__dirname, "..", "..");
const secondary = path.join(repoRoot, "server", "src", "_secondary");
const dataDir = path.join(repoRoot, "_local", "gameStore", "data");
const skip = reference.available ? false : reference.reason;

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const TYPE_KEYS = new Set(["typeID", "objectiveTypeID", "itemTypeID", "shipTypeID", "chargeTypeID", "yieldTypeID", "entryTypeID"]);
const TYPE_ARRAY_KEY = /TypeIDs$/; // oreTypeIDs, iceTypeIDs, gasTypeIDs: arrays of item typeIDs
const PROFILE_KEYS = new Set(["profileID"]);

function loadCatalogs() {
  return {
    combat: readJson(path.join(secondary, "luMissions", "generated", "combat.json")),
    mining: readJson(path.join(secondary, "luMissions", "generated", "mining.json")),
    miningSites: readJson(path.join(secondary, "luMissions", "generated", "mining-sites.json")),
    loot: readJson(path.join(secondary, "missionLoot", "generated.json")),
    sample: readJson(path.join(secondary, "luMissionSample", "data.json")),
  };
}

function loadStock() {
  const itemTypes = new Set(readJson(path.join(dataDir, "itemTypes", "data.json")).types.map((row) => Number(row.typeID)));
  const profiles = new Set(readJson(path.join(dataDir, "npcProfiles", "data.json")).profiles.map((row) => row.profileID));
  const dungeons = new Set();
  const packs = fs.readdirSync(path.join(repoRoot, "content-packs"))
    .filter((name) => /^evejs-(security-missions-level-[1-5]|mining-missions)-/.test(name));
  assert.ok(packs.length >= 6, "the six stock mission packs are present");
  for (const name of packs) {
    const templates = readJson(path.join(repoRoot, "content-packs", name)).payload.dungeon.templatesByID;
    for (const [key, template] of Object.entries(templates)) {
      const match = /^client-dungeon:(\d+)$/.exec(key);
      if (match) dungeons.add(Number(match[1]));
      if (Number.isInteger(template.sourceDungeonID)) dungeons.add(template.sourceDungeonID); // security-mission:<id> templates
    }
  }
  return { itemTypes, profiles, dungeons };
}

function walkTypeIDs(node, out, where) {
  if (Array.isArray(node)) node.forEach((value) => walkTypeIDs(value, out, where));
  else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (TYPE_KEYS.has(key) && Number.isInteger(value) && value > 0) out.push([where, key, value]);
      else if (TYPE_ARRAY_KEY.test(key) && Array.isArray(value) && value.every((v) => Number.isInteger(v))) {
        for (const id of value) if (id > 0) out.push([where, key, id]);
      } else {
        if (PROFILE_KEYS.has(key) && typeof value === "string") out.profileRefs.push([where, key, value]);
        walkTypeIDs(value, out, where);
      }
    }
  }
}

// Returns a list of "<where>: <what> <id>" problems; empty means every stock reference resolves.
function checkCatalogs(catalogs, stock) {
  const problems = [];
  const typeRefs = [];
  typeRefs.profileRefs = [];
  for (const [name, catalog] of Object.entries(catalogs)) walkTypeIDs(catalog, typeRefs, name);
  for (const [where, key, id] of typeRefs.profileRefs) {
    if (!stock.profiles.has(id)) problems.push(`${where}: ${key} ${id} is not an npc profile`);
  }
  for (const [where, key, id] of typeRefs) {
    if (!stock.itemTypes.has(id)) problems.push(`${where}: ${key} ${id} is not an item type`);
  }
  for (const [siteKey, site] of Object.entries(catalogs.combat.sites)) {
    for (const wave of site.waves || []) {
      for (const [profileID, typeID] of wave.ships || []) {
        if (!stock.profiles.has(profileID)) problems.push(`combat ${siteKey}: npc profile ${profileID}`);
        if (!stock.itemTypes.has(Number(typeID))) problems.push(`combat ${siteKey}: ship type ${typeID}`);
      }
    }
  }
  for (const [key, dungeonID] of Object.entries(catalogs.combat.dungeons)) {
    if (!stock.dungeons.has(Number(dungeonID))) problems.push(`combat dungeons ${key}: dungeon ${dungeonID}`);
  }
  for (const row of catalogs.mining.rows) {
    if (!stock.dungeons.has(Number(row.dungeonID))) problems.push(`mining row ${row.templateID}: dungeon ${row.dungeonID}`);
  }
  for (const dungeonID of Object.keys(catalogs.miningSites.templates)) {
    if (!stock.dungeons.has(Number(dungeonID))) problems.push(`mining-sites: dungeon ${dungeonID}`);
  }
  for (const profileID of Object.keys(catalogs.loot.profiles)) {
    if (!stock.profiles.has(profileID)) problems.push(`mission loot: npc profile ${profileID}`);
  }
  return problems;
}

test("every stock typeID, NPC profile and dungeon the committed LU mission catalogs name exists in the stock data", { skip }, () => {
  const catalogs = loadCatalogs();
  const stock = loadStock();
  assert.ok(stock.itemTypes.size > 40000 && stock.profiles.size > 5000 && stock.dungeons.size > 100, "stock sets are loaded");
  assert.deepEqual(checkCatalogs(catalogs, stock).slice(0, 20), []);
});

test("the reference check reports a missing item type, NPC profile or dungeon in each catalog (bite)", { skip }, () => {
  const stock = loadStock();
  const fresh = () => loadCatalogs();
  let catalogs = fresh();
  const firstShip = Object.values(catalogs.combat.sites)[0].waves[0].ships[0];
  firstShip[1] = 999999999;
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /ship type 999999999/.test(line)), "ship typeID");
  catalogs = fresh();
  Object.values(catalogs.combat.sites)[0].waves[0].ships[0][0] = "no_such_profile";
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /npc profile no_such_profile/.test(line)), "combat profile");
  catalogs = fresh();
  catalogs.combat.dungeons[Object.keys(catalogs.combat.dungeons)[0]] = 999999999;
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /dungeon 999999999/.test(line)), "combat dungeon");
  catalogs = fresh();
  catalogs.mining.rows[0].objectiveTypeID = 999999999;
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /objectiveTypeID 999999999/.test(line)), "mining objective type");
  catalogs = fresh();
  catalogs.mining.rows[0].dungeonID = 999999999;
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /dungeon 999999999/.test(line)), "mining dungeon");
  catalogs = fresh();
  catalogs.loot.profiles.no_such_profile = "x";
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /mission loot: npc profile no_such_profile/.test(line)), "loot profile");
  catalogs = fresh();
  catalogs.sample.templates[Object.keys(catalogs.sample.templates)[0]].typeID = 999999999;
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /sample: typeID 999999999/.test(line)), "sample typeID");
  catalogs = fresh();
  const siteWithOre = Object.values(catalogs.miningSites.templates).find((template) => JSON.stringify(template).includes("oreTypeIDs"));
  (function mutate(node) {
    if (Array.isArray(node)) node.forEach(mutate);
    else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "oreTypeIDs" && Array.isArray(value) && value.length) { value[0] = 999999999; return; }
        mutate(value);
      }
    }
  })(siteWithOre);
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /oreTypeIDs 999999999/.test(line)), "oreTypeIDs element");
  catalogs = fresh();
  (function mutate(node) {
    if (Array.isArray(node)) node.forEach(mutate);
    else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "entryTypeID" && Number.isInteger(value)) { node[key] = 999999999; return; }
        mutate(value);
      }
    }
  })(catalogs.miningSites);
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /entryTypeID 999999999/.test(line)), "entryTypeID");
  catalogs = fresh();
  (function mutate(node) {
    if (Array.isArray(node)) node.forEach(mutate);
    else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "profileID" && typeof value === "string") { node[key] = "no_such_profile"; return; }
        mutate(value);
      }
    }
  })(catalogs.sample);
  assert.ok(checkCatalogs(catalogs, stock).some((line) => /sample: profileID no_such_profile is not an npc profile/.test(line)), "sample profileID");
});
