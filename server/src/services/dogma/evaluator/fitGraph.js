"use strict";

// Builds a Dogma graph for one fit from the same inputs the current fit
// evaluation takes (liveFittingState.resolveFitEvaluationContext), so the two
// can be compared value by value and the current entry points can move onto
// the graph one at a time (doc/FITTING_EVALUATOR_DESIGN.md, phase 7, G5).

const path = require("path");
const { createDogmaGraph } = require("./graph");
const { getRuntimeDogmaStaticData } = require("./staticData");
const fitting = require(path.join(__dirname, "../../fitting/liveFittingState"));
const { getHullBonusSkillTypeIDs } = require(path.join(__dirname, "../../fitting/hullBonusSkillAuthority"));
const implantRuntime = require(path.join(__dirname, "../implants/activeImplantModifiers"));
const { normalizeDogmaFloat } = require(path.join(__dirname, "../../_shared/floatPrecision"));

const CHARACTER_TYPE_ID = 1373;
const CHARGE_CATEGORY_ID = 8;
const ATTRIBUTE_PILOT_SECURITY_STATUS = 2610;
const ATTRIBUTE_SECURITY_MODIFIER = 2358;

let scalerSkillTypeIDs = null;
function getScalerSkillTypeIDs() {
  if (!scalerSkillTypeIDs) {
    scalerSkillTypeIDs = new Set();
    for (const [, rows] of fitting.getSkillLevelShipBonusScalerIndex()) {
      for (const row of rows) scalerSkillTypeIDs.add(row.skillTypeID);
    }
  }
  return scalerSkillTypeIDs;
}

function skillLevel(record) {
  return Math.max(0, Math.trunc(Number(
    record && (record.effectiveSkillLevel ?? record.trainedSkillLevel ?? record.skillLevel),
  ) || 0));
}

// The attributes an item carries beyond its type's: rolled dynamic attributes
// and GM overrides, as the current path reads them.
function itemOwnAttributes(item) {
  const own = fitting.buildEffectiveItemAttributeMap(item) || {};
  return Object.keys(own).length > 0 ? own : null;
}

// options: the options buildShipResourceState takes (fittedItems, skillMap,
// hiddenModifierItems, includeActiveImplantModifiers,
// additionalLocationModifierSources, additionalAttributeModifierEntries,
// baseAttributeOverrides), plus character (a character record) and
// pilotSecurityStatus.
function buildFitGraph(charID, shipItem, options = {}) {
  return buildFitGraphFromContext(fitting.resolveFitEvaluationContext(charID, shipItem, options), options);
}

function buildFitGraphFromContext(context, options = {}) {
  // A running module whose own effect changes its attributes (the Assault
  // Damage Control) starts just those effects; its effects on the ship arrive
  // as additionalAttributeModifierEntries.
  const activeSelf = options.activeSelfModifierEffectsByItemID;
  const startedSelfEffectIDs = (item) => {
    const records = activeSelf instanceof Map ? activeSelf.get(item.itemID) || activeSelf.get(Number(item.itemID)) : null;
    return Array.isArray(records) && records.length > 0
      ? records.map((record) => Number(record && record.effectID)).filter(Boolean)
      : undefined;
  };
  const graph = createDogmaGraph(getRuntimeDogmaStaticData());
  const characterRecord = options.character || null;

  graph.addItem({
    itemID: "character",
    typeID: Number(characterRecord && characterRecord.typeID) || CHARACTER_TYPE_ID,
    kind: "character",
  });

  const hostAttributes = { ...context.baseAttributeOverrides };
  if (!context.isStructureHost && Number.isFinite(Number(options.pilotSecurityStatus))) {
    // The pilot's security status is the ship's attribute (TQ item info lists
    // 2610 on the pilot's ship, not on the character).
    hostAttributes[ATTRIBUTE_PILOT_SECURITY_STATUS] = Number(options.pilotSecurityStatus);
  }
  graph.addItem({
    itemID: context.shipID,
    typeID: context.shipTypeID,
    kind: context.isStructureHost ? "structure" : "ship",
    attributes: Object.keys(hostAttributes).length > 0 ? hostAttributes : undefined,
    // withoutHostEffects: the pilot alone, as if in no ship (the host's own
    // effects do not run).
    ...(options.withoutHostEffects === true ? { effects: [] } : {}),
  });

  // Only items that apply their Dogma from where they sit: fitted in a slot,
  // or a hidden modifier item; an item in cargo applies nothing.
  // The items a caller builds the map for (requiredItemIDs: the module and its
  // charge) are in the graph wherever their records say they sit.
  const required = options.requiredItemIDs instanceof Set ? options.requiredItemIDs : null;
  const inSlot = (item) => (required && required.has(item && item.itemID)) ||
    (Number(item && item.categoryID) === CHARGE_CATEGORY_ID
      ? fitting.isShipFittingFlag(item.flagID)
      : fitting.isFittedModuleItem(item));
  const items = [...context.dogmaFittedItems.filter(inSlot), ...context.hiddenModifierItems];
  const charges = items.filter((item) => Number(item && item.categoryID) === CHARGE_CATEGORY_ID);
  const modules = items.filter((item) => Number(item && item.categoryID) !== CHARGE_CATEGORY_ID);
  const chargeByFlag = new Map(charges.map((charge) => [Number(charge.flagID), charge]));
  const moduleByFlag = new Map();
  // A running or overloaded module (moduleStates: itemID -> "active" or
  // "overload") starts its activation or overload effects on every item they
  // reach, as the client's Dogma does.
  const moduleStates = options.moduleStates instanceof Map ? options.moduleStates : null;
  const attributeOverrides = options.itemAttributeOverrides instanceof Map ? options.itemAttributeOverrides : null;
  const withOverrides = (item, own) => {
    const overrides = attributeOverrides ? attributeOverrides.get(item.itemID) : null;
    return overrides ? { ...(own || {}), ...overrides } : own;
  };
  // An NPC hull's synthetic modules (syntheticHullWeapons: itemID ->
  // { effects, baseFromHost, groupIDBySourceKind }) are modules of the hull's
  // type that run only the effect they stand for (effects: a running siege's
  // npcBehaviorSiege; none for the hull firing as its own weapon, whose
  // effects are the hull's, already on the hull). The weapon starts from the
  // hull's values (baseFromHost) and receives the modifiers a fitted weapon
  // would.
  const syntheticHullWeapons = options.syntheticHullWeapons instanceof Map ? options.syntheticHullWeapons : null;
  for (const item of modules) {
    const charge = chargeByFlag.get(Number(item.flagID)) || null;
    const restingState = fitting.isEffectivelyOnlineModule(item) ? "online" : "offline";
    const synthetic = syntheticHullWeapons ? syntheticHullWeapons.get(item.itemID) : null;
    // A hull that fires as its own weapon under its own item ID (an empire sentry's one
    // targetAttack) is the hull item already in the graph: adding it again as a module
    // would replace the ship and make its base values come from itself.
    if (synthetic && Number(item.itemID) === Number(context.shipID)) continue;
    graph.addItem({
      itemID: item.itemID,
      typeID: item.typeID,
      kind: "module",
      state: (moduleStates && moduleStates.get(item.itemID)) || restingState,
      chargeID: charge ? charge.itemID : null,
      attributes: withOverrides(item, itemOwnAttributes(item)),
      startedSelfEffectIDs: startedSelfEffectIDs(item),
      ...(synthetic ? {
        effects: Array.isArray(synthetic.effects) ? synthetic.effects : [],
        ...(synthetic.baseFromHost === true ? { baseFrom: context.shipID } : {}),
        ...(synthetic.groupIDBySourceKind ? { groupIDBySourceKind: synthetic.groupIDBySourceKind } : {}),
      } : {}),
    });
    moduleByFlag.set(Number(item.flagID), item);
  }
  for (const charge of charges) {
    const module = moduleByFlag.get(Number(charge.flagID)) || null;
    graph.addItem({
      itemID: charge.itemID,
      typeID: charge.typeID,
      kind: "charge",
      moduleID: module ? module.itemID : null,
      attributes: itemOwnAttributes(charge),
    });
  }

  // The pilot's owned entities the caller reads (ownedItems: drones and
  // fighters): owner-required modifiers reach them, location modifiers on the
  // ship do not.
  for (const owned of Array.isArray(options.ownedItems) ? options.ownedItems : []) {
    if (!owned || !owned.item) continue;
    graph.addItem({
      itemID: owned.item.itemID,
      typeID: owned.item.typeID,
      kind: owned.kind === "fighter" ? "fighter" : "drone",
      attributes: itemOwnAttributes(owned.item),
    });
  }

  // Skills, with the pilot policy: a declared hull-bonus skill and every
  // skill that scales a hull attribute by its level count as level 0 when the
  // pilot lacks them (owner decision 2026-11-11: level 0 everywhere).
  for (const [skillTypeID, record] of context.skillMap) {
    graph.addItem({ itemID: `skill:${skillTypeID}`, typeID: Number(skillTypeID), kind: "skill", skillLevel: skillLevel(record) });
  }
  // The weapon and module paths treat an empty skill map as no pilot at all
  // (an NPC or synthetic hull), which keeps the hull's own raw bonus values
  // (rawHullBonusesWithoutSkills): those level-0 skills skip their rows on the
  // hull, and still reach the fitted items (a Strategic Cruiser's subsystem
  // bonuses scale by its subsystem skills at level 0, as before).
  const noPilot = options.rawHullBonusesWithoutSkills === true && context.skillMap.size === 0;
  if (!context.isStructureHost) {
    for (const skillTypeID of new Set([...getHullBonusSkillTypeIDs(context.shipTypeID), ...getScalerSkillTypeIDs()])) {
      if (!context.skillMap.has(skillTypeID)) {
        graph.addItem({ itemID: `skill:${skillTypeID}`, typeID: skillTypeID, kind: "skill", skillLevel: 0,
          ...(noPilot ? { skipsHostRows: true } : {}) });
      }
    }
  }

  // Implants and boosters, as the current path reads them for a pilot.
  const includeImplants = !context.isStructureHost && options.includeActiveImplantModifiers !== false &&
    (context.charID > 0 || characterRecord);
  if (includeImplants) {
    const owner = characterRecord || context.charID;
    implantRuntime.getActiveImplants(owner).forEach((implant, index) => graph.addItem({
      itemID: `implant:${index}`, typeID: Number(implant.typeID), kind: "implant",
    }));
    implantRuntime.getActiveBoosters(owner).forEach((booster, index) => graph.addItem({
      itemID: `booster:${index}`, typeID: Number(booster.typeID), kind: "booster",
      sideEffectIDs: Array.isArray(booster.sideEffectIDs) ? booster.sideEffectIDs : [],
    }));
  }

  // Location sources the caller adds (wormhole, Homefront, Abyssal and other
  // environments): each is an environment item, penalized with modules when
  // the source says so.
  if (!context.isStructureHost) {
    (Array.isArray(options.additionalLocationModifierSources) ? options.additionalLocationModifierSources : [])
      .forEach((source, index) => graph.addItem({
        itemID: `environment:${index}`, typeID: 0, kind: "environment",
        categoryID: source.stackingPenalized === true ? 2 : 6,
        ...(source.sourceKind ? { sourceKind: String(source.sourceKind) } : {}),
        attributes: source.sourceAttributes || {},
        effects: Array.isArray(source.sourceEffects) ? source.sourceEffects : [],
      }));
  }

  graph.startEffects();
  for (const entry of Array.isArray(options.additionalAttributeModifierEntries) ? options.additionalAttributeModifierEntries : []) {
    graph.addLiteralModifier(context.shipID, entry.modifiedAttributeID, entry.operation, entry.value,
      { penalized: entry.stackingPenalized === true });
  }
  // Entries already worked out for one item (itemModifierEntries: itemID ->
  // entries), such as a module's projected or assistance entries.
  if (options.itemModifierEntries instanceof Map) {
    for (const [itemID, entries] of options.itemModifierEntries) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        graph.addLiteralModifier(itemID, entry.modifiedAttributeID, entry.operation, entry.value,
          { penalized: entry.stackingPenalized === true });
      }
    }
  }
  return { graph, context, characterItemID: "character" };
}

// A module's attribute map read from the graph: the item's own attributes
// (attributes, as the caller built them) with every attribute a modifier
// reaches, a modified chain normalized once at its end.
function readModuleAttributeMap(graph, moduleID, attributes) {
  for (const attributeID of new Set([
    ...Object.keys(attributes),
    ...Object.keys(graph.getAttributes(moduleID) || {}),
  ])) {
    const numericAttributeID = Math.trunc(Number(attributeID)) || 0;
    const value = graph.getValue(moduleID, numericAttributeID);
    if (!Number.isFinite(value)) {
      continue;
    }
    // An unmodified value stays the item's own.
    if (!graph.hasModifiers(moduleID, numericAttributeID)) {
      continue;
    }
    // A structure rig's own rows scaled by securityModifier (2358) do not add
    // an attribute: EveJS keeps rig security scaling in the structure
    // services.
    if (!(attributeID in attributes) && graph.explain(moduleID, numericAttributeID).every((edge) => (
      edge.sourceItemID === moduleID && edge.sourceAttributeID === ATTRIBUTE_SECURITY_MODIFIER
    ))) {
      continue;
    }
    attributes[attributeID] = normalizeDogmaFloat(value);
  }
  return attributes;
}

module.exports = { buildFitGraph, buildFitGraphFromContext, readModuleAttributeMap };
