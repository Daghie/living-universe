"use strict";

const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { NATIVE_DUNGEON_FIELDS } = require("../../../tools/DatabaseCreator/setup-inputs");

const CAPABILITY = "dungeon.generated-pirate-exploration-bindings.v1";
const POLICY_VERSION = 1;
const FAMILY_SITE = Object.freeze({ pirate_relic: "relic", pirate_data: "data" });
const IDENTITY = ["templateID", "source", "sourceDungeonID", "siteFamily", "siteKind", "spawnFamilyKey"];
const NATIVE_FIELDS = [...NATIVE_DUNGEON_FIELDS, "description", "rooms", "entryRoomKey", "clientDungeonContent",
  "metadataOnly", "nativePirateBinding", "_contentPack"];
const OBJECT_FIELDS = ["objectID", "key", "source", "exact", "dunObjectID", "roomID", "roomKey", "typeID", "typeName",
  "groupID", "groupName", "categoryID", "categoryName", "groupTag", "order", "objectNameID", "objectName", "localName",
  "objectTriggerSpawn", "sourceRadius", "sourcePosition", "positionOffset", "dunRotation"];
const RAW_OBJECT_FIELDS = [...OBJECT_FIELDS, "role", "radius", "notes", "position", "rotation", "guardCommand",
  "entities", "entityCount", "sourceFields"];
const COLLECTIONS = Object.freeze({
  containers: { parent: "populationHints", field: "containers", ids: ["objectID"], fields: OBJECT_FIELDS },
  environmentProps: { parent: "populationHints", field: "environmentProps", ids: ["objectID"], fields: [...OBJECT_FIELDS, "role"] },
  miningRocks: { parent: "populationHints", field: "miningRocks", ids: ["objectID"], fields: OBJECT_FIELDS },
  controllers: { parent: "populationHints", field: "controllers", ids: ["objectID"], fields: RAW_OBJECT_FIELDS },
  weatherObjects: { parent: "populationHints", field: "weatherObjects", ids: ["objectID"], fields: RAW_OBJECT_FIELDS },
  entityAnchors: { parent: "populationHints", field: "entityAnchors", ids: ["objectID", "entityID"], fields: [
    ...OBJECT_FIELDS, "entityID", "entityKey", "exactAnchor", "objectRole", "objectOrder", "objectLocalName",
    "npcGroupingID", "triggerSpawn", "entityFields", "guardCommand"] },
  guardCommands: { parent: "populationHints", field: "guardCommands", ids: ["objectID"], fields: ["objectID", "roomID", "objectRole", "sourceFields"] },
  triggers: { parent: "populationHints", field: "triggers", ids: ["kind", "objectID"], fields: ["kind", "objectID", "sourceFields"] },
  sentryGuns: { parent: "populationHints", field: "sentryGuns", ids: ["objectID"], fields: RAW_OBJECT_FIELDS },
  roomMessages: { parent: "populationHints", field: "roomMessages", ids: ["roomID"], fields: ["roomID", "roomKey", "headerID", "textID", "header", "text", "icon"] },
  sceneRooms: { parent: "siteSceneProfile", field: "roomProfiles", ids: ["roomID"], fields: ["roomID", "roomKey", "label",
    "shortName", "grid", "position", "stage", "initialState", "source", "message"] },
  sceneGates: { parent: "siteSceneProfile", field: "gateProfiles", ids: ["objectID"], fields: [
    ...OBJECT_FIELDS, "gateKey", "destinationRoomID", "destinationRoomKey", "destinationInference", "initialState",
    "allowedShipsList", "allowedShipsTypeList", "disallowedFittedTypesList", "disallowedFittedTypeList", "allowedShipRaces",
    "sourceConnectionIndex", "sourceFields"] },
  sceneStructures: { parent: "siteSceneProfile", field: "structureProfiles", ids: ["objectID"], fields: [
    "objectID", "roomKey", "source", "typeID"] },
});

function plain(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function omit(value, fields) { if (value) for (const field of fields) delete value[field]; }
function objectKey(record, collection) {
  const parts = collection.ids.map(key => record[key]);
  if (parts.some(value => value === undefined || value === null)) throw new Error("Native pirate object has no binding identity");
  return parts.length === 1 ? String(parts[0]) : JSON.stringify(parts);
}
function projectRecord(record, collection, name) {
  const result = structuredClone(record);
  // These are native display defaults. Distinct captured labels/lookup aliases
  // remain authoring rather than being inferred to be disposable native text.
  const displayName = record.typeName;
  if (record.label === displayName) delete result.label;
  if (isDeepStrictEqual(record.typeNameCandidates, [displayName])) delete result.typeNameCandidates;
  if (name === "containers") omit(result.provenance, ["type", "position"]);
  if (name === "miningRocks" && record.quantityProvenance === "exact_dunRadius") omit(result, ["quantity", "quantityProvenance"]);
  omit(result, collection.fields);
  if (plain(result.provenance) && !Object.keys(result.provenance).length) delete result.provenance;
  return result;
}

// A reviewable policy view: source fields and computed trace metadata are
// removed; mixed objects retain every other field under stable native IDs.
function projectPiratePolicy(template) {
  const result = structuredClone(template);
  omit(result, NATIVE_FIELDS);
  const objects = structuredClone(result.pirateObjectAuthoring || {});
  delete result.pirateObjectAuthoring;
  for (const [name, collection] of Object.entries(COLLECTIONS)) {
    const rows = result[collection.parent]?.[collection.field];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error(`${name} must be an array`);
    const entries = rows.map(record => [objectKey(record, collection), projectRecord(record, collection, name)])
      .filter(([, policy]) => Object.keys(policy).length);
    if (entries.length) {
      if (objects[name]) throw new Error(`${name} has both native and sparse authoring forms`);
      if (new Set(entries.map(([id]) => id)).size !== entries.length) throw new Error(`${name} has duplicate binding identities`);
      objects[name] = Object.fromEntries(entries);
    }
    delete result[collection.parent][collection.field];
  }
  omit(result.populationHints, ["source", "exactClientContent", "geometryAuthority", "populationAuthority", "resources"]);
  omit(result.populationHints?.exactContentCaps, ["environmentProps", "miningRocks", "gates"]);
  omit(result.populationHints?.pirateExplorationSite, ["containerCount", "containerTypeIDs"]);
  omit(result.populationHints?.waveModel, ["waveCount", "initialAnchorCount", "deferredUnitCount", "promotedInitialWave",
    "chanceWaveCount", "singleSpawnerSite", "spawnerObjectCount", "populationAuthority", "layoutFingerprint"]);
  omit(result.siteSceneProfile, ["source", "exactClientContent"]);
  omit(result.provenance, ["kind", "clientBuild", "geometry", "environmentProps", "miningRocks", "entityAnchors",
    "sentryGuns", "sourceFields", "containers", "npcComposition", "waveCount", "hullCounts", "anchorAssignment",
    "populationAuthority", "waveOrder", "waveTrigger", "spawnBands", "objectiveMarkers", "lootProfiles",
    "compositionSpecVersion", "containerRoles", "securityBands"]);
  for (const key of ["populationHints", "siteSceneProfile", "provenance"]) {
    if (plain(result[key]) && !Object.keys(result[key]).length) delete result[key];
  }
  if (Object.keys(objects).length) result.pirateObjectAuthoring = objects;
  return result;
}

function policySha256(template) {
  const ordered = value => Array.isArray(value) ? value.map(ordered) : plain(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
  return crypto.createHash("sha256").update(JSON.stringify(ordered(projectPiratePolicy(template)))).digest("hex");
}

function difference(value, baseline) {
  if (isDeepStrictEqual(value, baseline)) return undefined;
  if (!plain(value) || !plain(baseline)) return structuredClone(value);
  const entries = Object.entries(value).map(([key, item]) => [key, difference(item, baseline[key])])
    .filter(([, item]) => item !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}
function merge(base, overlay) {
  if (!plain(overlay)) return structuredClone(overlay);
  return Object.fromEntries([...new Set([...Object.keys(plain(base) ? base : {}), ...Object.keys(overlay)])]
    .map(key => [key, Object.hasOwn(overlay, key) ? merge(base?.[key], overlay[key]) : structuredClone(base[key])]));
}

function projectPirateAuthoring(template, native) {
  const policy = projectPiratePolicy(template);
  const result = native ? difference(policy, projectPiratePolicy(native)) || {} : policy;
  for (const key of IDENTITY) result[key] = template[key];
  result.nativePirateBinding = { family: template.spawnFamilyKey, policyVersion: POLICY_VERSION,
    policySha256: template.nativePirateBinding?.policySha256 || policySha256(template) };
  return result;
}

function validatePirateBinding(template, id) {
  const family = template.nativePirateBinding?.family;
  const digest = template.nativePirateBinding?.policySha256;
  if (!Object.hasOwn(FAMILY_SITE, family) || !/^[a-f0-9]{64}$/.test(digest || "") ||
      !isDeepStrictEqual(template.nativePirateBinding, { family, policyVersion: POLICY_VERSION, policySha256: digest }) ||
      !Number.isSafeInteger(template.sourceDungeonID) || template.sourceDungeonID <= 0 ||
      id !== `client-dungeon:${template.sourceDungeonID}` || template.siteFamily !== FAMILY_SITE[family] ||
      template.spawnFamilyKey !== family || template.siteKind !== "signature" ||
      Object.hasOwn(template, "nativeResourceBinding") || Object.hasOwn(template, "nativeMiningMissionBinding")) {
    throw new Error(`${id} has an invalid generated pirate binding`);
  }
  for (const key of ["populationHints", "siteSceneProfile", "provenance", "pirateObjectAuthoring"]) {
    if (template[key] !== undefined && !plain(template[key])) throw new Error(`${id} authored ${key} must be an object`);
  }
  for (const [name, rows] of Object.entries(template.pirateObjectAuthoring || {})) {
    const collection = COLLECTIONS[name];
    if (!collection || !plain(rows)) throw new Error(`${id} has invalid ${name} object authoring`);
    for (const policy of Object.values(rows)) {
      if (!plain(policy) || !isDeepStrictEqual(projectRecord(policy, collection, name), policy))
        throw new Error(`${id} caches native ${name} object fields`);
    }
  }
  if (!isDeepStrictEqual(projectPirateAuthoring(template), template)) {
    throw new Error(`${id} caches native pirate fields; keep authoring and run CreateDatabase.bat /force`);
  }
}

function resolvePirateBinding(template, base) {
  if (!template.nativePirateBinding) return structuredClone(template);
  validatePirateBinding(template, template.templateID);
  const generated = base.generatedPackPirateExploration;
  const family = template.nativePirateBinding.family;
  const manifest = generated?.targetManifestsByFamily?.[family];
  const matches = Array.isArray(manifest?.targets) ? manifest.targets.filter(row => row.templateID === template.templateID) : [];
  const native = generated?.templatesByID?.[template.templateID];
  const unavailable = detail => Object.assign(new Error(`${template.templateID} requires matching generated pirate layouts/policy; run CreateDatabase.bat /force with matching client/SDE inputs${detail ? `: ${detail}` : ""}`),
    { code: "CONTENT_PACK_GENERATED_PIRATE_UNAVAILABLE" });
  if (generated?.schema !== "evejs.generated-pack-pirate-exploration.v1" ||
      !Number.isSafeInteger(generated.clientBuild) || generated.clientBuild <= 0 || generated.clientBuild !== base.clientData?.build ||
      manifest?.schema !== "evejs.client-dungeon-target-manifest.v1" || manifest.family !== family ||
      manifest.source?.clientBuild !== generated.clientBuild || matches.length !== 1 ||
      matches[0].sourceDungeonID !== template.sourceDungeonID || matches[0].entityAnchorCount !== 0 ||
      generated.targetManifestSha256ByFamily?.[family] !== crypto.createHash("sha256").update(JSON.stringify(manifest, null, 2) + "\n").digest("hex") ||
      native?.templateID !== template.templateID || native.sourceDungeonID !== template.sourceDungeonID ||
      native.spawnFamilyKey !== family || native.siteFamily !== template.siteFamily || native.siteKind !== "signature" ||
      native.clientDungeonContent?.dungeonID !== template.sourceDungeonID ||
      native.clientDungeonContent?.clientBuild !== generated.clientBuild || native.clientDungeonContent?.audit?.valid !== true ||
      !Array.isArray(native.clientDungeonContent?.objects) ||
      native.clientDungeonContent.objects.length !== matches[0].objectCount ||
      native.clientDungeonContent.audit.sourceObjectCount !== matches[0].objectCount ||
      native.provenance?.compositionSpecVersion !== POLICY_VERSION ||
      !NATIVE_DUNGEON_FIELDS.every(key => Object.hasOwn(native, key)) ||
      !Array.isArray(native.rooms) || !native.rooms.some(room => room.roomKey === native.entryRoomKey) ||
      !["containers", "environmentProps", "miningRocks", "controllers", "weatherObjects", "guardCommands", "triggers",
        "sentryGuns", "roomMessages"].every(key => Array.isArray(native.populationHints?.[key])) ||
      !native.populationHints.containers.length ||
      !["roomProfiles", "gateProfiles", "structureProfiles"].every(key => Array.isArray(native.siteSceneProfile?.[key])) ||
      !Array.isArray(native.populationHints?.entityAnchors) || native.populationHints.entityAnchors.length ||
      !Array.isArray(native.populationHints?.encounters) || native.populationHints.encounters.length) throw unavailable();
  const counts = { containers: "containerCount", environmentProps: "environmentPropCount", miningRocks: "miningRockCount",
    controllers: "controllerCount", weatherObjects: "weatherObjectCount", guardCommands: "guardCommandCount",
    triggers: "triggerCount", sentryGuns: "sentryGunCount" };
  if (Object.entries(counts).some(([key, counter]) => native.populationHints[key].length !== native.clientDungeonContent.audit[counter])) throw unavailable("native object counts differ from their audit");
  const nativeObjects = new Map(native.clientDungeonContent.objects.map(record => [record.objectID, record]));
  if (nativeObjects.size !== native.clientDungeonContent.objects.length ||
      new Set(native.populationHints.containers.map(record => record.objectID)).size !== native.populationHints.containers.length ||
      native.populationHints.containers.some(record => !Number.isSafeInteger(record.objectID) || record.objectID <= 0 ||
        nativeObjects.get(record.objectID)?.role !== "container" || nativeObjects.get(record.objectID)?.typeID !== record.typeID)) throw unavailable("native container identities/types are invalid");
  try {
    const result = merge(native, template);
    delete result.pirateObjectAuthoring;
    for (const [name, policies] of Object.entries(template.pirateObjectAuthoring || {})) {
      const collection = COLLECTIONS[name];
      const rows = result[collection.parent]?.[collection.field];
      if (!Array.isArray(rows)) throw unavailable(`missing native ${name}`);
      const indexes = new Map(rows.map((record, index) => [objectKey(record, collection), index]));
      if (indexes.size !== rows.length) throw unavailable(`duplicate native ${name} identities`);
      for (const [id, policy] of Object.entries(policies)) {
        if (!indexes.has(id)) throw unavailable(`authored ${name} object ${id} has no native replacement`);
        const index = indexes.get(id);
        if (name === "miningRocks" && Object.hasOwn(policy, "quantity") && rows[index].quantityProvenance === "exact_dunRadius")
          throw unavailable(`authored quantity cannot replace native radius quantity for ${id}`);
        rows[index] = merge(rows[index], policy);
      }
    }
    result.metadataOnly = false;
    if (policySha256(result) !== template.nativePirateBinding.policySha256) throw unavailable("retained policy digest differs");
    return result;
  } catch (cause) {
    if (cause.code === "CONTENT_PACK_GENERATED_PIRATE_UNAVAILABLE") throw cause;
    throw unavailable(cause.message);
  }
}

module.exports = { CAPABILITY, POLICY_VERSION, policySha256, projectPiratePolicy, projectPirateAuthoring, validatePirateBinding, resolvePirateBinding };
