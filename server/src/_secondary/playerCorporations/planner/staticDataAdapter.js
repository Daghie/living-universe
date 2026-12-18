"use strict";

// The planner's staticData interface over raw eve.js:
//   industryStaticData.getBlueprintDefinitionByProductTypeID(typeID)
//     (indexes manufacturing products only)
//   industryStaticData.listBlueprintDefinitions()
//   itemTypeRegistry.resolveItemByTypeID(typeID) -> { name, groupID, categoryID }
//
// The definition list is walked once, on first need, to build what raw has
// no index for: the invented (T2) blueprints (a T1 blueprint's
// activities.invention.products), reaction products (reaction formulas have
// productTypeID 0; their outputs are in activities.reaction.products), and
// blueprint type -> definition (corpStock reads job output per run from it),
// and invented blueprint -> the T1 blueprint whose invention makes it.
//
// Invention (step 3) reads the same numbers raw's industryRuntimeState does
// (D:\evet dfd2de555, computeInventionProbability and
// resolveDecryptorModifiers): base chance = the mean of the invention
// products' probability; each required skill adds level x 1/30 (1/40 for the
// encryption skills on type list 799); a decryptor (group 1304) multiplies
// the chance (attribute 1112) and adds ME (1113), TE (1114) and runs (1124)
// to the invented copy, which starts at ME 2 / TE 4.

const MINERAL_GROUP_ID = 18;
// Ice products (Heavy Water, Liquid Ozone, Strontium Clathrates, isotopes...):
// what ice reprocesses into. Read by the item registry's group name when it
// carries one, else by this group ID (SDE "Ice Product").
const ICE_PRODUCT_GROUP_ID = 423;
const ICE_PRODUCT_GROUP_NAME = "ice product";
const PLANETARY_CATEGORY_IDS = new Set([42, 43]);
const GAS_GROUP_IDS = new Set([711, 4168]);
const MOON_MATERIAL_GROUP_ID = 427;
// Moon ore (Ubiquitous, Common, Uncommon, Rare, Exceptional Moon Asteroids).
const MOON_ORE_GROUP_IDS = new Set([1884, 1920, 1921, 1922, 1923]);
const DATACORE_GROUP_ID = 333;
const DECRYPTOR_GROUP_ID = 1304;
// Finished goods: ship, module, charge, drone, implant (boosters), subsystem,
// fighter. One of these with no manufacturing blueprint only comes as loot.
const FINISHED_CATEGORY_IDS = new Set([6, 7, 8, 18, 20, 32, 87]);
const ATTRIBUTE_PROBABILITY_MULTIPLIER = 1112;
const ATTRIBUTE_ME_MODIFIER = 1113;
const ATTRIBUTE_TE_MODIFIER = 1114;
const ATTRIBUTE_RUNS_MODIFIER = 1124;
const INVENTION_SKILL_PER_LEVEL = 1 / 30;
const INVENTION_SKILL_PER_LEVEL_LOWER = 1 / 40;
// raw's LOWER_INVENTION_SKILL_PROBABILITY_TYPE_IDS (the encryption skills),
// used beside type list 799.
const LOWER_INVENTION_SKILL_TYPE_IDS = new Set([23087, 21790, 23121, 21791, 3408, 52308, 55025]);
const INVENTION_ME = 2;
const INVENTION_TE = 4;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function productsOf(activity) {
  return Array.isArray(activity && activity.products) ? activity.products : [];
}

function typeLines(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), quantity: toPositiveInt(entry && entry.quantity, 0) }))
    .filter((entry) => entry.typeID && entry.quantity)
    .sort((a, b) => a.typeID - b.typeID);
}

function skillLines(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), level: toPositiveInt(entry && entry.level, 0) }))
    .filter((entry) => entry.typeID);
}

function createStaticDataAdapter(deps = {}) {
  const { getBlueprintDefinitionByProductTypeID, listBlueprintDefinitions, resolveItemByTypeID } = deps;
  for (const [name, value] of Object.entries({ getBlueprintDefinitionByProductTypeID, listBlueprintDefinitions, resolveItemByTypeID })) {
    if (typeof value !== "function") throw new TypeError(`createStaticDataAdapter requires ${name}`);
  }
  // Optional: liveFittingState.getTypeDogmaAttributes(typeID) -> { [attributeID]: value }
  // and typeListAuthority.matchesTypeList({ typeID }, listID). Without the
  // first, decryptors are not known (invention plans without them).
  const getTypeDogmaAttributes = typeof deps.getTypeDogmaAttributes === "function" ? deps.getTypeDogmaAttributes : null;
  const matchesTypeList = typeof deps.matchesTypeList === "function" ? deps.matchesTypeList : null;
  const types = new Map();
  const decryptors = new Map();
  let indexes = null;

  function buildIndexes() {
    const invented = new Set();
    const reactionProducts = new Set();
    const byBlueprint = new Map();
    // invented blueprint type -> the T1 blueprint definition that invents it
    // (the lowest blueprint type when several do).
    const inventedFrom = new Map();
    for (const definition of listBlueprintDefinitions() || []) {
      if (!definition) continue;
      const blueprintTypeID = toPositiveInt(definition.blueprintTypeID, 0);
      if (blueprintTypeID) byBlueprint.set(blueprintTypeID, definition);
      const activities = definition.activities || {};
      for (const product of productsOf(activities.invention)) {
        const typeID = toPositiveInt(product && product.typeID, 0);
        if (!typeID) continue;
        invented.add(typeID);
        const known = inventedFrom.get(typeID);
        if (blueprintTypeID && (!known || blueprintTypeID < toPositiveInt(known.blueprintTypeID, 0))) inventedFrom.set(typeID, definition);
      }
      for (const product of productsOf(activities.reaction)) {
        const typeID = toPositiveInt(product && product.typeID, 0);
        if (typeID) reactionProducts.add(typeID);
      }
    }
    return { invented, reactionProducts, byBlueprint, inventedFrom };
  }

  function index() {
    if (!indexes) indexes = buildIndexes();
    return indexes;
  }

  function getType(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id) return null;
    if (types.has(id)) return types.get(id);
    const record = resolveItemByTypeID(id);
    const type = record
      ? Object.freeze({
        typeID: id,
        name: record.name ? String(record.name) : null,
        groupID: toPositiveInt(record.groupID, 0),
        categoryID: toPositiveInt(record.categoryID, 0),
        ...(record.groupName ? { groupName: String(record.groupName) } : {}),
      })
      : null;
    types.set(id, type);
    return type;
  }

  function getBlueprintForProduct(typeID) {
    const id = toPositiveInt(typeID, 0);
    return id ? getBlueprintDefinitionByProductTypeID(id) || null : null;
  }

  function isMineral(typeID) {
    const type = getType(typeID);
    return Boolean(type && type.groupID === MINERAL_GROUP_ID);
  }

  // Ice products are leaves like minerals: no blueprint makes them; the
  // corp gets them by reprocessing ice (ice and gas mining, step 3).
  function isIceProduct(typeID) {
    const type = getType(typeID);
    if (!type) return false;
    if (type.groupName) return type.groupName.trim().toLowerCase() === ICE_PRODUCT_GROUP_NAME;
    return type.groupID === ICE_PRODUCT_GROUP_ID;
  }

  // Gas (harvested clouds): out of scope for the planner (reactions), so
  // mined gas is surplus.
  function isGas(typeID) {
    const type = getType(typeID);
    return Boolean(type && GAS_GROUP_IDS.has(type.groupID));
  }

  // Moon ore, mined from moon belts; reprocessed into minerals and moon materials.
  function isMoonOre(typeID) {
    const type = getType(typeID);
    return Boolean(type && MOON_ORE_GROUP_IDS.has(type.groupID));
  }

  // What moon ore reprocesses into (and moon mining yields): surplus above the kept-back share sells like ore (corp selling v2, V-5).
  function isMoonMaterial(typeID) {
    const type = getType(typeID);
    return Boolean(type && type.groupID === MOON_MATERIAL_GROUP_ID);
  }

  function isInventedBlueprint(blueprintTypeID) {
    return index().invented.has(toPositiveInt(blueprintTypeID, 0));
  }

  // A planetary resource or commodity (P0 to P4): PI pilots make it (PI phase 3).
  function isPiGood(typeID) {
    const type = getType(toPositiveInt(typeID, 0));
    return Boolean(type && PLANETARY_CATEGORY_IDS.has(type.categoryID));
  }

  function outOfScopeReason(typeID) {
    const id = toPositiveInt(typeID, 0);
    const type = getType(id);
    if (type) {
      if (GAS_GROUP_IDS.has(type.groupID)) return "gas";
      if (type.groupID === MOON_MATERIAL_GROUP_ID) return "moon";
    }
    if (index().reactionProducts.has(id)) return "reaction";
    return null;
  }

  // Whether a type is a finished item no blueprint makes (named, faction,
  // officer modules and the like): the corp can only loot it.
  function isLootOnly(typeID) {
    const type = getType(typeID);
    if (!type || !FINISHED_CATEGORY_IDS.has(type.categoryID)) return false;
    const definition = getBlueprintForProduct(type.typeID);
    return !(definition && definition.activities && definition.activities.manufacturing);
  }

  function isDatacore(typeID) {
    const type = getType(typeID);
    return Boolean(type && type.groupID === DATACORE_GROUP_ID);
  }

  // How to invent a blueprint: { blueprintTypeID (the T1 blueprint),
  // productTypeID (the invented blueprint), product (the item it builds),
  // inventedFromProduct (the T1 blueprint's item),
  // time, materials [{ typeID, quantity per run }], skills, baseProbability,
  // runsPerCopy, copyLimit (the T1 blueprint's max runs per copy), copying:
  // { time, materials, skills } | null }, or null.
  function getInvention(inventedBlueprintTypeID) {
    const id = toPositiveInt(inventedBlueprintTypeID, 0);
    const definition = id ? index().inventedFrom.get(id) : null;
    const activity = definition && definition.activities && definition.activities.invention;
    if (!activity) return null;
    const products = productsOf(activity).filter((entry) => toPositiveInt(entry && entry.typeID, 0));
    const product = products.find((entry) => toPositiveInt(entry.typeID, 0) === id);
    if (!product) return null;
    // raw: the mean of every product's probability (1 when unset).
    const baseProbability = products.reduce((sum, entry) => {
      const value = Number(entry.probability);
      return sum + (Number.isFinite(value) ? value : 1);
    }, 0) / products.length;
    const invented = index().byBlueprint.get(id);
    const copying = definition.activities.copying || null;
    return {
      blueprintTypeID: toPositiveInt(definition.blueprintTypeID, 0),
      productTypeID: id,
      product: toPositiveInt(invented && invented.productTypeID, 0) || null,
      inventedFromProduct: toPositiveInt(definition.productTypeID, 0) || null,
      time: Math.max(0, Number(activity.time) || 0),
      materials: typeLines(activity.materials),
      skills: skillLines(activity.skills),
      baseProbability,
      runsPerCopy: Math.max(1, Math.round(Number(product.quantity) || 0)),
      copyLimit: Math.max(1, toPositiveInt(definition.maxProductionLimit, 1)),
      copying: copying ? {
        time: Math.max(0, Number(copying.time) || 0),
        materials: typeLines(copying.materials),
        skills: skillLines(copying.skills),
      } : null,
    };
  }

  // What one level of an invention skill adds to the chance.
  function inventionSkillPerLevel(skillTypeID) {
    const id = toPositiveInt(skillTypeID, 0);
    let lower = LOWER_INVENTION_SKILL_TYPE_IDS.has(id);
    if (!lower && matchesTypeList) {
      try {
        lower = Boolean(matchesTypeList({ typeID: id }, 799));
      } catch (_) {
        lower = false;
      }
    }
    return lower ? INVENTION_SKILL_PER_LEVEL_LOWER : INVENTION_SKILL_PER_LEVEL;
  }

  // A decryptor's modifiers, or null for anything that is not one.
  function getDecryptor(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id || !getTypeDogmaAttributes) return null;
    if (decryptors.has(id)) return decryptors.get(id);
    const type = getType(id);
    let modifiers = null;
    if (type && type.groupID === DECRYPTOR_GROUP_ID) {
      const attributes = getTypeDogmaAttributes(id) || {};
      const read = (attributeID, fallback) => {
        const value = Number(attributes[attributeID] ?? attributes[String(attributeID)]);
        return Number.isFinite(value) ? value : fallback;
      };
      modifiers = Object.freeze({
        typeID: id,
        probabilityMultiplier: read(ATTRIBUTE_PROBABILITY_MULTIPLIER, 1),
        materialEfficiency: Math.trunc(read(ATTRIBUTE_ME_MODIFIER, 0)),
        timeEfficiency: Math.trunc(read(ATTRIBUTE_TE_MODIFIER, 0)),
        runs: Math.trunc(read(ATTRIBUTE_RUNS_MODIFIER, 0)),
      });
    }
    decryptors.set(id, modifiers);
    return modifiers;
  }

  // Runs on each copy an invention job of this blueprint makes (raw:
  // product quantity + the decryptor's runs, at least 1).
  function inventionOutputRuns(blueprintTypeID, inventedBlueprintTypeID, decryptorTypeID) {
    const definition = index().byBlueprint.get(toPositiveInt(blueprintTypeID, 0));
    const wanted = toPositiveInt(inventedBlueprintTypeID, 0);
    const product = productsOf(definition && definition.activities && definition.activities.invention)
      .find((entry) => toPositiveInt(entry && entry.typeID, 0) === wanted);
    const decryptor = getDecryptor(decryptorTypeID);
    return Math.max(1, Math.round((Number(product && product.quantity) || 0) + (decryptor ? decryptor.runs : 0)));
  }

  // Units one manufacturing run of this blueprint makes of productTypeID
  // (corpStock: running jobs' output). 1 when unknown.
  function manufacturingOutputPerRun(blueprintTypeID, productTypeID) {
    const definition = index().byBlueprint.get(toPositiveInt(blueprintTypeID, 0))
      || getBlueprintForProduct(productTypeID);
    const products = productsOf(definition && definition.activities && definition.activities.manufacturing);
    const wanted = toPositiveInt(productTypeID, 0);
    const product = products.find((entry) => toPositiveInt(entry && entry.typeID, 0) === wanted) || products[0];
    return toPositiveInt(product && product.quantity, 1);
  }

  return Object.freeze({
    getBlueprintForProduct,
    getType,
    isMineral,
    isIceProduct,
    isGas,
    isMoonOre,
    isMoonMaterial,
    isInventedBlueprint,
    outOfScopeReason,
    isPiGood,
    manufacturingOutputPerRun,
    isDatacore,
    isLootOnly,
    getInvention,
    inventionSkillPerLevel,
    getDecryptor,
    inventionOutputRuns,
  });
}

module.exports = {
  DATACORE_GROUP_ID,
  DECRYPTOR_GROUP_ID,
  INVENTION_ME,
  INVENTION_TE,
  GAS_GROUP_IDS,
  ICE_PRODUCT_GROUP_ID,
  MINERAL_GROUP_ID,
  MOON_MATERIAL_GROUP_ID,
  MOON_ORE_GROUP_IDS,
  PLANETARY_CATEGORY_IDS,
  createStaticDataAdapter,
};
