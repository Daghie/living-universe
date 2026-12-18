"use strict";

// The gate is read through modApi (a mod file never imports engine paths directly; modApi.test.js).
const engine = require("../modApi");

const EMPIRE_FACTIONS = new Set([500001, 500002, 500003, 500004]);
const RARE_MINERALS = new Set([37, 38, 39, 40, 11399]);
const LEGACY_ORE_FAMILIES = new Set(["Veldspar", "Scordite", "Pyroxeres", "Plagioclase", "Omber", "Kernite"]);

// Crokite is labelled advanced by the resource pack, but remains excluded from
// empire mining together with deep ores. This is eligibility, not route access.
// Draft (owner decides): livingEconomyEmpireDeepOresEnabled (off) lets empires take
// the two other deep families, Arkonor and Bistot; Crokite stays barred.
function mayMineOre(policy, factionID, typeID) {
  const name = policy.familyForTypeID(typeID);
  const family = policy.FAMILIES[name];
  return name === "Mercoxit" || !EMPIRE_FACTIONS.has(Number(factionID)) ||
    (name !== "Crokite" && (family?.tier !== "deep" || engine.subsystemGates.isEnabled("livingEconomy.empireDeepOres")));
}

function hasYieldTarget(policy, typeID) {
  const name = policy.familyForTypeID(typeID);
  return Boolean(name && !LEGACY_ORE_FAMILIES.has(name));
}

// Whole portions must cover every rare mineral this exact grade supplies.
// Abundant by-products do not enlarge the rare-ore shelf; basic shelves retain
// their existing policy. Moon materials keep their separate targets.
function quantityForYield(profile, mineralTarget, efficiency) {
  if (!profile || !(efficiency > 0)) return 0;
  let portions = 0;
  for (const material of profile.materials || []) {
    if (!RARE_MINERALS.has(Number(material.materialTypeID))) continue;
    const output = Number(material.quantity) * efficiency;
    const target = Number(mineralTarget(Number(material.materialTypeID))) || 0;
    if (output > 0 && target > 0) portions = Math.max(portions, Math.ceil(target / output));
  }
  return portions * Math.max(1, Math.trunc(Number(profile.portionSize) || 1));
}

function createOreStockTargets({ policy, mineralTarget, normalEfficiency }) {
  return function target(station, good) {
    if (!good?.oreReserveYield) return null;
    if (!policy.isSpawnableOre(good.typeID)) return 0;
    if (!mayMineOre(policy, station?.factionID, good.typeID)) return 0;
    return quantityForYield(good.oreReserveYield, mineralTarget, normalEfficiency(station));
  };
}

module.exports = { mayMineOre, hasYieldTarget, quantityForYield, createOreStockTargets };
