"use strict";

const { DEFAULTS } = require("./planetaryOperators/config");
const { standaloneTravelSlots } = require("./planetaryOperators/operators");

// Retain the existing PI operator limit and its historical standalone places.
// These pilots become haulers, but keep one-pilot flights and their slot keys.
function preservedTravelPacks(row) {
  return Math.min(DEFAULTS.maxOperatorsPerFaction, standaloneTravelSlots(row));
}

// Fresh worlds give the former shuttle and courier places to hauler packs. Keep
// the historical allocation available for saved populations and their audits.
function allocationForState(allocation, state) {
  if (state.shuttleHaulersVersion !== 1) return allocation;
  const convert = row => ({ ...row, shuttle: 0, courier: 0,
    hauler: row.hauler + row.shuttle + row.courier });
  const blocks = (row, count) => ({ ...row, travel: row.travel - count,
    hauling_market: row.hauling_market + count });
  return {
    ...allocation,
    roles: convert(allocation.roles),
    blocks: blocks(allocation.blocks, allocation.roles.shuttle + allocation.roles.courier),
    factions: Object.fromEntries(Object.entries(allocation.factions).map(([id, row]) => [id, convert(row)])),
    factionBlocks: Object.fromEntries(Object.entries(allocation.factionBlocks).map(([id, row]) => [
      id, blocks(row, allocation.factions[id].shuttle + allocation.factions[id].courier),
    ])),
  };
}

module.exports = { allocationForState, preservedTravelPacks };
