"use strict";

// b30.4 (N1): fits that carry a deep-core strip miner replace the old mining modules. A hull issued
// BEFORE that change keeps the items it was issued with; it may still depart (grace rule): the issued
// fit and today's fit are the same fit if they differ only in mining modules and mining crystals.
// It is refitted to the new fit at its next issue. Every other item (hull, tank, rigs, drones,
// ammunition) must still match, so nothing else is loosened. Faction deployment stock only.

// Mining laser (54), strip miner (464), frequency mining laser (483: Modulated Strip Miner II and the
// deep-core strip miner live here), crystals (482 ordinary, 663 Mercoxit). Pinned by the N1 row.
const MINING_GROUP_IDS = new Set([54, 464, 483, 482, 663]);

function createLegacyMiningFit(deps = {}) {
  const groupOf = deps.groupOf ||
    (typeID => require("../modApi").itemTypeRegistry.resolveItemByTypeID(typeID)?.groupID);
  const memo = new Map();
  function isMining(typeID) {
    const id = Number(typeID) || 0;
    if (!memo.has(id)) memo.set(id, MINING_GROUP_IDS.has(Number(groupOf(id))));
    return memo.get(id);
  }
  const rest = items => (items || []).filter(item => !isMining(item.typeID));
  // Ordinary mining modules only differ in kind, so the issued hull must still carry at least one.
  const hasMining = items => (items || []).some(item => isMining(item.typeID));
  // `same(full, issued)` is the caller's exact-or-drone-shortage comparison, applied to the rest.
  return function sameApartFromMining(fitItems, issuedItems, same) {
    return hasMining(fitItems) && hasMining(issuedItems) && same(rest(fitItems), rest(issuedItems));
  };
}

module.exports = { createLegacyMiningFit, MINING_GROUP_IDS };
