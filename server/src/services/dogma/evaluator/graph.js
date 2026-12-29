"use strict";

// A Dogma attribute graph that follows the client's own Dogma, built beside the
// current collectors (doc/FITTING_EVALUATOR_DESIGN.md, phase 7, G0). Nothing
// reads it yet: each current entry point moves onto it only after a
// differential against its present output.
//
// Client sources (tools/ClientCodeGrabber/Latest, build 3396210):
//   dogma/const.py                          operator IDs, precedence, nurfable
//                                           operators, unnerfed categories
//   dogma/attributes/attribute.py           Attribute.Update: caps on the base
//                                           and the result, integer categories,
//                                           2-decimal cpu/power rounding
//   dogma/attributes/stackingNurfedAttribute.py  per-operator stacking penalty
//   eve/common/script/dogma/baseDogmaLocation.py  Add*ModifierWithSource:
//                                           which items each modifier function
//                                           reaches
//   dogma/items/slimDogmaItem.py            _PickUpInitialModifiersFrom*: an
//                                           attribute created later picks up the
//                                           location's and owner's stored
//                                           modifiers, so a location modifier
//                                           reaches a matching item whether or
//                                           not its type declares the attribute
//
// Items are plain records. A modifier is an edge from a source item's
// attribute to a target item's attribute; a value is worked out on demand from
// the target's base value and its incoming edges, and kept until the graph is
// rebuilt.

const {
  DOGMA_OPERATION,
} = require("./operations");
const {
  STACKING_DENOMINATORS,
} = require("./arithmetic");

// dogma/const.py dgmOperatorPrecedence.
const OPERATOR_PRECEDENCE = Object.freeze([
  DOGMA_OPERATION.PRE_ASSIGNMENT,
  DOGMA_OPERATION.PRE_MUL,
  DOGMA_OPERATION.PRE_DIV,
  DOGMA_OPERATION.MOD_ADD,
  DOGMA_OPERATION.MOD_SUB,
  DOGMA_OPERATION.POST_MUL,
  DOGMA_OPERATION.POST_DIV,
  DOGMA_OPERATION.POST_PERCENT,
  DOGMA_OPERATION.POST_PERCENT_UNNERFED,
  DOGMA_OPERATION.POST_ASSIGNMENT,
]);

// dogma/const.py dgmNurfableOperations.
const NURFABLE_OPERATIONS = new Set([
  DOGMA_OPERATION.PRE_MUL,
  DOGMA_OPERATION.POST_MUL,
  DOGMA_OPERATION.POST_PERCENT,
  DOGMA_OPERATION.PRE_DIV,
  DOGMA_OPERATION.POST_DIV,
]);

// dogma/const.py dgmUnnerfedCategories: skill, implant, ship, charge, subsystem.
const UNNERFED_CATEGORY_IDS = new Set([16, 20, 6, 8, 32]);

// dogma/const.py dgmOperators.
const OPERATORS = Object.freeze({
  [DOGMA_OPERATION.PRE_ASSIGNMENT]: (value, operand) => operand,
  [DOGMA_OPERATION.POST_ASSIGNMENT]: (value, operand) => operand,
  [DOGMA_OPERATION.PRE_MUL]: (value, operand) => value * operand,
  [DOGMA_OPERATION.POST_MUL]: (value, operand) => value * operand,
  [DOGMA_OPERATION.PRE_DIV]: (value, operand) => value / operand,
  [DOGMA_OPERATION.POST_DIV]: (value, operand) => value / operand,
  [DOGMA_OPERATION.MOD_ADD]: (value, operand) => value + operand,
  [DOGMA_OPERATION.MOD_SUB]: (value, operand) => value - operand,
  [DOGMA_OPERATION.POST_PERCENT]: (value, operand) => value * (100 + operand) / 100,
  [DOGMA_OPERATION.POST_PERCENT_UNNERFED]: (value, operand) => value * (100 + operand) / 100,
});

// Attribute.Update rounds these to 2 decimals: cpuLoad, powerLoad,
// powerOutput, cpuOutput, cpu, power.
const HUNDREDTHS_ATTRIBUTE_IDS = new Set([49, 15, 11, 48, 50, 30]);
const INTEGER_DATA_TYPES = new Set([10, 11, 12]);
const ATTRIBUTE_SKILL_LEVEL = 280;
// Required skill attributes, in the client's order (requiredSkill1-6).
const REQUIRED_SKILL_ATTRIBUTE_IDS = Object.freeze([182, 183, 184, 1285, 1289, 1290]);

// Effect categories (dogma/const.py): 0 passive, 1 activation, 4 online,
// 5 overload. An effect starts with the module state that reaches it.
const EFFECT_CATEGORY_PASSIVE = 0;
const EFFECT_CATEGORY_ACTIVATION = 1;
const EFFECT_CATEGORY_ONLINE = 4;
const EFFECT_CATEGORY_OVERLOAD = 5;
const EFFECT_CATEGORY_DUNGEON = 6;
const EFFECT_CATEGORY_SYSTEM = 7;
const EFFECT_ONLINE = 16;
const STATE_RANK = Object.freeze({ offline: 0, online: 1, active: 2, overload: 3 });

const LOCATION_FUNCS = new Set([
  "LocationModifier",
  "LocationGroupModifier",
  "LocationRequiredSkillModifier",
]);

// Python 2 round(x, 2): half away from zero, on the binary value.
function roundHundredths(value) {
  const sign = value < 0 ? -1 : 1;
  return sign * Number(Math.abs(value).toFixed(2));
}

// stackingNurfedAttribute.py: each penalized modifier becomes op(1, value);
// those below 1 and those above 1 are ranked strongest first, separately, and
// the k-th in each rank counts with weight 1 / exp((k / 2.67)^2).
function stackedFactor(operation, operands) {
  const operator = OPERATORS[operation];
  const factors = operands.map((operand) => operator(1, operand)).sort((a, b) => a - b);
  let split = factors.findIndex((factor) => factor > 1);
  if (split < 0) split = factors.length;
  const below = factors.slice(0, split);
  const above = factors.slice(split).reverse();
  let product = 1;
  for (const rank of [below, above]) {
    rank.forEach((factor, index) => {
      const denominator = STACKING_DENOMINATORS[index];
      if (denominator) product *= (factor - 1) / denominator + 1;
    });
  }
  return product;
}

function createDogmaGraph(staticData) {
  if (!staticData) throw new Error("createDogmaGraph needs static data");
  const items = new Map();
  const incoming = new Map(); // `${itemID}:${attributeID}` -> [{ operation, source }]
  const modifiedByItem = new Map(); // itemID -> Set of attributeIDs with edges
  const values = new Map();
  const evaluating = new Set();
  const literals = [];

  // An item may carry its own attribute values (an environment source built
  // from a system, a mutated item) over its type's.
  // Kept per item: an item's type and own values do not change once added.
  const typeAttributeCache = new WeakMap();
  function typeAttributes(item) {
    let attributes = typeAttributeCache.get(item);
    if (!attributes) {
      const base = staticData.getTypeAttributes(item.typeID) || {};
      attributes = item.attributes ? { ...base, ...item.attributes } : base;
      typeAttributeCache.set(item, attributes);
    }
    return attributes;
  }

  function itemEffects(item) {
    return Array.isArray(item.effects) ? item.effects : staticData.getTypeEffects(item.typeID) || [];
  }

  const requiredSkillCache = new WeakMap();
  function requiredSkills(item) {
    let skills = requiredSkillCache.get(item);
    if (!skills) {
      skills = requiredSkillTypeIDs(item);
      requiredSkillCache.set(item, skills);
    }
    return skills;
  }

  function requiredSkillTypeIDs(item) {
    const attributes = typeAttributes(item);
    return REQUIRED_SKILL_ATTRIBUTE_IDS
      .map((id) => Number(attributes[id]))
      .filter((skillTypeID) => Number.isInteger(skillTypeID) && skillTypeID > 0);
  }

  function addItem(record) {
    const info = staticData.getTypeInfo(record.typeID) || {};
    const item = {
      groupID: Number(info.groupID) || 0,
      categoryID: Number(info.categoryID) || 0,
      state: "online",
      ...record,
    };
    if (item.attributes) item.attributes = { ...item.attributes };
    if (!positions.has(item.itemID)) positions.set(item.itemID, positions.size);
    items.set(item.itemID, item);
    values.clear();
    index = null;
    return item;
  }

  // The host, the character and the items fitted to or owned by them, found
  // in one pass over the items and kept until the next addItem.
  let index = null;
  function itemIndex() {
    if (index) return index;
    index = { host: null, character: null, hostFitted: [], characterFitted: [], owned: [], bySkill: new Map() };
    for (const item of items.values()) {
      if (item.kind === "character") index.character = index.character || item;
      if ((item.kind === "ship" || item.kind === "structure") && !index.host) index.host = item;
      if (item.kind === "module" || item.kind === "charge") index.hostFitted.push(item);
      if (item.kind === "skill" || item.kind === "implant" || item.kind === "booster") index.characterFitted.push(item);
      if (item.kind === "charge" || item.kind === "drone" || item.kind === "fighter" || item.kind === "probe") index.owned.push(item);
    }
    return index;
  }

  // Every edge carries its place in a full build: its source item's position,
  // then the order the source started it. A target applies its edges in that
  // order, so restarting one item's effects (setItemState) gives the same
  // values, to the last bit, as building the graph again. Literal modifiers
  // come after every effect.
  const positions = new Map(); // itemID -> insertion position
  const edgesBySource = new Map(); // source itemID -> [{ key, edge }]
  let edgeOrder = null; // { position, next } while one item's effects start
  const LITERAL_POSITION = Number.MAX_SAFE_INTEGER;

  function before(left, right) {
    return left.order[0] < right.order[0] || (left.order[0] === right.order[0] && left.order[1] < right.order[1]);
  }

  function addEdge(target, attributeID, operation, source, order) {
    const key = `${target.itemID}:${attributeID}`;
    if (!incoming.has(key)) {
      incoming.set(key, []);
      if (!modifiedByItem.has(target.itemID)) modifiedByItem.set(target.itemID, new Set());
      modifiedByItem.get(target.itemID).add(attributeID);
    }
    const edge = { operation, source, targetID: target.itemID, order: order || [edgeOrder.position, edgeOrder.next++] };
    const list = incoming.get(key);
    let index = list.length;
    while (index > 0 && before(edge, list[index - 1])) index -= 1;
    list.splice(index, 0, edge);
    const sourceID = source.item.itemID;
    if (!edgesBySource.has(sourceID)) edgesBySource.set(sourceID, []);
    edgesBySource.get(sourceID).push({ key, edge });
  }

  // A modifier whose value is already worked out elsewhere: an aggregated
  // dbuff, or a hostile or assistance effect already scaled for range. The
  // source acts as an item of the given category for stacking.
  let literalID = 0;
  function addLiteralModifier(targetItemID, attributeID, operation, value, options = {}) {
    const target = items.get(targetItemID);
    if (!target) return;
    const source = {
      item: { itemID: `literal:${literalID++}`, kind: "literal", categoryID: options.penalized === false ? 16 : 0 },
      literal: Number(value),
    };
    const order = [LITERAL_POSITION, literals.length];
    addEdge(target, Number(attributeID), Number(operation), source, order);
    literals.push({ target, attributeID: Number(attributeID), operation: Number(operation), source, order });
    values.clear();
  }

  function characterItem() {
    return itemIndex().character;
  }

  function hostItem() {
    return itemIndex().host;
  }

  // The modifier's domain, seen from the item whose effect it is
  // (baseEffectCompiler's itemID / shipID / charID / otherID / structureID).
  function resolveDomain(sourceItem, domain) {
    switch (domain) {
      case "itemID": return sourceItem;
      case "shipID": return hostItem();
      case "structureID": {
        const host = hostItem();
        return host && host.kind === "structure" ? host : null;
      }
      case "charID": return characterItem();
      case "otherID": {
        const otherID = sourceItem.kind === "charge" ? sourceItem.moduleID : sourceItem.chargeID;
        return otherID ? items.get(otherID) || null : null;
      }
      default: return null; // targetID and others need the incoming layer (G3)
    }
  }

  // IterFittedItems: the items fitted to a location. The host's fitted items
  // are its modules, rigs, subsystems and loaded charges; the character's are
  // its skills and implants.
  function fittedItems(location) {
    const { hostFitted, characterFitted } = itemIndex();
    if (location.kind === "character") return characterFitted;
    return location.kind === "module" || location.kind === "charge"
      ? hostFitted.filter((item) => item !== location)
      : hostFitted;
  }

  // characterDogmaItem.py GetOwnedItemsToModify: the owned items whose class
  // says IsOwnerModifiable. Charges (in a piloted location), drones, fighters
  // and probes do; fitted modules use slimDogmaItem's False.
  // The fitted items of a location that require a skill (the targets of a
  // LocationRequiredSkillModifier), indexed once per location list.
  function fittedItemsRequiring(location, skillTypeID) {
    const list = fittedItems(location);
    const cache = itemIndex().bySkill;
    let bySkill = cache.get(list);
    if (!bySkill) {
      bySkill = new Map();
      for (const item of list) {
        for (const required of new Set(requiredSkills(item))) {
          if (!bySkill.has(required)) bySkill.set(required, []);
          bySkill.get(required).push(item);
        }
      }
      cache.set(list, bySkill);
    }
    return bySkill.get(skillTypeID) || [];
  }

  function ownedItems() {
    return itemIndex().owned;
  }

  function effectRunsInState(effect, item) {
    const category = Number(effect.effectCategoryID ?? effect.effectCategory ?? 0);
    const rank = STATE_RANK[item.state] ?? STATE_RANK.online;
    // The online effect (16) is what being online means (moduleDogmaItem.py
    // IsOnline: effectOnline in activeEffects), whatever category the SDE files.
    if (Number(effect.effectID) === EFFECT_ONLINE) return rank >= STATE_RANK.online;
    // A booster's side effects (effects with a fitting usage chance) run only
    // when rolled; the server decides and the booster carries the list.
    if (item.kind === "booster" && Number(effect.fittingUsageChanceAttributeID) > 0) {
      return Array.isArray(item.sideEffectIDs) && item.sideEffectIDs.map(Number).includes(Number(effect.effectID));
    }
    if (category === EFFECT_CATEGORY_PASSIVE) return true;
    if (category === EFFECT_CATEGORY_ONLINE) {
      // An effect with a cycle time and a capacitor cost is paid for per activation
      // (warpCoreStabilizerActive, 8121), so being online does not start it.
      const paidPerActivation = Number(effect.durationAttributeID) > 0 &&
        Number(effect.dischargeAttributeID) > 0;
      return rank >= (paidPerActivation ? STATE_RANK.active : STATE_RANK.online);
    }
    if (category === EFFECT_CATEGORY_ACTIVATION) return rank >= STATE_RANK.active;
    if (category === EFFECT_CATEGORY_OVERLOAD) return rank >= STATE_RANK.overload;
    // dogma/const.py dgmEffSystem (7) and dgmEffDungeon (6): an environment's
    // effects, started by the system or site it belongs to.
    if (category === EFFECT_CATEGORY_SYSTEM || category === EFFECT_CATEGORY_DUNGEON) return item.kind === "environment";
    return false;
  }

  // A running module's self-modifying effect the caller starts outright, when
  // its effects on the ship arrive as literal modifiers: only its rows on the
  // item itself run here, so nothing reaches the ship twice.
  function isStartedSelfEffect(item, effect) {
    return Array.isArray(item.startedSelfEffectIDs) &&
      item.startedSelfEffectIDs.map(Number).includes(Number(effect.effectID));
  }

  // A target may answer a location group match with another group for one
  // kind of source (groupIDBySourceKind: an NPC hull firing as its own
  // weapon is its weapon family's turret group to Abyssal weather).
  function targetGroupID(target, sourceItem) {
    const aliases = target.groupIDBySourceKind;
    const alias = aliases && sourceItem.sourceKind ? aliases[sourceItem.sourceKind] : undefined;
    return alias !== undefined ? Number(alias) : target.groupID;
  }

  function startEffect(sourceItem, effect, options = {}) {
    for (const modifier of effect.modifierInfo || []) {
      if (options.selfOnly && modifier.domain !== "itemID") continue;
      const operation = Number(modifier.operation);
      if (!Object.prototype.hasOwnProperty.call(OPERATORS, operation)) continue;
      const attributeID = Number(modifier.modifiedAttributeID);
      const source = { item: sourceItem, attributeID: Number(modifier.modifyingAttributeID) };
      const domainItem = resolveDomain(sourceItem, modifier.domain);
      if (!domainItem) continue;
      const func = String(modifier.func || "");
      // A migrated Python effect requires the effect's own item type.
      const skillTypeID = modifier.skillTypeID === "self" ? sourceItem.typeID : Number(modifier.skillTypeID);
      if (func === "ItemModifier") {
        // An item that skips its rows on the host (skipsHostRows) still reaches
        // every other item.
        if (sourceItem.skipsHostRows && domainItem === hostItem()) continue;
        addEdge(domainItem, attributeID, operation, source);
      } else if (func === "LocationRequiredSkillModifier") {
        for (const target of fittedItemsRequiring(domainItem, skillTypeID)) {
          addEdge(target, attributeID, operation, source);
        }
      } else if (LOCATION_FUNCS.has(func)) {
        // A row naming a group reaches only that group's items. SDE rows name
        // one only on LocationGroupModifier; EveJS-built sources (Abyssal
        // weather's turret range rows) name one on LocationModifier too.
        const groupID = func === "LocationGroupModifier" || modifier.groupID !== undefined
          ? Number(modifier.groupID)
          : null;
        for (const target of fittedItems(domainItem)) {
          if (groupID !== null && targetGroupID(target, sourceItem) !== groupID) continue;
          addEdge(target, attributeID, operation, source);
        }
      } else if (func === "OwnerRequiredSkillModifier") {
        for (const target of ownedItems()) {
          if (!requiredSkills(target).includes(skillTypeID)) continue;
          addEdge(target, attributeID, operation, source);
        }
      }
    }
  }

  function startItemEffects(item) {
    edgeOrder = { position: positions.get(item.itemID), next: 0 };
    for (const effect of itemEffects(item)) {
      if (effectRunsInState(effect, item)) {
        startEffect(item, effect);
      } else if (isStartedSelfEffect(item, effect)) {
        startEffect(item, effect, { selfOnly: true });
      }
    }
    edgeOrder = null;
  }

  // Start every effect each item's state reaches. Call once all items are in.
  function startEffects() {
    incoming.clear();
    modifiedByItem.clear();
    edgesBySource.clear();
    values.clear();
    for (const literal of literals) {
      addEdge(literal.target, literal.attributeID, literal.operation, literal.source, literal.order);
    }
    for (const item of items.values()) startItemEffects(item);
  }

  // Change one item's state (a module starting, stopping or overloading) and
  // restart only its effects, as if the graph were built again with it.
  function setItemState(itemID, state) {
    const item = items.get(itemID);
    if (!item || item.state === state) return;
    for (const { key, edge } of edgesBySource.get(itemID) || []) {
      const list = incoming.get(key);
      const index = list ? list.indexOf(edge) : -1;
      if (index >= 0) list.splice(index, 1);
      if (list && list.length === 0) {
        incoming.delete(key);
        const attributeID = Number(key.slice(key.lastIndexOf(":") + 1));
        const targetID = edge.targetID;
        if (modifiedByItem.has(targetID)) modifiedByItem.get(targetID).delete(attributeID);
      }
    }
    edgesBySource.delete(itemID);
    item.state = state;
    startItemEffects(item);
    values.clear();
  }

  function baseValue(item, attributeID) {
    if (attributeID === ATTRIBUTE_SKILL_LEVEL && item.kind === "skill") {
      return Number(item.skillLevel) || 0;
    }
    // An item whose base values are another item's values (baseFrom: an NPC
    // hull firing as its own weapon starts from the hull's).
    if (item.baseFrom !== undefined && items.has(item.baseFrom)) {
      return getValue(item.baseFrom, attributeID);
    }
    const declared = typeAttributes(item)[attributeID];
    if (declared !== undefined) return Number(declared);
    const definition = staticData.getAttributeDefinition(attributeID) || {};
    return Number(definition.defaultValue) || 0;
  }

  function isPenalized(definition, operation, sourceItem) {
    if (definition.stackable !== false) return false;
    if (!NURFABLE_OPERATIONS.has(operation)) return false;
    return !UNNERFED_CATEGORY_IDS.has(sourceItem.categoryID);
  }

  function getValue(itemID, attributeID) {
    const item = items.get(itemID);
    if (!item) return undefined;
    const key = `${itemID}:${attributeID}`;
    if (values.has(key)) return values.get(key);
    const value = computeValue(item, attributeID, []);
    values.set(key, value);
    return value;
  }

  // One attribute's value with extra literal operands (an MWD's signature
  // bloom on a ship whose graph is built), after every other edge, as a literal
  // modifier would be; nothing is changed or kept.
  function getValueWith(itemID, attributeID, extraLiterals = []) {
    const item = items.get(itemID);
    if (!item) return undefined;
    const extraEdges = (Array.isArray(extraLiterals) ? extraLiterals : []).map((entry) => ({
      operation: Number(entry.operation),
      source: {
        item: { itemID: "literal:extra", kind: "literal", categoryID: entry.penalized === false ? 16 : 0 },
        literal: Number(entry.value),
      },
    }));
    return computeValue(item, Number(attributeID), extraEdges);
  }

  function computeValue(item, attributeID, extraEdges) {
    const itemID = item.itemID;
    const key = `${itemID}:${attributeID}`;
    if (evaluating.has(key)) {
      throw new Error(`Dogma graph cycle at item ${itemID} attribute ${attributeID}`);
    }
    evaluating.add(key);
    try {
      const definition = staticData.getAttributeDefinition(attributeID) || {};
      const capID = Number(definition.maxAttributeID) || 0;
      const cap = capID > 0 ? getValue(itemID, capID) : undefined;
      let value = baseValue(item, attributeID);
      if (cap !== undefined) value = Math.min(value, cap);

      const edges = extraEdges.length > 0 ? [...(incoming.get(key) || []), ...extraEdges] : (incoming.get(key) || []);
      for (const operation of OPERATOR_PRECEDENCE) {
        const operator = OPERATORS[operation];
        const penalized = [];
        for (const edge of edges) {
          if (edge.operation !== operation) continue;
          const operand = edge.source.literal !== undefined
            ? edge.source.literal
            : getValue(edge.source.item.itemID, edge.source.attributeID);
          if (operand === undefined) continue;
          if (isPenalized(definition, operation, edge.source.item)) {
            penalized.push(operand);
          } else {
            value = operator(value, operand);
          }
        }
        if (penalized.length > 0) value *= stackedFactor(operation, penalized);
      }

      if (cap !== undefined) value = Math.min(value, cap);
      if (INTEGER_DATA_TYPES.has(Number(definition.dataType))) value = Math.trunc(value);
      if (HUNDREDTHS_ATTRIBUTE_IDS.has(attributeID)) value = roundHundredths(value);
      return value;
    } finally {
      evaluating.delete(key);
    }
  }

  // Every attribute the item declares, plus every attribute a modifier reaches.
  function getAttributes(itemID) {
    const item = items.get(itemID);
    if (!item) return null;
    const ids = new Set(Object.keys(typeAttributes(item)).map(Number));
    for (const attributeID of modifiedByItem.get(itemID) || []) ids.add(Number(attributeID));
    const result = {};
    for (const attributeID of ids) result[attributeID] = getValue(itemID, attributeID);
    return result;
  }

  // Whether anything modifies the attribute (an unmodified value is the
  // item's own base, passed through as it is).
  function hasModifiers(itemID, attributeID) {
    return (incoming.get(`${itemID}:${attributeID}`) || []).length > 0;
  }

  // Provenance: every edge into one attribute, with its source and value.
  function explain(itemID, attributeID) {
    return (incoming.get(`${itemID}:${attributeID}`) || []).map((edge) => ({
      operation: edge.operation,
      sourceItemID: edge.source.item.itemID,
      sourceTypeID: edge.source.item.typeID,
      sourceKind: edge.source.item.kind,
      sourceCategoryID: edge.source.item.categoryID,
      sourceAttributeID: edge.source.attributeID,
      value: edge.source.literal !== undefined ? edge.source.literal : getValue(edge.source.item.itemID, edge.source.attributeID),
    }));
  }

  return { addItem, addLiteralModifier, startEffects, setItemState, getValue, getValueWith, getAttributes, hasModifiers, explain, items };
}

module.exports = {
  OPERATOR_PRECEDENCE,
  NURFABLE_OPERATIONS,
  UNNERFED_CATEGORY_IDS,
  createDogmaGraph,
  _testing: { stackedFactor, roundHundredths },
};
