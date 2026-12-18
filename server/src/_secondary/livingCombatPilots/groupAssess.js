"use strict";

// C1 - fight or leave (design sec 2): "are we, together, strong enough against EVERYTHING hostile on this grid?"
//
// The measure is the one help calls already use (livingProtectionRuntime power): a hull is worth
// sqrt(mass / 1e6) x (1 - max(damage, armorDamage)). Mass only - tech level, fit and size class
// do not count (owner, 29 Oct 2026). A hostile hull whose mass is unknown counts as the typical
// mass of its hull class, and as a frigate when even the class is unknown: never "unknown".
//
// Pure: callers pass hull records ({ typeID, mass?, damage?, armorDamage? }); this module reads
// no scene and keeps no per-grid state. The per-type base power is cached because it only
// changes when the ship type does; damage is read at assess time.

// Typical mass (kg) of a hull class rank: frigate, destroyer, cruiser, battlecruiser, battleship, capital.
const TYPICAL_MASS_BY_RANK = Object.freeze([1_200_000, 1_700_000, 11_000_000, 15_000_000, 98_000_000, 1_100_000_000]);
const FRIGATE_RANK = 0;

function clamp01(value) {
  const n = Number(value);
  return n > 0 ? Math.min(1, n) : 0;
}

function createGroupAssess(d = {}) {
  // typeID -> sqrt(mass / 1e6). One entry per ship type seen, never per hull.
  const basePowerByType = new Map();

  function typicalMass(typeID) {
    const rank = d.hullRank ? d.hullRank(typeID) : null;
    return TYPICAL_MASS_BY_RANK[Number.isInteger(rank) && rank >= 0 && rank < TYPICAL_MASS_BY_RANK.length
      ? rank : FRIGATE_RANK];
  }

  function basePower(hull) {
    const own = Number(hull && hull.mass);
    if (own > 0) return Math.sqrt(own / 1_000_000);
    const typeID = Math.trunc(Number(hull && hull.typeID)) || 0;
    let cached = typeID > 0 ? basePowerByType.get(typeID) : undefined;
    if (cached === undefined) {
      const mass = typeID > 0 && d.itemMass ? Number(d.itemMass(typeID)) : 0;
      cached = Math.sqrt((mass > 0 ? mass : typicalMass(typeID)) / 1_000_000);
      if (typeID > 0) basePowerByType.set(typeID, cached);
    }
    return cached;
  }

  function hullPower(hull) {
    return basePower(hull) * (1 - Math.max(clamp01(hull && hull.damage), clamp01(hull && hull.armorDamage)));
  }

  function sum(hulls) {
    let total = 0;
    for (const hull of hulls || []) total += hullPower(hull);
    return total;
  }

  // own: the group's armed hulls on the grid (friends on the grid count); hostile: everything
  // hostile to it there. Fight when own >= hostile (an empty hostile side is a fight: nothing to leave).
  function assess({ own, hostile }) {
    const ownPower = sum(own), hostilePower = sum(hostile);
    return { verdict: ownPower >= hostilePower ? "fight" : "leave", own: ownPower, hostile: hostilePower,
      n: (hostile || []).length };
  }

  return { hullPower, sum, assess, _testing: { basePowerSize: () => basePowerByType.size } };
}

module.exports = { createGroupAssess, TYPICAL_MASS_BY_RANK };
