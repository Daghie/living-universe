"use strict";

// Offline build costs only: no market, world state, LU anchors or shop markup.
const fs = require("node:fs");
const path = require("node:path");
const V1_PATH = path.join(__dirname, "market-seederv3/data/price-manifest.json");
const SDE_BUILD = "eve-online-static-data-3396210-jsonl";
// Four decimals preserve the starter shop's sub-cent ammunition costs.
const round4 = value => Math.round(value * 10000) / 10000;

function findSdeDirectory(root) {
  const dir = [process.env.STARTER_VENDOR_SDE_ROOT, path.join(root, "_local/sde"), path.join(root, "data")]
    .filter(Boolean).map(parent => path.join(parent, SDE_BUILD))
    .find(candidate => fs.existsSync(path.join(candidate, "types.jsonl")) && fs.existsSync(path.join(candidate, "blueprints.jsonl")));
  if (!dir) throw Error("Missing " + SDE_BUILD + "; set STARTER_VENDOR_SDE_ROOT to its parent directory");
  return dir;
}

// Shared starter/catalog cost rule. Returns { buildCostISK, source } or null.
function loadBuildCosts(data, v1 = JSON.parse(fs.readFileSync(V1_PATH, "utf8")).prices || {}) {
  const v1Price = (typeID) => {
    const entry = v1[String(typeID)];
    return entry && entry.price > 0 ? entry.price : 0;
  };
  // product -> recipe: a manufacturing blueprint before a reaction formula, then the lowest blueprint
  // typeID, so the choice does not depend on file order.
  const recipes = new Map();
  for (const bp of [...data.blueprints].sort((a, b) => (a.reaction - b.reaction) || (a.blueprintTypeID - b.blueprintTypeID))) {
    if (!recipes.has(bp.productTypeID) && bp.materials.length) recipes.set(bp.productTypeID, bp);
  }
  // A material: V1, else (one level only) its own recipe at V1.
  const materialCost = (typeID, depth) => {
    const price = v1Price(typeID);
    if (price > 0) return price;
    return depth === 0 && recipes.has(typeID) ? recipeCost(recipes.get(typeID), 1) : null;
  };
  function recipeCost(recipe, depth) {
    let total = 0;
    for (const m of recipe.materials) {
      const unit = materialCost(m.typeID, depth);
      if (unit === null) return null;
      total += m.quantity * unit;
    }
    return total / recipe.outputQuantity;
  }
  const materialsCost = (typeID) => (recipes.has(typeID) ? recipeCost(recipes.get(typeID), 0) : null);
  const priced = (cost, source) => {
    const buildCostISK = round4(cost);
    return { buildCostISK, source };
  };
  function price(typeID) {
    const v1Cost = v1Price(typeID);
    if (v1Cost > 0) return priced(v1Cost, "V1");
    const materials = materialsCost(typeID);
    if (materials !== null && materials > 0) return priced(materials, "BP-materials");
    if (data.basePrice(typeID) > 0) return priced(data.basePrice(typeID) / data.portionSize(typeID), "S1-item");
    return null;
  }
  return { price, v1Price, materialsCost };
}

module.exports = { loadBuildCosts, findSdeDirectory, SDE_BUILD };
