"use strict";

// The premium-hull cap (#262 X5, X8).
//
// Owner decisions, 4 Oct 2026:
//   * premium (T2 and pirate) hulls are at most 10% of a faction's pilots,
//     plus ONE FULL FITTED SPARE SHIP per faction: a premium hull and the full
//     fit its pilots fly, not a bare spare hull of every type;
//   * a faction already above the cap keeps replacing its existing premium
//     pilots' ships; the cap only stops extra stock;
//   * new worlds only: genesis gives some elite pilots premium starters inside
//     the cap (premiumStarters.js).
//
// Owner rule, 3 Oct 2026: pilots keep their current fits. This module never
// reassigns, downgrades or refuses a pilot's existing fit. It measures each
// faction against the cap and gates only SPECULATIVE premium hull production
// (stock building without a pilot waiting for that hull):
//   * replacing a hull an assigned pilot already flies is always allowed;
//   * otherwise a premium hull line may start only for the faction's one spare:
//     the faction holds no premium hull in stock or in a spare line, it is not
//     above its cap, the hull is the premium hull most of its pilots fly, and
//     its pilots' validated fit is known. Hull and fit stock build separately.
// Owner, 4 October evening: the spare sits ON TOP of the 10%, so a
// faction exactly at its cap may still hold its one spare; above the cap it
// may not. Pirate factions follow these same rules.

const PREMIUM_SHARE = 0.10;
const SPARE_SHIPS = 1;
// Kept for callers of the X5 module: the allowance is now one ship per faction.
const SPARE_HULLS = SPARE_SHIPS;

// Premium assignments allowed for a roster of `slots` doctrine slots.
function premiumCap(slots) {
  const count = Math.max(0, Math.floor(Number(slots) || 0));
  return count > 0 ? Math.floor(count * PREMIUM_SHARE) : 0;
}

// Premium hulls: every registered advanced ship (T2 and pirate hulls alike).
function premiumHullTypeIDs(goods, isShip) {
  return new Set(goods.filter(good => good?.factionRecipe?.kind === "advanced" && isShip(good))
    .map(good => Number(good.typeID)));
}

// The faction's spare hull: the premium hull most of its pilots are assigned,
// ties on the lower type ID, so the same roster always names the same hull.
function spareHullTypeID(usage, factionID, premiumIDs) {
  let best = 0, bestCount = 0;
  for (const typeID of [...premiumIDs].sort((a, b) => a - b)) {
    const count = Number(usage.assignedHulls(factionID, typeID)) || 0;
    if (count > bestCount) { best = typeID; bestCount = count; }
  }
  return best;
}

// The full fit of the spare: what the pilots assigned that hull actually fly,
// without the hull itself. Empty when no live pilot has a validated fit for it.
function spareFitItems(usage, factionID, hullTypeID) {
  if (!hullTypeID || typeof usage.assignedFit !== "function") return [];
  return (usage.assignedFit(factionID, hullTypeID) || [])
    .filter(item => Number(item.typeID) !== Number(hullTypeID) && Number(item.quantity) > 0)
    .map(item => ({ typeID: Number(item.typeID), quantity: Number(item.quantity) }));
}

// One faction's measurement against the cap, read from the live usage index.
function measure(usage, factionID, premiumIDs) {
  if (!usage || usage.state !== "available" || typeof usage.roster !== "function") {
    return { available: false, slots: 0, assigned: 0, cap: 0, over: 0, spareAllowance: SPARE_SHIPS,
      spareHullTypeID: 0, spareFit: [] };
  }
  const slots = usage.roster(factionID);
  let assigned = 0;
  for (const typeID of premiumIDs) assigned += usage.assignedHulls(factionID, typeID);
  const cap = premiumCap(slots);
  const spareHull = spareHullTypeID(usage, factionID, premiumIDs);
  return { available: true, slots, assigned, cap, over: Math.max(0, assigned - cap), spareAllowance: SPARE_SHIPS,
    spareHullTypeID: spareHull, spareFit: spareFitItems(usage, factionID, spareHull) };
}

// May a premium hull line start? `spares` counts the faction's premium hulls
// already in stock or in a spare line, faction-wide. `hullTypeID` and
// describe the line; a caller that passes no hull is asking only
// about the cap and the spare count.
function mayStartPremiumHull({ demandDriven, measurement, spares = 0, hullTypeID }) {
  if (demandDriven) return { allowed: true, reason: "REPLACES_ASSIGNED_PILOT" };
  if (!measurement?.available) return { allowed: false, reason: "PREMIUM_USAGE_UNAVAILABLE" };
  if (Number(spares) >= SPARE_SHIPS) return { allowed: false, reason: "PREMIUM_SPARE_HELD" };
  if (measurement.assigned > measurement.cap) return { allowed: false, reason: "PREMIUM_CAP_REACHED" };
  if (hullTypeID !== undefined) {
    if (!measurement.spareHullTypeID || Number(hullTypeID) !== Number(measurement.spareHullTypeID)) {
      return { allowed: false, reason: "PREMIUM_SPARE_OTHER_HULL" };
    }
    if (!measurement.spareFit?.length) return { allowed: false, reason: "PREMIUM_SPARE_FIT_UNKNOWN" };
  }
  return { allowed: true, reason: "PREMIUM_SPARE_SHIP", spare: true };
}

module.exports = { PREMIUM_SHARE, SPARE_SHIPS, SPARE_HULLS, premiumCap, premiumHullTypeIDs, spareHullTypeID,
  spareFitItems, measure, mayStartPremiumHull };
