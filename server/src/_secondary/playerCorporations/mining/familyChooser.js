"use strict";

// Ore, ice or gas for one mining window (ice and gas mining, step 3). Pure.
// Decided 2026-11-12: no new occupations; the corp planner's
// demand plus each pilot's skills and ships decide what it mines.
//
// ships: the member's owned ships of its step (every variant) it can fly
//   with its trained skills: [{ hull, rung, families: Set|[] of "ore"|"ice"|"gas" }]
// shortfall: { minerals: { typeID: units }, iceProducts: { typeID: units } }
// activeHullID: the member's active ship, preferred among ships that mine a
//   family, so a member with one ore ship flies it as before.
//
// Returns the families to try this window, best first, each with the ship
// to fly: [{ family, ship }]. The window takes the first one that finds
// something to mine; a family with no ship is left out.
//   1. ice products short and an ice ship: ice;
//   2. minerals short and an ore ship: ore;
//   3. then ore, then ice (no shortfall, or the first choice found nothing);
//   4. gas last: only when no ore or ice ship, or nothing ore or ice is
//      reachable this window.

const ORDER = Object.freeze(["ore", "ice", "gas"]);

function total(map) {
  return Object.values(map || {}).reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
}

function familiesOf(ship) {
  const families = ship && ship.families;
  if (families instanceof Set) return families;
  return new Set(Array.isArray(families) ? families : []);
}

function chooseMiningFamilies({ ships = [], shortfall = {}, activeHullID = null } = {}) {
  const list = (Array.isArray(ships) ? ships : []).filter((ship) => ship && ship.hull);
  const shipFor = (family) => {
    const able = list.filter((ship) => familiesOf(ship).has(family));
    if (!able.length) return null;
    return able.find((ship) => activeHullID && ship.hull.hullID === activeHullID) || able[0];
  };
  const wanted = [];
  if (total(shortfall.iceProducts) > 0) wanted.push("ice");
  if (total(shortfall.minerals) > 0) wanted.push("ore");
  wanted.push(...ORDER);
  const out = [];
  for (const family of wanted) {
    if (out.some((entry) => entry.family === family)) continue;
    const ship = shipFor(family);
    if (ship) out.push({ family, ship });
  }
  return out;
}

module.exports = { chooseMiningFamilies };
