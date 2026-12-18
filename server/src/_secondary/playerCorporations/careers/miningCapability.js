"use strict";

// What a fit mines (ice and gas mining, step 3): "ore", "ice" and/or "gas",
// read from each module through eve.js's own family check
// (services/mining/miningDogma resolveMiningFamily, with the module's mining
// effect from liveFittingState.getTypeEffectRecords), the same check the
// mining runtime uses before it lets a module work a rock. A fit is never
// classified by its name or label. A fit with no mining module mines nothing.
//
// familyOfModule(typeID) -> "ore" | "ice" | "gas" | null is injected (wiring
// builds it over eve.js, guarded); the answer is cached per typeID. A lookup
// that throws counts as "mines nothing" for that module and logs once.

const FAMILIES = Object.freeze(["ore", "ice", "gas"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeFamily(value) {
  const text = String(value || "").trim().toLowerCase();
  return FAMILIES.includes(text) ? text : null;
}

function createMiningCapability({ familyOfModule, log = null } = {}) {
  if (typeof familyOfModule !== "function") throw new TypeError("createMiningCapability requires familyOfModule");
  const cache = new Map();
  let warned = false;

  function familyOf(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id) return null;
    if (cache.has(id)) return cache.get(id);
    let family = null;
    try {
      family = normalizeFamily(familyOfModule(id));
    } catch (error) {
      if (log && !warned) {
        warned = true;
        log.warn(`[mining] module family of ${id} unreadable: ${error && error.message ? error.message : error}`);
      }
      family = null;
    }
    cache.set(id, family);
    return family;
  }

  // modules: [{ typeID, quantity? }] (a rung's modules) or typeIDs.
  function familiesOfFit({ modules } = {}) {
    const out = new Set();
    for (const entry of Array.isArray(modules) ? modules : []) {
      const typeID = typeof entry === "object" && entry !== null ? entry.typeID : entry;
      const family = familyOf(typeID);
      if (family) out.add(family);
    }
    return out;
  }

  return Object.freeze({ familiesOfFit, familyOf });
}

// The module family through eve.js, or null: game modules are passed in.
//   miningDogma: { resolveMiningFamily(moduleItem, effectRecord), isMiningEffectRecord?(record, moduleItem) }
//   getTypeEffectRecords(typeID) -> [effectRecord]
//   resolveItemByTypeID(typeID) -> { typeID, groupID, categoryID, ... }
// Throws when eve.js lacks the pieces, so the caller can fall back.
function eveFamilyOfModule({ miningDogma, getTypeEffectRecords, resolveItemByTypeID }) {
  if (!miningDogma || typeof miningDogma.resolveMiningFamily !== "function") throw new Error("miningDogma.resolveMiningFamily missing");
  if (typeof getTypeEffectRecords !== "function") throw new Error("getTypeEffectRecords missing");
  const isMining = typeof miningDogma.isMiningEffectRecord === "function"
    ? (record, moduleItem) => miningDogma.isMiningEffectRecord(record, moduleItem)
    : null;
  return (typeID) => {
    const type = typeof resolveItemByTypeID === "function" ? resolveItemByTypeID(typeID) || {} : {};
    const moduleItem = { ...type, typeID };
    const records = getTypeEffectRecords(typeID) || [];
    const effect = isMining ? records.find((record) => isMining(record, moduleItem)) : null;
    if (isMining && !effect) return null;
    return miningDogma.resolveMiningFamily(moduleItem, effect || null);
  };
}

module.exports = { FAMILIES, createMiningCapability, eveFamilyOfModule, normalizeFamily };
