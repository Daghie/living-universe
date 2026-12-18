"use strict";

// Native selection normalizes these same weights twice for every rock. A belt's
// subset is immutable during this synchronous survey, so normalize it once.
// Keep subtraction order and the one RNG draw identical to the native picker.
function prepareOreTypeSelection(subset) {
  const { toFiniteNumber } = require("../common/numbers");
  const entries = subset.map(entry => ({ entry,
    weight: Math.max(0.000001, toFiniteNumber(entry?.spawnWeight, 1)) }));
  const totalWeight = entries.reduce((sum, row) => sum + row.weight, 0);
  return rng => {
    if (!entries.length) return null;
    let cursor = rng() * totalWeight;
    for (const row of entries) {
      cursor -= row.weight;
      if (cursor <= 0) return row.entry;
    }
    return entries.at(-1).entry;
  };
}

// buildCurvedAsteroidOffset draws once for ratio, three times for each of
// lane/along/cross jitter, and once for height. Discovery needs only those draws.
function advanceCurvedOffset(_profile, _index, _count, rng) {
  for (let i = 0; i < 11; i++) rng();
}

// Visit the native RNG sequence without constructing visual/physical rocks.
// A prospective ordinary row says only that ore exists (quantity >= 1), never
// how much may be mined. The native seeder still owns quantities and custody.
//
// `retained` (optional, a Map the caller owns) keeps each system's ordinary rows
// between calls. Pass one only where belts, field styles and the ore pool are
// fixed for the life of the Map; moon rows are always read live. A different set
// of belt objects rebuilds the system. `retainedLimit` bounds the Map to that
// many systems, oldest dropped first.
// A belt that saved its generation (its rocks' types, in rock order) answers from it: a
// live scene would rebuild exactly those rocks, whatever the pool says today, so a later
// policy change never advertises ore a generated belt does not have. `d.generation` is
// optional; without it (or for a belt never generated) the pool is replayed as before.
function savedBeltRows(d, id, belt) {
  const saved = typeof d.generation === "function" ? d.generation(id, belt.itemID) : null;
  if (!saved || !Array.isArray(saved.typeIDs)) return null;
  return saved.typeIDs.map((typeID, index) => ({ entityID: d.itemID(belt.itemID, index + 1), beltID: Number(belt.itemID),
    yieldTypeID: Number(typeID), yieldKind: "ore", remainingQuantity: 1 })).filter(row => row.yieldTypeID > 0);
}

function createAsteroidYieldSurvey(d, { retained = null, retainedLimit = 512 } = {}) {
  function ordinaryRows(id, belts) {
    const scene = { systemID: id };
    let enriched = null;
    return belts.map(belt => {
      const saved = savedBeltRows(d, id, belt);
      if (saved) return saved;
      if (!enriched) enriched = d.pool(id);
      const rows = [];
      const profile = d.profile(scene, belt, d.style(belt.fieldStyleID), belts);
      const count = Math.max(0, Math.trunc(Number(profile.count) || 0));
      const rng = d.rng(Number(belt.fieldSeed) > 0 ? Number(belt.fieldSeed) : Number(belt.itemID));
      const subset = d.subset(enriched.orePool, enriched.securityClass, rng, belt, enriched.resourceBand);
      const select = d.prepareSelect ? d.prepareSelect(subset) : rng => d.select(subset, rng);
      for (let i = 0; i < count && subset.length; i++) {
        const type = select(rng);
        if (!type) continue;
        // Offsets consume RNG too; skipping those draws changes later ore.
        (d.advanceOffset || d.offset)(profile, i, count, rng);
        rows.push({ entityID: d.itemID(belt.itemID, i + 1), beltID: Number(belt.itemID),
          yieldTypeID: Number(type.typeID), yieldKind: "ore", remainingQuantity: 1 });
      }
      return rows;
    });
  }
  function ordinaryRowsFor(id, belts) {
    if (!retained) return ordinaryRows(id, belts);
    let entry = retained.get(id);
    if (!entry || entry.belts.length !== belts.length ||
        entry.belts.some((belt, index) => belt !== belts[index])) {
      entry = { belts, byBelt: ordinaryRows(id, belts) };
      retained.delete(id);
      while (retained.size >= Math.max(1, retainedLimit)) retained.delete(retained.keys().next().value);
      retained.set(id, entry);
    }
    // Callers may decorate a row, so each call hands out its own copies.
    return entry.byBelt.map(rows => rows.map(row => ({ ...row })));
  }
  return function survey(systemID) {
    const id = Number(systemID);
    if (!(id > 0)) return { success: false, errorMsg: "SOLAR_SYSTEM_NOT_FOUND" };
    const belts = d.belts(id), yields = [];
    const ordinary = ordinaryRowsFor(id, belts);
    for (const [index, belt] of belts.entries()) {
      yields.push(...ordinary[index]);
      // The existing moon owner reconciles its own generations/ready fences.
      // Keep exactly the native builder's exception containment and rows.
      try {
        for (const entity of d.moons(id, belt)) yields.push({
          entityID: Number(entity.itemID), beltID: Number(entity.beltID),
          yieldTypeID: Number(entity.miningYieldTypeID), yieldKind: "ore",
          remainingQuantity: Number(entity.resourceQuantity),
          resourceSource: entity.resourceSource, resourceGeneration: entity.resourceGeneration,
        });
      } catch (error) { d.report(belt.itemID, error); }
    }
    return { success: true, yields };
  };
}

// The dispatch pass owns the grouped answer. This adapter retains no cache:
// saved rows (including zero remainder) always win over prospective rows.
function createMiningBeltSurvey(d) {
  return function survey(systemID) {
    const generated = d.generate(systemID);
    if (generated?.success !== true) return [];
    // Moon reconciliation above can replace the saved system map.
    const rows = new Map(Object.entries(d.saved(systemID) || {}).map(([id, row]) =>
      [Number(id), row]));
    for (const row of generated.yields) if (!rows.has(Number(row.entityID))) rows.set(Number(row.entityID), row);
    return [...rows.values()].filter(row => Number(row?.remainingQuantity) > 0 &&
      Number(row.entityID) > 0 && Number(row.yieldTypeID) > 0 &&
      String(row.yieldKind || "ore") === "ore" && d.available(systemID, row));
  };
}

// Which ore types a system's belts can hold: each generated belt's saved rock types, and the
// current pool only when some belt has no saved generation (every belt, in a fresh world, so
// the answer there is the pool's as before, in its order).
function systemOreTypeIDs(d, systemID) {
  const belts = d.belts(systemID) || [];
  const saved = new Set(), deep = new Set();
  let unsaved = belts.length === 0;
  for (const belt of belts) {
    const generation = typeof d.generation === "function" ? d.generation(systemID, belt.itemID) : null;
    if (generation && Array.isArray(generation.typeIDs)) for (const typeID of generation.typeIDs) saved.add(Number(typeID));
    else { unsaved = true; for (const typeID of (typeof d.deepTypeIDs === "function" ? d.deepTypeIDs(systemID, belt) : [])) deep.add(Number(typeID)); }
  }
  const types = unsaved ? d.pool(systemID).orePool.map(row => row.typeID) : [];
  // Ordinary lowsec belts not yet generated that will carry a deep family (owner ore numbers).
  for (const typeID of deep) if (!types.includes(typeID)) types.push(typeID);
  for (const typeID of saved) if (typeID > 0 && !types.includes(typeID)) types.push(typeID);
  return types;
}

module.exports = { savedBeltRows, systemOreTypeIDs, createAsteroidYieldSurvey, createMiningBeltSurvey, prepareOreTypeSelection, advanceCurvedOffset };
