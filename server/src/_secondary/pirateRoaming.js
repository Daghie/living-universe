"use strict";

// Presence owns these indexes, including transit's arrival reservations. Read
// at most two other pirates; no tick-wide population scan or retained cache.
// Scout-response journeys are outside this kernel.
function createOccupancy(state) {
  const pirate = group => group.metadata?.family === "pirate";
  function count(systemID, self) {
    const seen = new Set();
    for (const prefix of ["pirate-system", "pirate-arrival"]) {
      for (const id of state.presenceIndex[`${prefix}:${systemID}`] || []) {
        if (id !== self) seen.add(id);
        if (seen.size >= 2) return 2;
      }
    }
    return seen.size;
  }
  return {
    canStart: group => !pirate(group) ||
      [group.route.systemIDs[0], group.route.systemIDs.at(-1)].some(id => count(id, group.groupID) < 2),
    crowded: group => pirate(group) && count(group.currentSystemID, group.groupID) >= 2,
    direction(group, preferred, starting = false) {
      if (!pirate(group)) return preferred;
      const route = group.route.systemIDs;
      const at = direction => starting ? (direction > 0 ? 0 : route.length - 1) : group.routeCursor + direction;
      const load = direction => count(route[at(direction)], group.groupID);
      const other = -preferred, index = at(other);
      return load(preferred) >= 2 && index >= 0 && index < route.length && load(other) < 2
        ? other : preferred;
    },
  };
}

function boundaryCamps(route, world, classify) {
  const locations = [];
  for (const systemID of new Set(route.systemIDs)) {
    if (classify(world.getSolarSystemByID(systemID)) !== "lowsec" ||
        (route.offensiveSystemIDs && !route.offensiveSystemIDs.includes(systemID))) continue;
    for (const gate of world.getStargatesForSystem(systemID)) {
      const gateToSystemID = Number(gate.destinationSolarSystemID);
      if (gate.itemID && classify(world.getSolarSystemByID(gateToSystemID)) === "highsec") {
        locations.push({ systemID, gateToSystemID, gateID: gate.itemID });
      }
    }
  }
  return locations;
}

module.exports = { createOccupancy, boundaryCamps };
