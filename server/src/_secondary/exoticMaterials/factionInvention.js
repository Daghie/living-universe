"use strict";

// Faction invention (#261 X3/X7): T2 and pirate production depend on it.
//
// Registered T2 and pirate products no longer carry permanent manufacturing
// authority. A faction builds them only from a FINITE blueprint copy: one it
// already holds, or one its Manufacturers invent. An invention job consumes
// datacores (and, by choice, one decryptor) at the factory, then succeeds or
// fails with the product's chance. Success creates one copy whose runs and
// efficiency follow the native rules; failure creates nothing and the inputs
// stay spent. No original, copy or finished item is ever granted (X6).
//
// Sources of an invention recipe:
//   * T2 products: the published invention activity of the T1 blueprint that
//     invents the product's blueprint (datacores, base chance, base runs,
//     skills, time), read from the installed blueprint definitions. Owner
//     decision, 4 Oct 2026: each attempt also CONSUMES ONE RUN of a T1
//     blueprint copy, copied from the faction's T1 original; the recipe
//     carries what that copying step needs (source blueprint, its product,
//     copy time and run limit).
//   * Pirate hulls: there is no native invention. A provisional "faction
//     research" recipe uses the faction's two empire starship engineering
//     datacores, a class-sized bill and a T2-ship-like chance. These numbers
//     are NOT owner decisions; the implementation report lists them.

const crypto = require("node:crypto");

const ACTIVITY = "invention";
const UINT32_SPAN = 0x1_0000_0000;
// Native invention: an invented copy starts at ME 2 / TE 4 before decryptors.
const BASE_MATERIAL_EFFICIENCY = 2;
const BASE_TIME_EFFICIENCY = 4;
// Runs per T1 copy cut for invention: one run per attempt, so a copy serves
// this many attempts faction-wide. NOT an owner number; copying time scales
// with runs, so it sets only how often a copying job is installed.
const INVENTION_SOURCE_COPY_RUNS = 10;
const SKILL_PROBABILITY = 1 / 30;
const SKILL_PROBABILITY_LOWER = 1 / 40;
// Encryption Methods skills count at the lower rate (industryRuntimeState).
const LOWER_PROBABILITY_SKILL_TYPE_IDS = new Set([23087, 21790, 23121, 21791, 3408, 52308, 55025]);

// Provisional pirate-hull research bills, per datacore field per attempt.
const PIRATE_RESEARCH = Object.freeze({
  frigate: Object.freeze({ datacoresPerField: 2, baseProbability: 0.30, seconds: 4 * 3600 }),
  cruiser: Object.freeze({ datacoresPerField: 3, baseProbability: 0.26, seconds: 8 * 3600 }),
  battlecruiser: Object.freeze({ datacoresPerField: 4, baseProbability: 0.26, seconds: 12 * 3600 }),
  battleship: Object.freeze({ datacoresPerField: 8, baseProbability: 0.22, seconds: 16 * 3600 }),
});

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;

// Built once from the blueprint definitions: invented product typeID -> recipe.
function createInventionIndex({ definitions = [], isDatacore = () => true } = {}) {
  const byBlueprintTypeID = new Map();
  for (const definition of definitions) {
    if (positive(definition?.blueprintTypeID)) byBlueprintTypeID.set(Number(definition.blueprintTypeID), definition);
  }
  const byProductTypeID = new Map();
  for (const definition of definitions) {
    const invention = definition?.activities?.invention;
    for (const product of Array.isArray(invention?.products) ? invention.products : []) {
      const invented = byBlueprintTypeID.get(Number(product?.typeID));
      const manufactured = invented?.activities?.manufacturing?.products?.[0];
      if (!positive(manufactured?.typeID)) continue;
      const sourceProduct = definition.activities?.manufacturing?.products?.[0];
      const datacores = (Array.isArray(invention.materials) ? invention.materials : [])
        .filter(entry => positive(entry?.typeID) && positive(entry?.quantity))
        .map(entry => Object.freeze({ typeID: Number(entry.typeID), quantity: Number(entry.quantity) }));
      // A recipe whose materials are not all catalogued datacores cannot be
      // supplied by the exotic lanes; it stays visibly blocked.
      byProductTypeID.set(Number(manufactured.typeID), Object.freeze({
        kind: "t2-invention",
        productTypeID: Number(manufactured.typeID),
        sourceBlueprintTypeID: Number(definition.blueprintTypeID),
        // The T1 copy each attempt spends one run of, and how it is copied.
        requiresSourceCopy: true,
        sourceProductTypeID: positive(sourceProduct?.typeID) ? Number(sourceProduct.typeID) : 0,
        sourceBlueprintName: String(definition.blueprintName || ""),
        sourceCopyingSeconds: Math.max(1, Number(definition.activities?.copying?.time) ||
          Number(definition.activities?.manufacturing?.time) || 1),
        sourceMaxProductionLimit: Math.max(1, Math.trunc(Number(definition.maxProductionLimit) || 1)),
        inventedBlueprintTypeID: Number(product.typeID),
        datacores: Object.freeze(datacores),
        supported: datacores.length > 0 && datacores.every(entry => isDatacore(entry.typeID)),
        baseProbability: clamp(Number(product.probability) || 0, 0, 1),
        baseRuns: Math.max(1, Number(product.quantity) || 1),
        skills: Object.freeze((Array.isArray(invention.skills) ? invention.skills : [])
          .map(skill => Number(skill?.typeID)).filter(positive)),
        seconds: Math.max(1, Number(invention.time) || 1),
      }));
    }
  }
  return { get: typeID => byProductTypeID.get(Number(typeID)) || null, size: () => byProductTypeID.size };
}

function pirateResearchRecipe(good, catalog) {
  const hull = catalog.pirateHull(good?.name);
  if (!hull) return null;
  const pirate = catalog.pirate(hull.factionID);
  const bill = PIRATE_RESEARCH[hull.hullClass];
  const datacores = pirate.researchDatacoreTypeIDs.map(typeID => ({ typeID, quantity: bill.datacoresPerField }));
  return Object.freeze({
    kind: "pirate-research", provisional: true, requiresSourceCopy: false,
    productTypeID: Number(good.typeID), factionID: hull.factionID, hullClass: hull.hullClass,
    datacores: Object.freeze(datacores.map(Object.freeze)),
    supported: datacores.every(entry => entry.typeID > 0),
    baseProbability: bill.baseProbability, baseRuns: 1, skills: Object.freeze([]), seconds: bill.seconds,
  });
}

// The invention recipe for a registered advanced product, or null.
function recipeFor(good, { catalog, index }) {
  return pirateResearchRecipe(good, catalog) || index.get(good?.typeID) || null;
}

function skillMultiplier(recipe, pilot) {
  let bonus = 0;
  for (const typeID of recipe.skills) {
    const level = clamp(Math.trunc(Number(pilot?.skills?.[String(typeID)]) || 0), 0, 5);
    bonus += level * (LOWER_PROBABILITY_SKILL_TYPE_IDS.has(typeID) ? SKILL_PROBABILITY_LOWER : SKILL_PROBABILITY);
  }
  return 1 + bonus;
}

// Native odds: base x (1 + skills) x decryptor, clamped to [0, 1].
function probability(recipe, pilot, decryptor = null) {
  return clamp(recipe.baseProbability * skillMultiplier(recipe, pilot) *
    (decryptor ? Number(decryptor.probabilityMultiplier) || 1 : 1), 0, 1);
}

// The copy a success yields: runs and efficiency moved by the decryptor.
function inventedCopy(recipe, decryptor = null) {
  return {
    runs: Math.max(1, recipe.baseRuns + (decryptor ? Number(decryptor.runs) || 0 : 0)),
    materialEfficiency: clamp(BASE_MATERIAL_EFFICIENCY + (decryptor ? Number(decryptor.materialEfficiency) || 0 : 0), 0, 10),
    timeEfficiency: clamp(BASE_TIME_EFFICIENCY + (decryptor ? Number(decryptor.timeEfficiency) || 0 : 0), 0, 20),
  };
}

// Uses a decryptor only when one in local stock raises the expected runs per
// attempt; the highest expectation wins, ties on type ID. Decryptors are
// optional modifiers: none in stock never blocks an attempt.
function chooseDecryptor(recipe, pilot, decryptors, available) {
  let best = null;
  let bestValue = probability(recipe, pilot) * inventedCopy(recipe).runs;
  for (const decryptor of [...decryptors].sort((a, b) => a.typeID - b.typeID)) {
    if (!(Number(available(decryptor.typeID)) >= 1)) continue;
    const value = probability(recipe, pilot, decryptor) * inventedCopy(recipe, decryptor).runs;
    if (value > bestValue + 1e-12) { best = decryptor; bestValue = value; }
  }
  return best;
}

// The roll belongs to the job: the same job always gets the same answer, so a
// replayed completion can never turn a failure into a success.
function rollSucceeds(jobID, chance) {
  const digest = crypto.createHash("sha256").update(`faction-invention\u001f${String(jobID)}`).digest();
  return digest.readUInt32BE(0) / UINT32_SPAN < clamp(Number(chance) || 0, 0, 1);
}

// Plans one attempt for a product line that has no usable copy. The inputs
// must already be at the factory; nothing is hauled or granted here.
function planAttempt({ recipe, pilot, decryptors, available }) {
  if (!recipe) return { ok: false, reason: "NO_INVENTION_RECIPE" };
  if (!recipe.supported) return { ok: false, reason: "INVENTION_INPUTS_UNSUPPORTED" };
  for (const core of recipe.datacores) {
    if (!(Number(available(core.typeID)) >= core.quantity)) return { ok: false, reason: "WAITING_FOR_DATACORES", typeID: core.typeID };
  }
  const decryptor = chooseDecryptor(recipe, pilot, decryptors, available);
  const inputs = [...recipe.datacores.map(core => ({ typeID: core.typeID, quantity: core.quantity })),
    ...(decryptor ? [{ typeID: decryptor.typeID, quantity: 1 }] : [])];
  return { ok: true, decryptor, inputs, chance: probability(recipe, pilot, decryptor),
    copy: inventedCopy(recipe, decryptor) };
}

module.exports = {
  ACTIVITY, BASE_MATERIAL_EFFICIENCY, BASE_TIME_EFFICIENCY, PIRATE_RESEARCH, INVENTION_SOURCE_COPY_RUNS,
  createInventionIndex, pirateResearchRecipe, recipeFor, probability, inventedCopy, chooseDecryptor,
  rollSucceeds, planAttempt, skillMultiplier,
};
