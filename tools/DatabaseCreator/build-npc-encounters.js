"use strict";

const assert = require("node:assert/strict");

const DEFINITIONS = [
  ["npcHostileUtilities", "templates", "templateID"],
  ["npcLoadouts", "loadouts", "loadoutID"],
  ["npcLootTables", "lootTables", "lootTableID"],
  ["npcSpawnGroups", "spawnGroups", "spawnGroupID"],
  ["npcSpawnPools", "spawnPools", "spawnPoolID"],
  ["npcStartupRules", "startupRules", "startupRuleID"],
];

function buildNpcEncounters(authority, npcTables, policy = require("./setupInputs/overrides/npcEncounters.json")) {
  const tables = {};
  const ids = {};
  for (const [name, key, id] of DEFINITIONS) {
    const rows = structuredClone(policy[name]);
    assert.ok(Array.isArray(rows), `Missing authored NPC policy ${name}`);
    ids[name] = new Set();
    for (const row of rows) {
      assert.ok(typeof row[id] === "string" && row[id].trim(), `Invalid ${id}`);
      assert.ok(!ids[name].has(row[id]), `Repeated ${id} ${row[id]}`);
      ids[name].add(row[id]);
      if (name === "npcSpawnPools") {
        const profiles = new Set();
        row.entries = row.members.map(([profileID, weight]) => {
          assert.ok(typeof profileID === "string" && profileID.trim() && !profiles.has(profileID),
            `Invalid or repeated pool member ${profileID} in ${row[id]}`);
          assert.ok(Number.isFinite(weight) && weight > 0, `Invalid spawn weight in ${row[id]}`);
          profiles.add(profileID);
          return { profileID, weight };
        });
        delete row.members;
      }
    }
    tables[name] = { _meta: { build: authority.sdeMeta.buildNumber, policyVersion: policy.version,
      authority: "EveJS authored NPC encounter policy", policy: "npcEncounters.json" }, [key]: rows };
  }
  const behaviors = new Set(npcTables.npcBehaviorProfiles.behaviorProfiles.map(row => row.behaviorProfileID));
  const factions = new Set(authority.factions.map(row => row._key));
  for (const row of [...tables.npcLoadouts.loadouts, ...tables.npcHostileUtilities.templates]) {
    for (const item of [...row.modules, ...(row.charges || [])]) {
      for (const typeID of [item.typeID, item.npcCapabilityTypeID].filter(id => id !== undefined)) {
        assert.ok(authority.typeByID.has(typeID), `NPC fitting references missing type ${typeID}`);
      }
      const quantity = item.quantity ?? item.quantityPerModule;
      assert.ok(Number.isInteger(quantity) && quantity > 0, `Invalid NPC fitting quantity for ${item.typeID}`);
    }
    for (const id of row.factionIDs || []) assert.ok(factions.has(id), `Unknown hostile utility faction ${id}`);
    for (const id of row.behaviorProfileIDs || []) assert.ok(behaviors.has(id), `Unknown hostile utility behavior ${id}`);
  }
  for (const group of tables.npcSpawnGroups.spawnGroups) {
    for (const entry of group.entries) {
      if (entry.spawnPoolID) assert.ok(ids.npcSpawnPools.has(entry.spawnPoolID), `Unknown spawn pool ${entry.spawnPoolID}`);
    }
  }
  const systems = new Set(authority.solarSystems.map(row => row.solarSystemID));
  for (const rule of tables.npcStartupRules.startupRules) {
    assert.ok(ids.npcSpawnGroups.has(rule.spawnGroupID), `Unknown startup spawn group ${rule.spawnGroupID}`);
    for (const id of rule.systemIDs) assert.ok(systems.has(id), `Unknown startup system ${id}`);
  }
  return tables;
}

module.exports = { buildNpcEncounters };
