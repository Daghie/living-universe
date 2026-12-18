"use strict";

const { isDeepStrictEqual } = require("node:util");
const { NATIVE_DUNGEON_FIELDS } = require("../../../tools/DatabaseCreator/setup-inputs");
const CAPABILITY = "dungeon.generated-mining-mission-bindings.v1";
const NATIVE_FIELDS = [...NATIVE_DUNGEON_FIELDS, "metadataOnly", "clientDungeonContent", "rooms", "entryRoomKey",
  "resourceFamily", "resourceYieldKind", "missionResource"];
const NATIVE_HINTS = ["source", "exactClientContent", "resourceFamily", "resourceYieldKind", "miningRocks",
  "environmentProps", "controllers", "entityAnchors", "guardCommands", "triggers", "resources",
  "objectiveTypeID", "objectiveQuantity", "missionLevel", "missionName"];

function omit(object, fields) {
  if (object) for (const field of fields) delete object[field];
}

function projectMiningAuthoring(template) {
  const result = structuredClone(template);
  omit(result, NATIVE_FIELDS);
  omit(result.populationHints, NATIVE_HINTS);
  omit(result.populationHints?.exactContentCaps, ["miningRocks", "environmentProps"]);
  if (result.populationHints?.exactContentCaps && !Object.keys(result.populationHints.exactContentCaps).length)
    delete result.populationHints.exactContentCaps;
  omit(result.siteSceneProfile, ["source", "exactClientContent", "roomProfiles", "gateProfiles", "structureProfiles"]);
  omit(result.provenance, ["kind", "clientBuild", "geometry", "resourceObjects", "quantities", "sourceFields"]);
  for (const key of ["populationHints", "siteSceneProfile", "provenance"]) {
    if (result[key] && !Object.keys(result[key]).length) delete result[key];
  }
  result.nativeMiningMissionBinding = { version: 1 };
  return result;
}

function validateMiningBinding(template, templateID) {
  if (!isDeepStrictEqual(template.nativeMiningMissionBinding, { version: 1 }) ||
      Object.hasOwn(template, "nativeResourceBinding") ||
      !Number.isSafeInteger(template.sourceDungeonID) || template.sourceDungeonID <= 0 ||
      templateID !== `client-dungeon:${template.sourceDungeonID}` ||
      template.siteFamily !== "combat" || template.siteKind !== "signature") {
    throw new Error(`${templateID} has an invalid generated mining mission binding`);
  }
  for (const key of ["populationHints", "siteSceneProfile", "provenance"]) {
    if (template[key] !== undefined && (!template[key] || typeof template[key] !== "object" || Array.isArray(template[key]))) {
      throw new Error(`${templateID} authored ${key} must be an object`);
    }
  }
  if (!isDeepStrictEqual(projectMiningAuthoring(template), template)) {
    throw new Error(`${templateID} caches native mining fields; keep captured authoring and run CreateDatabase.bat /force`);
  }
}

function resolveMiningBinding(template, basePayload) {
  if (!template.nativeMiningMissionBinding) return structuredClone(template);
  validateMiningBinding(template, template.templateID);
  const generated = basePayload.generatedPackMiningMissions;
  const native = generated?.templatesByID?.[template.templateID];
  const targets = generated?.targetManifest?.targets;
  const matches = Array.isArray(targets) ? targets.filter(row => row.templateID === template.templateID) : [];
  const target = matches[0];
  const unavailable = () => {
    const error = new Error(`${template.templateID} requires matching generated mining layout, objectives and names; run CreateDatabase.bat /force with matching client/SDE inputs`);
    error.code = "CONTENT_PACK_GENERATED_MINING_UNAVAILABLE";
    return error;
  };
  if (generated?.schema !== "evejs.generated-pack-mining-missions.v1" ||
      !Number.isSafeInteger(generated.clientBuild) || generated.clientBuild <= 0 ||
      generated.clientBuild !== basePayload.clientData?.build ||
      generated.targetManifest?.source?.clientBuild !== generated.clientBuild ||
      generated.targetManifest?.schema !== "evejs.client-resource-dungeon-target-manifest.v1" ||
      matches.length !== 1 || target?.sourceDungeonID !== template.sourceDungeonID ||
      native?.templateID !== template.templateID || native.sourceDungeonID !== template.sourceDungeonID ||
      native.clientDungeonContent?.dungeonID !== template.sourceDungeonID ||
      native.clientDungeonContent?.clientBuild !== generated.clientBuild ||
      native.clientDungeonContent?.audit?.valid !== true || !native.populationHints ||
      !NATIVE_DUNGEON_FIELDS.every(key => Object.hasOwn(native, key)) ||
      !Array.isArray(native.rooms) || !native.rooms.length ||
      !native.rooms.some(room => room.roomKey === native.entryRoomKey) ||
      !Array.isArray(native.connections) ||
      !["miningRocks", "environmentProps", "controllers", "entityAnchors", "guardCommands", "triggers"]
        .every(key => Array.isArray(native.populationHints[key])) ||
      !["roomProfiles", "gateProfiles", "structureProfiles"].every(key => Array.isArray(native.siteSceneProfile?.[key])) ||
      !Object.hasOwn(YIELD_KIND_BY_RESOURCE_FAMILY, target.resourceFamily) ||
      native.resourceFamily !== target.resourceFamily ||
      !Number.isSafeInteger(target.objectiveTypeID) || target.objectiveTypeID <= 0 ||
      !Number.isSafeInteger(target.objectiveQuantity) || target.objectiveQuantity <= 0 ||
      !Number.isSafeInteger(target.missionLevel) || target.missionLevel <= 0 ||
      !Array.isArray(target.missionIDs) || !target.missionIDs.length ||
      new Set(target.missionIDs).size !== target.missionIDs.length ||
      !target.missionIDs.every(id => Number.isSafeInteger(id) && id > 0 &&
        typeof generated.missionNamesByID?.[id]?.text === "string" && generated.missionNamesByID[id].text.trim())) throw unavailable();
  const headers = Object.fromEntries(NATIVE_DUNGEON_FIELDS.map(key => [key, structuredClone(native[key])]));
  const base = { ...headers, ...structuredClone(template) };
  const missionID = base.populationHints?.missionID;
  if (missionID !== undefined) {
    const name = generated.missionNamesByID?.[missionID];
    if (!target.missionIDs.includes(missionID) || !name || typeof name.text !== "string" || !name.text.trim()) throw unavailable();
    base.populationHints.missionName = structuredClone(name);
  }
  // buildTemplate keeps the existing faction-owned scenery rule and validates
  // every native resource type/quantity against the selected mission objective.
  let result;
  try { result = buildTemplate(target, base, native); }
  catch (cause) {
    const error = unavailable();
    error.message += `: ${cause.message}`;
    error.cause = cause;
    throw error;
  }
  return result;
}

// The mining system reads the yield kind to decide which harvester works and
// what lands in the hold. The site itself stays in the combat/signature family
// the mission runtime expects, so the yield kind has to be stated separately.
const YIELD_KIND_BY_RESOURCE_FAMILY = Object.freeze({
  ore: "ore",
  ice: "ice",
  gas: "gas",
});

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function buildTemplate(target, baseTemplate, compiled) {
  const yieldKind = YIELD_KIND_BY_RESOURCE_FAMILY[target.resourceFamily];
  if (!yieldKind) {
    throw new Error(`${target.templateID} has an unknown resource family ${target.resourceFamily}`);
  }
  const compiledHints = compiled.populationHints || {};
  const miningRocks = cloneValue(compiledHints.miningRocks) || [];
  // The client record does not say who owns a scenery object, but the golden
  // TQ capture of these sites shows the dungeon's own faction on every prop,
  // and that is what the overview colours them by. 39 of the 40 sites are ORE
  // (500021); "Suntendi Recall" is Angel Cartel.
  const ownerID = Math.max(0, Number(baseTemplate.factionID) || 0) || 500021;
  const environmentProps = (cloneValue(compiledHints.environmentProps) || [])
    .map((prop) => ({ ...prop, ownerID }));

  const quantitySum = miningRocks.reduce((sum, rock) => sum + Number(rock.quantity || 0), 0);
  if (quantitySum !== Number(target.objectiveQuantity)) {
    throw new Error(
      `${target.templateID} rock quantities sum to ${quantitySum}, mission asks for ${target.objectiveQuantity}`,
    );
  }
  const rockTypeIDs = new Set(miningRocks.map((rock) => Number(rock.typeID)));
  if (rockTypeIDs.size !== 1 || !rockTypeIDs.has(Number(target.objectiveTypeID))) {
    throw new Error(
      `${target.templateID} rocks are ${[...rockTypeIDs].join(",")}, mission asks for ${target.objectiveTypeID}`,
    );
  }
  // The generated base template only carries an objective where it also
  // generated rocks, so an absent one is filled in from the mission data. A
  // base that states a different objective is a real conflict and stops here.
  const baseHints = baseTemplate.populationHints || {};
  const baseObjectiveTypeID = Number(baseHints.objectiveTypeID);
  const baseObjectiveQuantity = Number(baseHints.objectiveQuantity);
  const statesObjective = Number.isFinite(baseObjectiveTypeID) && Number.isFinite(baseObjectiveQuantity);
  if (statesObjective &&
    (baseObjectiveTypeID !== Number(target.objectiveTypeID) ||
      baseObjectiveQuantity !== Number(target.objectiveQuantity))) {
    throw new Error(
      `${target.templateID} base template objective ${baseHints.objectiveTypeID}x${baseHints.objectiveQuantity} ` +
        `disagrees with the mission ${target.objectiveTypeID}x${target.objectiveQuantity}`,
    );
  }

  return {
    ...cloneValue(baseTemplate),
    metadataOnly: false,
    // The mission runtime finds this template by its dungeon id and the site
    // stays out of every universe spawn family, so siteFamily/siteKind are the
    // base template's and are deliberately not the resource family.
    rooms: cloneValue(compiled.rooms),
    entryRoomKey: compiled.entryRoomKey,
    connections: cloneValue(compiled.connections),
    resourceComposition: cloneValue(compiled.resourceComposition),
    missionResource: {
      resourceFamily: target.resourceFamily,
      yieldKind,
      objectiveTypeID: Number(target.objectiveTypeID),
      objectiveQuantity: Number(target.objectiveQuantity),
      missionLevel: Number(target.missionLevel),
      missionIDs: [...(target.missionIDs || [])],
    },
    populationHints: {
      ...cloneValue(baseHints),
      source: `client_static_${compiled.clientDungeonContent.clientBuild}`,
      exactClientContent: true,
      resourceFamily: target.resourceFamily,
      resourceYieldKind: yieldKind,
      miningRocks: miningRocks.map((rock) => ({ ...rock, yieldKind })),
      environmentProps,
      controllers: cloneValue(compiledHints.controllers) || [],
      entityAnchors: cloneValue(compiledHints.entityAnchors) || [],
      guardCommands: cloneValue(compiledHints.guardCommands) || [],
      triggers: cloneValue(compiledHints.triggers) || [],
      resources: cloneValue(compiledHints.resources),
      objectiveTypeID: Number(target.objectiveTypeID),
      objectiveQuantity: Number(target.objectiveQuantity),
      missionLevel: Number(target.missionLevel),
      // Without these caps the runtime falls back to the non-exact ceiling of
      // eight props and drops most of the room's scenery.
      exactContentCaps: {
        ...(baseHints.exactContentCaps || {}),
        miningRocks: miningRocks.length,
        environmentProps: environmentProps.length,
      },
    },
    siteSceneProfile: { ...cloneValue(compiled.siteSceneProfile), ...cloneValue(baseTemplate.siteSceneProfile) },
    clientDungeonContent: cloneValue(compiled.clientDungeonContent),
    provenance: {
      ...cloneValue(compiled.provenance),
      mergedOnto: "generated_mission_template",
      missionMetadata: "matching_native_tables_and_retained_authoring",
      ...cloneValue(baseTemplate.provenance),
    },
  };
}

module.exports = { CAPABILITY, buildTemplate, cloneValue, projectMiningAuthoring, validateMiningBinding, resolveMiningBinding };
