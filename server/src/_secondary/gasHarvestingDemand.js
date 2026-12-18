"use strict";

const gasCatalog = require("./gasSiteCatalog");
const gasGoods = new Map([...gasCatalog.BY_TYPE].map(([typeID, gas]) => [typeID, Object.freeze({
  typeID, name: gas.name, category: "raw_gas", volume: gas.volume,
  priceAnchor: gas.averagePrice, targetQuantity: 0, shipmentQuantity: 1, productionBatch: 0,
})]));

// A recipe input is necessary, but does not by itself authorize a stock grant
// or trip. Requests and the shared usage/burst capture supply the actual target.
function recipeGasInputs(goods, recipe, corporations, isGas) {
  const inputs = new Set(); let recipes = 0;
  for (const corporationID of corporations) for (const good of goods) {
    const row = recipe(good, corporationID);
    if (!row) continue;
    recipes++;
    for (const input of row.materials || []) if (isGas(Number(input.typeID))) inputs.add(Number(input.typeID));
  }
  return { inputs, recipes };
}

// The faction's own gas need per base, before any stock is netted against it: factory-input request rows plus
// the usage/burst reserves the policy keeps. One builder for both users below, so the sale keep and the mining
// shortfall can never disagree about what "own need" means.
function targetRows(d) {
  if (!d.inputs.size) return [];
  const rows = new Map();
  function add(base, typeID, target, reason) {
    if (!d.inputs.has(typeID) || !(target > 0)) return;
    const factionID = Number(base.factionID || d.employer(base.corporationID)?.factionID);
    if (!(factionID > 0) || !d.authorized(base.corporationID, base.stationID)) return;
    const key = `${factionID}:${base.stationID}:${typeID}`;
    const old = rows.get(key);
    if (!old || target > old.targetQuantity) rows.set(key, { ...base, factionID, typeID,
      targetQuantity: target, reason });
  }
  for (const row of d.requirements || []) add(row, Number(row.typeID), Number(row.remainingQuantity || 0), "factory-input");
  for (const faction of d.policy?.factions || []) for (const base of faction.bases || []) {
    for (const [typeID, target] of Object.entries(base.quantities || {})) add({ ...base, factionID: faction.factionID }, Number(typeID), Number(target), "usage-and-burst-reserve");
  }
  return [...rows.values()].sort((a, b) => (a.reason === "factory-input" ? 0 : 1) - (b.reason === "factory-input" ? 0 : 1) ||
    a.factionID - b.factionID || a.stationID - b.stationID || a.typeID - b.typeID);
}

// The mining shortfall: what each own-need target still misses at its base (used by the gas harvesting demand).
function gasShortfalls(d) {
  return targetRows(d).map(row => ({ ...row, requestedUnits: Math.max(0,
    row.targetQuantity - d.available(row.factionID, row.typeID, row.stationID) - (d.inbound?.(row) || 0)) }))
    .filter(row => row.requestedUnits > 0);
}

// Lane A (markets, owner order 7 Dec 2026): the same own-need targets WITHOUT the stock subtraction. A gas surplus
// listing keeps twice the number for its base and sells only what is above it (owner Q6: surplus only), so the
// answer must not vanish just because the base is stocked right now.
function gasNeedTargets(d) {
  return targetRows(d);
}

module.exports = { recipeGasInputs, gasShortfalls, gasNeedTargets, gasGood: typeID => gasGoods.get(Number(typeID)) || null };
