"use strict";

// Sorties and loading take a front slice of the roster. Only its leading
// haulers have freight custody; an escort cannot contribute a cargo hold.
function cargoActorIDs(flight, livingState) {
  if (!["hauler", "convoy"].includes(flight?.family)) return [];
  const carriers = [];
  for (const actorID of flight.actorIDs || []) {
    if (livingState?.actors?.[actorID]?.role !== "hauler") break;
    carriers.push(actorID);
  }
  return carriers;
}

module.exports = { cargoActorIDs };
