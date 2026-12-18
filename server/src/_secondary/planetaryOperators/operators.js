"use strict";

// P3: PI operators come out of each faction's travel block (the published
// shuttle/courier block of #189), never out of miners. The block's one courier
// and one shuttle fly the industry network wing; the rest are single-pilot
// shuttle packs, and those slots are what the operators take. Totals, combat
// packs, miners and employers are unchanged: a slot keeps its identity and its
// industry employer, and only its work changes.

function standaloneTravelSlots(row) {
  return Math.max(0, Math.trunc(Number(row?.shuttle) || 0) - 1);
}

// Pure slot plan over `populationFactionRoleTargets(target)`. It reports a
// shortfall instead of borrowing from any other block.
function allocatePiOperatorSlots(allocation, { operatorsPerFaction }) {
  const factions = {};
  for (const [factionID, row] of Object.entries(allocation.factions || {})) {
    const available = standaloneTravelSlots(row);
    const piOperators = Math.min(operatorsPerFaction, available);
    const after = { ...row, shuttle: row.shuttle - piOperators, pi_operator: piOperators };
    factions[factionID] = Object.freeze({ factionID: Number(factionID), requested: operatorsPerFaction,
      piOperators, shortfall: operatorsPerFaction - piOperators,
      blocker: piOperators < operatorsPerFaction ? "PI_OPERATOR_TRAVEL_SLOTS_EXHAUSTED" : null,
      before: Object.freeze({ ...row }), after: Object.freeze(after) });
  }
  return Object.freeze(factions);
}

const PACK = /^allocation:(\d+):shuttle:(\d+)$/;
function coverageKeyOf(flight) {
  return String(flight?.coverage?.key || flight?.coverageKey || "");
}

// #294 converts the preserved one-pilot travel places to haulers. Their
// historical slot keys retain PI authority; ordinary hauler packs have none.
function operatorSlot(flight) {
  if (flight?.coverageRole !== "shuttle" &&
      !(flight?.coverageRole === "hauler" && flight.actorIDs?.length === 1)) return null;
  const match = PACK.exec(coverageKeyOf(flight));
  if (!match || Number(match[1]) !== Number(flight.homeFactionID)) return null;
  return { operatorKey: match[0], packIndex: Number(match[2]), flightID: flight.flightID,
    corporationID: Number(flight.homeCorporationID) || 0, stationID: Number(flight.operationalBaseStationID) || 0 };
}

// Runtime: the operator slots are the faction's standalone shuttle packs in
// pack order. A saved designation is kept while its slot exists, so a pilot
// that dies and respawns as a capsuleer is still the same operator.
function designateOperators(flights, factionID, count, saved = []) {
  const slots = [];
  for (const flight of flights) {
    if (Number(flight.homeFactionID) !== Number(factionID)) continue;
    const slot = operatorSlot(flight);
    if (slot) slots.push(slot);
  }
  slots.sort((a, b) => a.packIndex - b.packIndex || String(a.flightID).localeCompare(String(b.flightID)));
  const byKey = new Map(slots.map(slot => [slot.operatorKey, slot]));
  const chosen = [];
  for (const key of saved) if (byKey.has(key) && chosen.length < count) chosen.push(byKey.get(key));
  for (const slot of slots) if (chosen.length < count && !chosen.includes(slot)) chosen.push(slot);
  return chosen;
}

module.exports = { allocatePiOperatorSlots, designateOperators, coverageKeyOf, standaloneTravelSlots, operatorSlot };
