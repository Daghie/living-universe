"use strict";

const assert = require("node:assert/strict");
const { NATIVE_DUNGEON_FIELDS } = require("./setup-inputs");

function environmentFacts(dungeon, inputs, tables) {
  const catalog = {};
  const reference = id => {
    const definition = tables.environmentTemplateDefinitionsByID[id];
    assert.ok(definition, `Missing native environment template ${id}`);
    catalog[id] = structuredClone(definition);
    return { templateID: Number(id), hasDefinition: true, isSystemWide: Boolean(definition.isSystemWide),
      activationRadius: definition.activationRadius ?? null,
      modifierKeys: Object.keys(definition).filter(key => key !== "description").sort(), definition: structuredClone(definition) };
  };
  const type = inputs.typesByID.get(dungeon.entryTypeID);
  const group = type && inputs.groupsByID.get(type.groupID);
  // V24.02 fsdBuiltData/client/environmentTemplates.py CacheTemplates updates
  // the type cache first, then group mappings, then category mappings.
  const mapping = tables.environmentTemplateAnchorCategoryIDs[group?.categoryID]
    || tables.environmentTemplateAnchorGroupIDs[type?.groupID]
    || tables.environmentTemplateAnchorTypeIDs[dungeon.entryTypeID];
  const raw = tables.environmentTemplatesByDungeonID[dungeon.dungeonID ?? dungeon._key];
  if (!raw && !mapping) return null;
  const roomTemplates = Object.fromEntries(Object.entries(raw?.roomTemplates || {})
    .map(([id, values]) => [id, values.map(reference)]));
  const systemWideTemplates = (raw?.systemWideTemplates || []).map(reference);
  const dungeonWideTemplates = (raw?.dungeonWideTemplates || []).map(reference);
  const entryObjectEnvironmentMapping = mapping ? {
    baseEnvironment: Object.hasOwn(mapping, "baseEnvironment") ? reference(mapping.baseEnvironment) : null,
    overridesByMaterialSetID: Object.fromEntries(Object.entries(mapping.overrides || {}).map(([id, value]) => [id, reference(value)])),
  } : null;
  const definitions = Object.values(catalog);
  const has = key => definitions.some(value => value[key] && Object.keys(value[key]).length > 0);
  return { systemWideTemplates, dungeonWideTemplates, roomTemplates, resolvedTemplateCatalog: catalog,
    entryObjectEnvironmentMapping, templateIDCount: definitions.length, hasAudioTriggers: has("audioTriggers"),
    hasGraphicAttachments: has("graphicIDAttachments"), hasCameraAttachments: has("cameraAttachments") };
}

function nativeDungeonFacts(dungeon, inputs, tables) {
  const { localizedText, resolveObjectives } = require("../ClientDungeonCompiler/lib/dungeonCompiler");
  const id = dungeon.dungeonID ?? dungeon._key;
  assert.ok(Number.isSafeInteger(id) && id > 0, "Invalid native dungeon ID");
  const archetype = inputs.archetypesByID.get(dungeon.archetypeID);
  const objectives = resolveObjectives(dungeon, inputs);
  const { clientObjectives, ...objectiveMetadata } = objectives || {};
  const resources = {};
  const resourceHints = {};
  for (const [kind, table] of [["ore", "oreTypesByDungeonID"], ["gas", "gasTypesByDungeonID"], ["ice", "iceTypesByDungeonID"]]) {
    const value = tables[table][id] ?? [];
    assert.ok(Array.isArray(value) && value.every(typeID => Number.isSafeInteger(typeID) && typeID > 0),
      `Invalid native ${kind} resource types for dungeon ${id}`);
    resources[kind + "TypeIDs"] = [...value];
    resourceHints[kind + "TypesByDungeonIDAvailable"] = Object.hasOwn(tables[table], id);
  }
  return { resolvedName: localizedText(inputs, dungeon.dungeonNameID), archetypeID: dungeon.archetypeID ?? null,
    dungeonNameID: dungeon.dungeonNameID ?? null, descriptionID: dungeon.descriptionID ?? null,
    factionID: dungeon.factionID ?? null, difficulty: dungeon.difficulty ?? null,
    entryObjectTypeID: dungeon.entryTypeID ?? null, missionBriefingID: dungeon.missionBriefingID ?? null,
    objectivesID: dungeon.objectivesID ?? null, useDefaultSpaceMusic: Boolean(dungeon.useDefaultSpaceMusic),
    connections: structuredClone(dungeon.connections || []),
    archetype: archetype ? Object.fromEntries(["descriptionID", "contentTags", "location", "titleID"]
      .map(key => [key, structuredClone(archetype[key] ?? null)])) : null,
    clientObjectives: objectives ? structuredClone(clientObjectives) : null,
    objectiveMetadata: objectives ? objectiveMetadata : null,
    environmentTemplates: environmentFacts(dungeon, inputs, tables),
    resourceComposition: { ...resources, hasAnyResources: Object.values(resources).some(values => values.length > 0) }, resourceHints };
}

async function rebuildDungeonTemplateFacts(authority, sourceRoot) {
  // The setup caller chooses the client build before loading the compiler.
  const { loadDungeonInputs } = require("../ClientDungeonCompiler/lib/dungeonCompiler");
  const selected = Object.values(authority.templatesByID).filter(template => template.sourceDungeonID);
  const inputs = await loadDungeonInputs(sourceRoot, selected.map(template => template.sourceDungeonID));
  for (const template of selected) {
    const raw = inputs.dungeonsByID.get(template.sourceDungeonID);
    assert.ok(raw, `Missing selected native dungeon ${template.sourceDungeonID}`);
    const facts = nativeDungeonFacts(raw, inputs, authority.clientData.tables);
    Object.assign(template, facts);
    if (template.populationHints) {
      const { hasAnyResources: _has, ...resources } = facts.resourceComposition;
      template.populationHints.resources = structuredClone(resources);
    }
  }
  const indexes = { templateIDsByFamily: {}, templateIDsBySource: {}, templateIDsByArchetypeID: {}, templateIDsBySourceDungeonID: {} };
  const totals = {}, playable = {};
  for (const template of Object.values(authority.templatesByID)) {
    for (const [index, value] of [["templateIDsByFamily", template.siteFamily], ["templateIDsBySource", template.source],
      ["templateIDsByArchetypeID", template.archetypeID]]) {
      if (value != null) (indexes[index][value] ||= []).push(template.templateID);
    }
    if (template.sourceDungeonID) indexes.templateIDsBySourceDungeonID[template.sourceDungeonID] = template.templateID;
    const family = template.siteFamily || "unknown";
    totals[family] = (totals[family] || 0) + 1;
    if (!template.metadataOnly && template.populationHints) playable[family] = (playable[family] || 0) + 1;
  }
  for (const index of [indexes.templateIDsByFamily, indexes.templateIDsBySource, indexes.templateIDsByArchetypeID]) {
    for (const values of Object.values(index)) values.sort((a, b) => a.localeCompare(b));
  }
  authority.indexes = indexes;
  authority.coverage = { totalTemplatesByFamily: totals, spawnEnabledTemplatesByFamily: playable };
  authority.counts.templateCount = Object.keys(authority.templatesByID).length;
  authority.counts.sceneProfileCount = Object.values(authority.templatesByID).filter(template => template.siteSceneProfile).length;
  authority.counts.eveUniversitySiteFamilyCount = 0;
  authority.counts.resolvedClientTemplateNameCount = selected.filter(template => template.resolvedName).length;
  authority.source.clientTemplateFacts = { authority: "Matching installed client records", build: authority.clientData.build,
    templateCount: selected.length, fields: [...NATIVE_DUNGEON_FIELDS] };
  return authority;
}

module.exports = { environmentFacts, nativeDungeonFacts, rebuildDungeonTemplateFacts };
