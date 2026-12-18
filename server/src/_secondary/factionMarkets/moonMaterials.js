"use strict";

// #255 Phase 1 / #258 M8: moon materials, authored by name.
//
// Tiers are EVE's moon-material rarity classes. They decide the owner's
// stockpile quota (Q13). Prices come from moonMaterialPrices.json, a reviewed
// table of real market snapshot prices taken "as they are" (Q11, no forced
// tier order). Until a price is filled from a pinned snapshot the material is
// not offered: the blocker MOON_PRICE_UNREVIEWED says why.

const path = require("node:path");
const { MOON_QUOTA_BY_TIER } = require("./policy");

const TIERS = Object.freeze({
  R4: ["Hydrocarbons", "Silicates", "Evaporite Deposits", "Atmospheric Gases"],
  R8: ["Cobalt", "Scandium", "Tungsten", "Titanium"],
  R16: ["Chromium", "Cadmium", "Platinum", "Vanadium"],
  R32: ["Technetium", "Hafnium", "Caesium", "Mercury"],
  R64: ["Dysprosium", "Neodymium", "Promethium", "Thulium"],
});

const tierByName = new Map(Object.entries(TIERS).flatMap(([tier, names]) => names.map(name => [name, tier])));

function tierOf(name) {
  return tierByName.get(String(name || "")) || null;
}

function quotaFor(name) {
  const tier = tierOf(name);
  return tier ? MOON_QUOTA_BY_TIER[tier] : null;
}

let priceTable = null;
function loadPrices(file = path.join(__dirname, "moonMaterialPrices.json")) {
  if (priceTable && file === priceTable.file) return priceTable;
  const data = require(file);
  const byName = new Map();
  for (const row of data.materials || []) {
    const price = Number(row.priceISK);
    byName.set(row.name, Number.isFinite(price) && price > 0 ? price : null);
  }
  priceTable = { file, source: data.source || null, byName };
  return priceTable;
}

// The reviewed listing reference for a moon material, or null when unreviewed.
function referencePrice(name, table = loadPrices()) {
  return table.byName.get(String(name || "")) ?? null;
}

// Raw moon ore shadow value (#258 M8): the sum of its refined outputs at the
// reference prices, including real mineral by-products, at the given yield.
// Shadow value only: ore is never sold, so this never reaches a market.
// `outputs` are per refined batch: [{ name, quantity }] with a batch size.
function moonOreValue({ outputs, batchUnits, priceOf, yieldRate = 0.5 }) {
  if (!(batchUnits > 0) || !(yieldRate > 0) || yieldRate > 1) throw Error("MOON_ORE_VALUE_INVALID");
  let total = 0;
  for (const output of outputs || []) {
    const price = priceOf(output.name);
    if (!(price > 0)) return null;
    total += output.quantity * yieldRate * price;
  }
  return Math.round(total / batchUnits * 100) / 100;
}

module.exports = { TIERS, tierOf, quotaFor, loadPrices, referencePrice, moonOreValue };
