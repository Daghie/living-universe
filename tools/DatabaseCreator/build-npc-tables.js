"use strict";

const assert = require("node:assert/strict");
const { buildNpcDogmaBehavior, getNpcThinkIntervalMs } = require("./npc-dogma-behavior");

function dogmaAttributes(authority, typeID) {
  const row = authority.dogmaByTypeID.get(String(typeID));
  return Object.fromEntries((row?.dogmaAttributes || []).map(({ attributeID, value }) => [
    authority.dogmaAttributes[attributeID].name, value,
  ]));
}

function projectRow(kind, authority, defaults, entry) {
  const { sourceTypeID, omittedFields = [], ...settings } = entry;
  let corporation;
  if (kind === "profiles" && settings.corporationID) {
    corporation = authority.corporationsByID.get(settings.corporationID);
    assert.ok(corporation, `Missing NPC corporation ${settings.corporationID}`);
    assert.ok(!Object.hasOwn(settings, "factionID"), `NPC profile ${settings.profileID} has a copied factionID; affiliation comes from the matching SDE corporation`);
  }
  const affiliation = corporation ? { factionID: corporation.factionID || 0 } : {};
  if (!sourceTypeID) return { ...settings, ...affiliation };
  const type = authority.typeByID.get(sourceTypeID);
  assert.ok(type, `Missing NPC source type ${sourceTypeID}`);
  const attributes = dogmaAttributes(authority, sourceTypeID);
  const behavior = buildNpcDogmaBehavior(attributes);
  const derived = kind === "profiles" ? {
    name: type.name,
    description: `SDE-derived ${type.groupName} profile backed by retail NPC entity type ${sourceTypeID}.`,
    shipTypeID: sourceTypeID,
    presentationTypeID: sourceTypeID,
    shipNameTemplate: type.name,
    bounty: Math.round(attributes.entityKillBounty || 0),
    spawnDistanceMeters: Math.max(5000, behavior.orbitDistanceMeters),
    ...affiliation,
  } : {
    name: "Retail " + settings.behaviorProfileID.replace(/^retail_/, "").split("_")
      .filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(" "),
    description: `SDE-derived ${type.groupName} behavior using type ${sourceTypeID} entity range attributes.`,
    thinkIntervalMs: getNpcThinkIntervalMs(type.groupName),
    ...behavior,
  };
  const result = { ...defaults, ...derived, ...settings };
  for (const field of omittedFields) delete result[field];
  return result;
}

function buildNpcTables(authority,
  profileSeed = require("./setupInputs/seeds/npcProfiles.json"),
  behaviorSeed = require("./setupInputs/seeds/npcBehaviorProfiles.json")) {
  const tables = {};
  for (const [tableName, kind, idField, seed] of [
    ["npcProfiles", "profiles", "profileID", profileSeed],
    ["npcBehaviorProfiles", "behaviorProfiles", "behaviorProfileID", behaviorSeed],
  ]) {
    const rows = seed.rows.map(row => projectRow(kind, authority, seed.defaults, row));
    const ids = rows.map(row => row[idField]);
    assert.equal(new Set(ids).size, rows.length, `Repeated ${tableName} identifiers`);
    assert.ok(rows.length > 0, `Empty generated ${tableName}`);
    tables[tableName] = {
      _meta: { build: authority.sdeMeta.buildNumber,
        sourceFiles: ["types.jsonl", "groups.jsonl", "typeDogma.jsonl", "dogmaAttributes.jsonl",
          ...(kind === "profiles" ? ["npcCorporations.jsonl"] : [])],
        retainedSettings: `tools/DatabaseCreator/setupInputs/seeds/${tableName}.json` },
      [kind]: rows,
    };
  }
  return tables;
}

module.exports = { buildNpcTables };
