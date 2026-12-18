"use strict";

// Exact ordinary-ore existence, without constructing a whole system inventory.
// Dependencies are the native generator's; saved rows have the same precedence
// as createMiningBeltSurvey. Nothing is retained between synchronous questions.
function createOrdinaryOrePresence(d) {
  function has(systemID, typeID, saved, pool) {
    const id = Number(systemID), type = Number(typeID);
    if (!(id > 0) || !(type > 0)) return false;
    const belts = d.belts(id), usable = new Set(belts.filter(b => b.position).map(b => Number(b.itemID)));
    for (const row of saved.values()) if (usable.has(Number(row.beltID)) &&
        Number(row.entityID) > 0 && Number(row.yieldTypeID) === type &&
        Number(row.remainingQuantity) > 0 && String(row.yieldKind || "ore") === "ore" &&
        d.available(id, row)) return true;
    let enriched = pool || null;
    const scene = { systemID: id };
    for (const belt of belts) {
      if (!usable.has(Number(belt.itemID))) continue;
      // A belt with a saved generation answers from its saved rock types (asteroidYieldSurvey).
      const savedRows = require("./asteroidYieldSurvey").savedBeltRows(d, id, belt);
      if (savedRows) {
        if (savedRows.some(row => row.yieldTypeID === type && !saved.has(Number(row.entityID)))) return true;
        continue;
      }
      if (!enriched) enriched = d.pool(id);
      const profile = d.profile(scene, belt, d.style(belt.fieldStyleID), belts);
      const count = Math.max(0, Math.trunc(Number(profile.count) || 0));
      const rng = d.rng(Number(belt.fieldSeed) > 0 ? Number(belt.fieldSeed) : Number(belt.itemID));
      const subset = d.subset(enriched.orePool, enriched.securityClass, rng, belt, enriched.resourceBand);
      const select = d.prepareSelect ? d.prepareSelect(subset) : rng => d.select(subset, rng);
      for (let i = 0; i < count && subset.length; i++) {
        const ore = select(rng);
        if (!ore) continue;
        // Preserve the native RNG draws before the next type is selected.
        (d.advanceOffset || d.offset)(profile, i, count, rng);
        // A saved zero or replacement masks this prospective native identity.
        // All saved positives were already checked above, including other types.
        if (Number(ore.typeID) === type && !saved.has(Number(d.itemID(belt.itemID, i + 1)))) return true;
      }
    }
    return false;
  }
  // The source inventory owns one pool per system and dispatch, shared by
  // the exclusion test and every typed native-presence question.
  has.pool = d.pool;
  return has;
}

module.exports = { createOrdinaryOrePresence };
