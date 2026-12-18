"use strict";

const path = require("node:path");

const ROOT = "tools/DatabaseCreator/setupInputs";
const TABLE_OVERRIDES = new Set(["shipSkinComponentListingAuthority", "stargateVisualOverrides"]);
const OVERRIDE_PREFIX = `${ROOT}/overrides/`;
const OVERRIDE_FILES = [...TABLE_OVERRIDES, "expertSystems", "missionPreferences", "exploration", "capitalNpcs", "npcStandings", "npcEncounters", "gasSiteEncounters", "miningMissionAuthoring", "airCapturedAuthoring", "trigDrifterSpawns", "storeDefaults", "skinrEconomy", "wormholes"].map((name) => OVERRIDE_PREFIX + name + ".json");
const PROFILE_FILE = "tools/DatabaseCreator/client-static-profile.json";
const EXTRACTION_PROFILE = "expanded";
const SETUP_SCHEMA_VERSION = 34;
const GENERATED = new Set([
  "academyShipAuthority", "agentAuthority", "asteroidTypesBySolarSystemID", "characterCreationSchools",
  "capitalNpcAuthority", "clientEntityStandings", "clientJumpBridgeComponents", "clientMicroJumpComponents", "clientPvpFilaments",
  "clientShipLinkComponents", "clientTowComponents", "dungeonAuthority", "dungeonClientContent",
  "evermarksCatalog", "expertSystems", "explorationAuthority", "explorationWormholeStatic",
  "fighterAbilities", "missionAuthority", "moonMiningPoints", "newEdenStore", "npcProfiles", "npcBehaviorProfiles", "npcStandingsAuthority",
  "npcHostileUtilities", "npcLoadouts", "npcLootTables", "npcSpawnGroups", "npcSpawnPools", "npcStartupRules",
  "reprocessingClientRandomizedMaterials",
  "researchFieldAuthority", "shipInsurancePrices", "shipSkinComponentAuthority", "shipSkinSequencingAuthority", "shipSkinStoreAuthority",
  "shipSkinMarketAuthority",
  "skillTrainingAlphaCaps", "stationGraphicLocators", "stationStandingsRestrictions", "structureGraphicLocators",
  "trigDrifterSpawnAuthority",
]);
const DUNGEON_CLIENT_TABLES = [
  ["dungeons", "dungeonsByID", "clientDungeonCount"],
  ["archetypes", "archetypesByID", "archetypeCount"],
  ["objectives", "objectivesByID", "objectiveCount"],
  ["environmenttemplateanchortypeids", "environmentTemplateAnchorTypeIDs", "environmentTemplateAnchorTypeCount"],
  ["environmenttemplateanchorgroupids", "environmentTemplateAnchorGroupIDs", "environmentTemplateAnchorGroupCount"],
  ["environmenttemplateanchorcategoryids", "environmentTemplateAnchorCategoryIDs", "environmentTemplateAnchorCategoryCount"],
  ["nodegraphs", "nodeGraphsByID", "nodeGraphCount"],
  ["nodetypes", "nodeTypesByID", "nodeTypeCount"],
  ["objectivechains", "objectiveChainsByID", "objectiveChainCount"],
  ["objectivetypes", "objectiveTypesByID", "objectiveTypeCount"],
  ["objectivetasktypes", "objectiveTaskTypesByID", "objectiveTaskTypeCount"],
  ["dungeonobjectives", "dungeonObjectivesByID", "dungeonObjectiveCount"],
  ["environmenttemplates", "environmentTemplateDefinitionsByID", "environmentTemplateDefinitionCount"],
  ["dungeonenvironmenttemplates", "environmentTemplatesByDungeonID", "environmentTemplateCount"],
  ["oretypesbydungeonid", "oreTypesByDungeonID", "oreResourceDungeonCount", "value"],
  ["gastypesbydungeonid", "gasTypesByDungeonID", "gasResourceDungeonCount", "value"],
  ["icetypesbydungeonid", "iceTypesByDungeonID", "iceResourceDungeonCount", "value"],
];
const SEEDS = new Set([
  "dungeonAuthority",
]);
const NATIVE_DUNGEON_FIELDS = ["resolvedName", "archetypeID", "dungeonNameID", "descriptionID", "factionID",
  "difficulty", "entryObjectTypeID", "missionBriefingID", "objectivesID", "useDefaultSpaceMusic", "connections",
  "archetype", "clientObjectives", "objectiveMetadata", "environmentTemplates", "resourceComposition", "resourceHints"];

function packagedTable(name) {
  if (TABLE_OVERRIDES.has(name)) return OVERRIDE_PREFIX + name + ".json";
  if (SEEDS.has(name)) return `${ROOT}/seeds/${name}.json`;
  throw new Error(`No registered setup input for table ${name}; declare its source before packaging it.`);
}

function fileForTable(name) {
  if (TABLE_OVERRIDES.has(name)) return path.join(__dirname, "setupInputs", "overrides", name + ".json");
  if (SEEDS.has(name)) return path.join(__dirname, "setupInputs", "seeds", name + ".json");
  // Generated facts and runtime save tables never fall back to repository
  // snapshots, whether running from a source checkout or a packaged release.
  return undefined;
}

// Captured/authored encounter behavior is retained; current client facts are
// rejoined by setup. This boundary is shared by developer authoring writers.
function projectDungeonAuthoring(template) {
  const retained = structuredClone(template);
  if (retained.sourceDungeonID) {
    for (const field of NATIVE_DUNGEON_FIELDS) delete retained[field];
    delete retained.clientDungeonContent;
    if (retained.populationHints) delete retained.populationHints.resources;
  }
  return retained;
}

module.exports = {
  ROOT, PROFILE_FILE, EXTRACTION_PROFILE, SETUP_SCHEMA_VERSION, GENERATED, SEEDS, OVERRIDE_FILES, TABLE_OVERRIDES, DUNGEON_CLIENT_TABLES, NATIVE_DUNGEON_FIELDS,
  fileForTable, packagedTable, projectDungeonAuthoring,
};
