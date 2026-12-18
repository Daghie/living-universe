"use strict";

// An operation-scoped pickup permission, separate from warehouse transport.
// A stored lane proves this faction uses this station for this planet. Permit
// processed PI goods, including an old unloaded product after lane re-pointing;
// never raw resources, ships, minerals or goods at another station.
function createCollectionAccess({ lanes, products }) {
  const processed = new Set([...products].filter(row => row.tier > 0).map(row => Number(row.typeID)));
  const stations = new Map();
  for (const row of lanes) {
    const factionID = Number(row.factionID), stationID = Number(row.berthStationID), planetID = Number(row.planetID);
    if (![factionID, stationID, planetID].every(value => Number.isSafeInteger(value) && value > 0)) continue;
    const key = `${factionID}:${stationID}`;
    if (!stations.has(key)) stations.set(key, new Set());
    stations.get(key).add(planetID);
  }
  return {
    planetFor(factionID, stationID, typeID) {
      if (!processed.has(Number(typeID))) return null;
      const planets = stations.get(`${Number(factionID)}:${Number(stationID)}`);
      return planets?.size ? Math.min(...planets) : null;
    },
    allows(factionID, stationID, typeID, planetID) {
      return processed.has(Number(typeID)) &&
        (stations.get(`${Number(factionID)}:${Number(stationID)}`)?.has(Number(planetID)) || false);
    },
  };
}

module.exports = { createCollectionAccess };
