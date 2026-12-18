"use strict";

// The slice of LU's livingEconomyIndustry that idle manufacturing reads:
// getRecipe(good). LU's recipe is an SDE blueprint in minerals, else one of
// its own foundation assembly plans or faction production recipes. Raw eve.js
// has the same SDE blueprint table (industryStaticData) but none of LU's
// plans, so a recipe here is LU's static branch only: the blueprint's
// manufacturing activity, when every material is a mineral the catalog
// prices. Anything else has no recipe, and nobody builds it.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createIndustryRecipes(deps = {}) {
  const { catalog, getBlueprintDefinitionByProductTypeID } = deps;
  if (!catalog || typeof getBlueprintDefinitionByProductTypeID !== "function") {
    throw new TypeError("createIndustryRecipes requires catalog and getBlueprintDefinitionByProductTypeID");
  }
  const cache = new Map();

  function build(good, typeID) {
    const definition = getBlueprintDefinitionByProductTypeID(typeID);
    const activity = definition && definition.activities && definition.activities.manufacturing;
    const product = Array.isArray(activity && activity.products)
      ? activity.products.find((entry) => toPositiveInt(entry && entry.typeID, 0) === typeID)
      : null;
    if (!product || !Array.isArray(activity.materials) || activity.materials.length === 0) return null;
    const materials = activity.materials.map((entry) => ({
      typeID: toPositiveInt(entry && entry.typeID, 0),
      quantity: toPositiveInt(entry && entry.quantity, 0),
      good: catalog.getGood(entry && entry.typeID),
    }));
    if (!materials.every((entry) => entry.typeID > 0 && entry.quantity > 0 && catalog.isMineralGood(entry.good))) return null;
    return Object.freeze({
      blueprintTypeID: toPositiveInt(definition.blueprintTypeID, 0),
      productTypeID: typeID,
      productTypeName: String(good && good.name || typeID),
      productQuantityPerRun: toPositiveInt(product.quantity, 1),
      timePerRunSeconds: Math.max(1, Number(activity.time) || 1),
      materials: Object.freeze(materials.map((entry) => Object.freeze({
        typeID: entry.typeID,
        typeName: entry.good && entry.good.name,
        quantityPerRun: entry.quantity,
      }))),
    });
  }

  function getRecipe(good) {
    const typeID = toPositiveInt(good && good.typeID, 0);
    if (!typeID) return null;
    if (!cache.has(typeID)) cache.set(typeID, build(good, typeID));
    return cache.get(typeID);
  }

  return Object.freeze({ getRecipe });
}

module.exports = { createIndustryRecipes };
