"use strict";

// How much of each PI good the corp keeps (PI phase 3): the plans' demand
// plus a surplus of what the PI pilots make, like the stockpile kits.
//
// createPiTargets({ eveJs }) -> {
//   expand(demand) -> { [typeID]: qty }   // demand plus what P3 and P4 goods import
//   targetsFor({ demand, perWeek, weeks, have? }) -> [{ typeID, tier, demand,
//       surplus, target, have, short }]
// }
//
// demand: { [typeID]: units } the plans need. P3 and P4 goods are made on
// factory planets that import their inputs, so their demand walks down the
// schematics to the inputs (P4 -> P3 -> P2 and P1). P2 and P1 stop there: an
// extraction planet makes those from its own P0.
// perWeek: { [typeID]: units a week } what the PI pilots' colonies make now.
// surplus = weeks x perWeek: kept even when no plan wants the good. target =
// demand + surplus.

const FACTORY_TIER = 3;
const MAX_DEPTH = 6;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createPiTargets(deps = {}) {
  const { eveJs } = deps;
  if (!eveJs) throw new TypeError("createPiTargets requires eveJs");

  // Demand for the inputs of every factory-tier good, down to P2 and P1.
  function expand(demand = {}) {
    const total = {};
    function add(typeID, quantity, depth) {
      const id = toPositiveInt(typeID, 0);
      const wanted = Math.ceil(Number(quantity) || 0);
      if (!id || wanted <= 0) return;
      total[id] = (total[id] || 0) + wanted;
      const tier = eveJs.commodityTier(id);
      if (tier === null || tier < FACTORY_TIER || depth >= MAX_DEPTH) return;
      const schematic = eveJs.schematicFor(id);
      if (!schematic) return;
      const output = (schematic.outputs || []).find((entry) => toPositiveInt(entry && entry.typeID, 0) === id);
      const perCycle = toPositiveInt(output && output.quantity, 0);
      if (!perCycle) return;
      const cycles = Math.ceil(wanted / perCycle);
      for (const input of schematic.inputs || []) add(input.typeID, cycles * toPositiveInt(input.quantity, 0), depth + 1);
    }
    for (const [typeID, quantity] of Object.entries(demand || {})) add(typeID, quantity, 0);
    return total;
  }

  function targetsFor({ demand = {}, perWeek = {}, weeks = 2, have = {} } = {}) {
    const wanted = expand(demand);
    const keep = Math.max(0, Number(weeks) || 0);
    const ids = new Set([...Object.keys(wanted), ...Object.keys(perWeek || {})].map(Number).filter((id) => id > 0));
    const rows = [];
    for (const typeID of ids) {
      const needed = wanted[typeID] || 0;
      const surplus = Math.ceil(keep * Math.max(0, Number(perWeek && perWeek[typeID]) || 0));
      const target = needed + surplus;
      if (target <= 0) continue;
      const held = Math.max(0, Math.floor(Number(have && have[typeID]) || 0));
      rows.push({
        typeID,
        tier: eveJs.commodityTier(typeID),
        demand: needed,
        surplus,
        target,
        have: held,
        short: Math.max(0, target - held),
      });
    }
    return rows.sort((a, b) => (b.tier || 0) - (a.tier || 0) || a.typeID - b.typeID);
  }

  return Object.freeze({ expand, targetsFor });
}

module.exports = { createPiTargets, FACTORY_TIER };
