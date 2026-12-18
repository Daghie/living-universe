"use strict";

const path = require("path");

const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const { buildFitGraphFromContext, readModuleAttributeMap } = require(path.join(__dirname, "../../services/dogma/evaluator/fitGraph"));
const {
  buildEffectiveItemAttributeMap,
  isStructureDogmaHost,
} = fitting;
const {
  buildNpcEffectiveModuleItem,
} = require(path.join(__dirname, "../npc/npcCapabilityResolver"));

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function getModuleGraphFittedItems(moduleItem, chargeItem, fittedItems, activeModuleContexts) {
  const moduleID = toInt(moduleItem.itemID, 0);
  const replacements = new Map([[moduleID, moduleItem]]);
  if (chargeItem) {
    replacements.set(toInt(chargeItem.itemID, 0), { ...chargeItem, flagID: moduleItem.flagID });
  }
  // The live rack supplies module rows. A running module's script can modify
  // what it projects, so the graph also needs its charge from the live context.
  for (const context of Array.isArray(activeModuleContexts) ? activeModuleContexts : []) {
    const activeModule = context?.moduleItem;
    const loadedCharge = context?.chargeItem;
    if (!loadedCharge || !activeModule || toInt(activeModule.itemID, 0) === moduleID) {
      continue;
    }
    replacements.set(toInt(loadedCharge.itemID, 0), {
      ...loadedCharge,
      flagID: activeModule.flagID,
    });
  }
  const items = (Array.isArray(fittedItems) ? fittedItems : [])
    .filter(Boolean)
    .map((item) => replacements.get(toInt(item.itemID, 0)) || buildNpcEffectiveModuleItem(item));
  const presentIDs = new Set(items.map((item) => toInt(item.itemID, 0)));
  for (const [itemID, item] of replacements) {
    if (!presentIDs.has(itemID)) {
      items.push(item);
    }
  }
  return items;
}

// The module's attributes read from the Dogma graph for the fit
// (dogma/evaluator/fitGraph.js), with the same inputs and the same attribute
// set as buildLiveModuleAttributeMap: a running module's activation effects and
// an overloaded module's overload effects start on every item they reach, the
// caller's ship entries are literal modifiers on the ship and its direct
// entries literal modifiers on the module.
function buildLiveModuleAttributeMap(
  shipItem,
  moduleItem,
  chargeItem,
  skillMap,
  fittedItems,
  activeModuleContexts,
  options = {},
) {
  if (!shipItem || !moduleItem) {
    return null;
  }
  const effectiveModuleItem = buildNpcEffectiveModuleItem(moduleItem);
  const moduleID = effectiveModuleItem.itemID;
  // The caller's fit, with the module (and the caller's charge, the module's
  // wherever its record says it sits) in their places, so every module map of
  // one pass sees the same items in the same order.
  const items = getModuleGraphFittedItems(
    effectiveModuleItem, chargeItem, fittedItems, activeModuleContexts,
  );
  const isStructureHost = isStructureDogmaHost(shipItem);
  const locationSources = Array.isArray(options.additionalLocationModifierSources)
    ? options.additionalLocationModifierSources
    : [];
  const shipEntries = !isStructureHost && Array.isArray(options.additionalShipModifierEntries)
    ? options.additionalShipModifierEntries
    : [];
  const directEntries = Array.isArray(options.additionalDirectModifierEntries)
    ? options.additionalDirectModifierEntries
    : [];
  const resolvedSkillMap = skillMap instanceof Map ? skillMap : new Map();
  const moduleStates = new Map();
  for (const activeContext of Array.isArray(activeModuleContexts) ? activeModuleContexts : []) {
    const activeModule = activeContext && activeContext.moduleItem;
    const effectRecord = activeContext && activeContext.effectRecord;
    if (!activeModule || !effectRecord) {
      continue;
    }
    const overloaded = Number(effectRecord.effectCategoryID ?? effectRecord.effectCategory) === 5 ||
      Boolean(activeContext.effectState && activeContext.effectState.isOverload);
    const current = moduleStates.get(activeModule.itemID);
    moduleStates.set(activeModule.itemID, overloaded || current === "overload" ? "overload" : "active");
  }
  const buildGraph = (states) => buildFitGraphFromContext(fitting.resolveFitEvaluationContext(0, shipItem, {
    fittedItems: items,
    skillMap: resolvedSkillMap,
    includeActiveImplantModifiers: false,
    additionalLocationModifierSources: locationSources,
    ...(Array.isArray(options.hiddenModifierItems) ? { hiddenModifierItems: options.hiddenModifierItems } : {}),
  }), {
    rawHullBonusesWithoutSkills: true,
    requiredItemIDs: new Set([moduleID, ...(chargeItem ? [chargeItem.itemID] : [])]),
    additionalLocationModifierSources: locationSources,
    moduleStates: states,
    additionalAttributeModifierEntries: shipEntries,
    itemModifierEntries: new Map([[moduleID, directEntries]]),
    ...(options.baseAttributeOverrides
      ? { itemAttributeOverrides: new Map([[moduleID, options.baseAttributeOverrides]]) }
      : {}),
  }).graph;
  // Within one pass (options.evaluationContext) the module maps share one
  // graph for the same fit and sources; each map sets the module states it
  // needs (the graph restarts only those modules' effects). A map with its own
  // direct entries or base values builds its own.
  let graph = null;
  const evaluationContext = options.evaluationContext;
  if (evaluationContext && typeof evaluationContext === "object" && directEntries.length === 0 &&
    !options.baseAttributeOverrides) {
    if (!(evaluationContext.graphsBySkillMap instanceof WeakMap)) {
      evaluationContext.graphsBySkillMap = new WeakMap();
    }
    let graphs = evaluationContext.graphsBySkillMap.get(resolvedSkillMap);
    if (!graphs) {
      graphs = new Map();
      evaluationContext.graphsBySkillMap.set(resolvedSkillMap, graphs);
    }
    const signature = JSON.stringify([
      shipItem.itemID,
      toInt(shipItem.typeID, 0),
      items.map((item) => [item.itemID, toInt(item.typeID, 0), toInt(item.flagID, 0),
        fitting.isEffectivelyOnlineModule(item)]),
      locationSources.map((source) => source && [source.sourceKind, source.sourceTypeID,
        source.stackingPenalized === true, source.sourceAttributes,
        (Array.isArray(source.sourceEffects) ? source.sourceEffects : []).map((effect) => effect && effect.effectID)]),
      shipEntries,
      Array.isArray(options.hiddenModifierItems)
        ? options.hiddenModifierItems.map((item) => item && [item.itemID, item.typeID])
        : null,
    ]);
    graph = graphs.get(signature) || null;
    if (!graph) {
      graph = buildGraph(new Map());
      graphs.set(signature, graph);
    }
    for (const item of items) {
      if (Number(item && item.categoryID) === 8 || !graph.items.has(item.itemID)) {
        continue;
      }
      const restingState = fitting.isEffectivelyOnlineModule(item) ? "online" : "offline";
      graph.setItemState(item.itemID, moduleStates.get(item.itemID) || restingState);
    }
  } else {
    graph = buildGraph(moduleStates);
  }
  const attributes = buildEffectiveItemAttributeMap(effectiveModuleItem, chargeItem);
  if (options.baseAttributeOverrides) {
    Object.assign(attributes, options.baseAttributeOverrides);
  }
  return readModuleAttributeMap(graph, moduleID, attributes);
}

module.exports = {
  buildLiveModuleAttributeMap,
  getModuleGraphFittedItems,
};
