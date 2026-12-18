"use strict";

// The guard wings of each faction, kept at the population owner's existing boundaries (load, dirty flight, scheduler,
// removal) exactly like planetaryOperators/operatorFlights: a help-call wave then visits only its faction's wings instead of
// every flight in the world. Memory only; membership is derived from two static fields (family, homeFactionID).
const GUARD_FAMILIES = new Set(["police", "defence"]);

// factionOf(flight): the guard's faction. A flight row carries homeFactionID; one that does not (an older save) falls back to its
// corporation's faction, which the host passes in.
function createGuardIndex(factionOf = flight => Number(flight.homeFactionID) || 0) {
  const factions = new Map(), byID = new Map();
  let source = null;
  function remove(id) {
    const factionID = byID.get(id), own = factions.get(factionID);
    own?.delete(id);
    if (own && own.size === 0) factions.delete(factionID);
    byID.delete(id);
  }
  function update(id, flight) {
    const factionID = flight && GUARD_FAMILIES.has(flight.family) ? Number(factionOf(flight)) || 0 : 0;
    if (byID.get(id) === factionID) return;
    remove(id);
    if (!factionID) return;
    let own = factions.get(factionID);
    if (!own) factions.set(factionID, own = new Set());
    own.add(id); byID.set(id, factionID);
  }
  return {
    // Bind the flights table (null on shutdown) and index every flight once.
    bind(flights) {
      source = flights || null;
      factions.clear(); byID.clear();
      if (source) for (const id of Object.keys(source)) update(id, source[id]);
    },
    update, remove,
    forFaction(factionID) {
      const own = factions.get(Number(factionID));
      if (!own || !source) return [];
      const list = [];
      for (const id of own) { const flight = source[id]; if (flight) list.push(flight); }
      return list;
    },
    size: () => byID.size,
  };
}

module.exports = { createGuardIndex, GUARD_FAMILIES };
