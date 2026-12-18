"use strict";

const { isDeepStrictEqual } = require("node:util");
const { NATIVE_DUNGEON_FIELDS } = require("../../../tools/DatabaseCreator/setup-inputs");
const miningMissions = require("./generatedMiningMissionBinding");
const pirateExploration = require("./generatedPirateExplorationBinding");
const combatAnomalies = require("./generatedCombatAnomalyBinding");
const droneAnomalies = require("./generatedDroneAnomalyBinding");
const dedRatedSites = require("./generatedDedRatedSiteBinding");
const boosterProduction = require("./generatedBoosterProductionBinding");
const ghostSites = require("./generatedGhostSiteBinding");
const homefront = require("./generatedHomefrontBinding");
const security = require("./generatedSecurityMissionBinding");
const wormholeSites = require("./generatedWormholeSiteBinding");

const CAPABILITY = "dungeon.generated-resource-bindings.v1";
const GAS_CAPABILITY = "dungeon.generated-gas-type-names.v1";
const NATIVE_FIELDS = [...NATIVE_DUNGEON_FIELDS, "clientDungeonContent", "metadataOnly",
  "resourceFamily", "resourceYieldKind", "entryRoomKey", "rooms", "gasTypeNames"];
const NATIVE_HINTS = ["source", "exactClientContent", "resourceFamily", "resourceYieldKind", "safeFromNpc",
  "miningRocks", "environmentProps", "controllers", "entityAnchors", "guardCommands", "triggers", "resources", "exactContentCaps"];
const NATIVE_SCENE = ["source", "exactClientContent", "roomProfiles", "gateProfiles", "structureProfiles"];
const NATIVE_PROVENANCE = ["kind", "clientBuild", "geometry", "resourceObjects", "quantities", "sourceFields"];

function omit(object, fields) {
  if (!object) return;
  for (const field of fields) delete object[field];
}

// Preserve encounter and presentation authoring while removing the native
// projection supplied by normal setup. This is also the reference validation
// boundary: a pack cannot smuggle a second copy of these facts into a binding.
function projectResourceAuthoring(template, resourceFamily) {
  const result = structuredClone(template);
  omit(result, NATIVE_FIELDS);
  omit(result.populationHints, NATIVE_HINTS);
  if (result.populationHints?.completion) {
    delete result.populationHints.completion.objectiveMode;
    if (!Object.keys(result.populationHints.completion).length) delete result.populationHints.completion;
  }
  omit(result.siteSceneProfile, NATIVE_SCENE);
  omit(result.provenance, NATIVE_PROVENANCE);
  for (const key of ["populationHints", "siteSceneProfile", "provenance"]) {
    if (result[key] && !Object.keys(result[key]).length) delete result[key];
  }
  result.nativeResourceBinding = { resourceFamily };
  return result;
}

function validateResourceBinding(template, templateID) {
  const binding = template.nativeResourceBinding;
  if (!binding || !["ore", "gas"].includes(binding.resourceFamily) ||
      Object.keys(binding).length !== 1 || !Number.isSafeInteger(template.sourceDungeonID) ||
      template.sourceDungeonID <= 0 || template.siteFamily !== binding.resourceFamily ||
      template.siteKind !== (binding.resourceFamily === "ore" ? "anomaly" : "signature")) {
    throw new Error(`${templateID} has an invalid generated resource binding`);
  }
  for (const key of ["populationHints", "siteSceneProfile", "provenance"]) {
    if (template[key] !== undefined && (!template[key] || typeof template[key] !== "object" || Array.isArray(template[key]))) {
      throw new Error(`${templateID} authored ${key} must be an object`);
    }
  }
  if (!isDeepStrictEqual(projectResourceAuthoring(template, binding.resourceFamily), template)) {
    throw new Error(`${templateID} caches native resource fields; keep authoring and regenerate native data with CreateDatabase.bat /force`);
  }
}

function mergeAuthoring(native, authored) {
  if (!authored || typeof authored !== "object" || Array.isArray(authored)) return structuredClone(authored);
  const result = native && typeof native === "object" && !Array.isArray(native) ? structuredClone(native) : {};
  for (const [key, value] of Object.entries(authored)) result[key] = mergeAuthoring(result[key], value);
  return result;
}

function resolveResourceBinding(template, basePayload) {
  if (!template.nativeResourceBinding) return structuredClone(template);
  validateResourceBinding(template, template.templateID);
  const generated = basePayload.generatedPackResources;
  const family = template.nativeResourceBinding.resourceFamily;
  const native = generated?.templatesByID?.[`client-dungeon:${template.sourceDungeonID}`];
  if (generated?.schema !== "evejs.generated-pack-resources.v1" ||
      !Number.isSafeInteger(generated.clientBuild) || generated.clientBuild <= 0 ||
      generated.clientBuild !== basePayload.clientData?.build ||
      native?.sourceDungeonID !== template.sourceDungeonID || native.resourceFamily !== family ||
      native.templateID !== `client-dungeon:${template.sourceDungeonID}` ||
      native.siteFamily !== template.siteFamily || native.siteKind !== template.siteKind ||
      native.clientDungeonContent?.dungeonID !== template.sourceDungeonID ||
      native.clientDungeonContent?.clientBuild !== generated.clientBuild ||
      native.clientDungeonContent?.audit?.valid !== true || !native.populationHints) {
    const error = new Error(`${template.templateID} requires matching generated ${family} layout ${template.sourceDungeonID}; run CreateDatabase.bat /force with the matching client/SDE inputs`);
    error.code = "CONTENT_PACK_GENERATED_RESOURCE_UNAVAILABLE";
    throw error;
  }
  if (family === "gas" && (!Array.isArray(native.gasTypeNames) || !native.gasTypeNames.length ||
      native.gasTypeNames.length !== native.resourceComposition?.gasTypeIDs?.length ||
      !native.gasTypeNames.every(name => typeof name === "string" && name.trim()))) {
    const error = new Error(`${template.templateID} requires generated SDE gas names; run CreateDatabase.bat /force with matching inputs`);
    error.code = "CONTENT_PACK_GENERATED_RESOURCE_UNAVAILABLE";
    throw error;
  }
  const result = mergeAuthoring(native, template);
  result.metadataOnly = false;
  if (result.populationHints.encounters?.length || result.populationHints.encounter) result.populationHints.safeFromNpc = false;
  return result;
}

// Tools that inspect native template contents need a generated-data view, not
// a rewritten artifact whose payload no longer matches its recorded hash.
function readPackTemplates(pack, options = {}) {
  const templates = pack.payload?.dungeon?.templatesByID || {};
  const nativeHomefront = homefront.validateHomefrontPack(pack);
  const nativeSecurity = security.validateSecurityPack(pack);
  if (!nativeHomefront && !nativeSecurity && !Object.values(templates).some(template => template.nativeResourceBinding || template.nativeMiningMissionBinding || template.nativePirateBinding || template.nativeCombatBinding || template.nativeDroneBinding || template.nativeDedBinding || template.nativeBoosterBinding || template.nativeGhostBinding || template.nativeWormholeBinding)) return structuredClone(templates);
  const base = options.basePayload || require("../services/dungeon/dungeonAuthorityPayload").readCoreDungeonAuthorityPayload(options);
  if (nativeHomefront) return homefront.resolveHomefrontPack(pack, base).templatesByID;
  if (nativeSecurity) return security.resolveSecurityPack(pack, base, options).templatesByID;
  return Object.fromEntries(Object.entries(templates).map(([id, template]) => {
    const resolved = template.nativeCombatBinding ? combatAnomalies.resolveCombatBinding(template, base)
      : template.nativeDroneBinding ? droneAnomalies.resolveDroneBinding(template, base)
      : template.nativeDedBinding ? dedRatedSites.resolveDedBinding(template, base)
      : template.nativeBoosterBinding ? boosterProduction.resolveBoosterBinding(template, base)
      : template.nativeGhostBinding ? ghostSites.resolveGhostBinding(template, base)
      : template.nativeWormholeBinding ? wormholeSites.resolveWormholeBinding(template, base)
      : template.nativePirateBinding ? pirateExploration.resolvePirateBinding(template, base)
      : template.nativeMiningMissionBinding ? miningMissions.resolveMiningBinding(template, base)
      : resolveResourceBinding(template, base);
    delete resolved.nativeResourceBinding;
    delete resolved.nativeMiningMissionBinding;
    delete resolved.nativePirateBinding;
    delete resolved.nativeCombatBinding;
    delete resolved.nativeDroneBinding;
    delete resolved.nativeDedBinding;
    delete resolved.nativeBoosterBinding;
    delete resolved.nativeGhostBinding;
    delete resolved.nativeWormholeBinding;
    return [id, resolved];
  }));
}

module.exports = { CAPABILITY, GAS_CAPABILITY, projectResourceAuthoring, validateResourceBinding, resolveResourceBinding, readPackTemplates };
