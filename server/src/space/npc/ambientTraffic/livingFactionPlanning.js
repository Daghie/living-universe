"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "./factionProductionOwners"));

function scope(corporationID) {
  const employer = employers.getEmployer(corporationID);
  return employer ? `faction:${employer.factionID}` : "legacy";
}
function groups(stations) {
  const result = new Map();
  for (const station of stations) {
    const key = scope(station.corporationID);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(station);
  }
  return result;
}
function inventoryKey(stationID, corporationID, typeID) {
  const owner = scope(corporationID);
  return `${owner}:station:${stationID}:${typeID}`;
}
// Specialist replacement deliveries belong to outpost logistics. Keep them out
// of the public-market freight planner so it cannot reserve or sell private stock.
const physicalRequirements = rows => rows.filter(row => !employers.getEmployer(row.corporationID));
module.exports = { scope, groups, inventoryKey, physicalRequirements };
