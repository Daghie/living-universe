"use strict";
const api = require("../modApi");
const moonBelts = require("./moonBeltPolicy");
const { mayMineOre } = require("./rareOreStockTargets");

// Owner decision D, 24 Oct 2026: when a higher grade (II/III-Grade, enhanced or richest moon grade)
// cannot be found by the normal search, an order takes the plain grade of the same family: the same
// minerals, a bit less yield. Returns null for a plain grade, an unknown ore, or a faction that may
// not mine the plain grade.
function baseGradeFor(typeID, factionID = 0) {
  const policy = api.lowsecResourcePolicy, id = Number(typeID);
  const moon = moonBelts.ore(id);
  let base = null;
  if (moon) base = moon.grade > 0 ? moonBelts.ORES.find(row => row.tier === moon.tier && row.family === moon.family && row.grade === 0) : null;
  else {
    const name = policy.familyForTypeID(id), first = name && policy.FAMILIES[name].typeIDs[0];
    base = first && first !== id ? { typeID: first } : null;
  }
  return base && mayMineOre(policy, factionID, base.typeID) ? base.typeID : null;
}

// Match the shortage mineral using native yields at the same refinery (its
// efficiency cancels). Whole portions are required: 115 plain units cannot
// replace 100 richer units if only the first 100 can be refined. Already
// delivered rare ore keeps its credit; a sub-portion cannot cover minerals yet.
function matchingUnits(mission, typeID, refiningProfile) {
  if (!(mission.mineralTypeID > 0)) return mission.requestedUnits;
  const from = refiningProfile?.(mission.typeID), to = refiningProfile?.(typeID);
  const output = profile => Number(profile?.materials?.find(row =>
    Number(row.materialTypeID) === Number(mission.mineralTypeID))?.quantity) || 0;
  const fromYield = output(from), toYield = output(to);
  if (!(from?.portionSize > 0 && to?.portionSize > 0 && fromYield > 0 && toYield > 0)) return null;
  const delivered = Number(mission.deliveredUnits) || 0;
  const remaining = Math.max(0, mission.requestedUnits - Math.floor(delivered / from.portionSize) * from.portionSize);
  const units = Math.max(mission.requestedUnits,
    delivered + Math.ceil(remaining * fromYield / from.portionSize / toYield) * to.portionSize);
  return Number.isSafeInteger(units) && units > 0 ? units : null;
}

// Applies the fallback once. Raw-unit orders without a shortage mineral retain
// their quantity; mineral orders need both native profiles before switching.
function applyFallback(mission, name = () => "", refiningProfile, mineralForDemand) {
  if (mission.gradeFallback || mission.resourceFamily === "ice") return false;
  const typeID = baseGradeFor(mission.typeID, mission.factionID);
  if (!typeID) return false;
  // Bundle-9 missions predate mineralTypeID. Recover it from their still-open
  // demand only at fallback, rather than scanning or rewriting saved missions.
  const mineralTypeID = Number(mission.mineralTypeID) ||
    Number(mission.demandID && mineralForDemand?.(mission.demandID)) || 0;
  const units = matchingUnits({ ...mission, mineralTypeID }, typeID, refiningProfile);
  if (units === null) return false;
  mission.gradeFallback = { fromTypeID: mission.typeID, fromTypeName: mission.typeName || "", requestedUnits: mission.requestedUnits };
  mission.mineralTypeID = mineralTypeID;
  mission.requestedUnits = units;
  mission.typeID = typeID;
  mission.typeName = String(name(typeID) || moonBelts.ore(typeID)?.name || mission.typeName || "");
  mission.triedSystemIDs = [];
  return true;
}

module.exports = { baseGradeFor, applyFallback };
