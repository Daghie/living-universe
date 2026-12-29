"use strict";

const baseline = require("./distributionMissionLevels.json");

// A row applies only while the client mission still has the name, template and courier objective it
// was matched on; a catalog change drops the mission from every distribution pool instead of offering
// it at a level that was established for different cargo.
function getRow(mission, catalog = baseline) {
  const row = catalog.missionsByID?.[mission?.missionID];
  return row && row.nameID === mission.nameID && row.contentTemplate === mission.contentTemplate &&
    row.objectiveTypeID === Number(mission.courierMission?.objectiveTypeID || 0) &&
    row.objectiveQuantity === Number(mission.courierMission?.objectiveQuantity || 0)
    ? row : null;
}

function isOfferedAtLevel(mission, agentLevel, catalog = baseline) {
  return Boolean(getRow(mission, catalog)?.agentLevels.includes(Number(agentLevel)));
}

// Distribution chains the generated security chain table has no rows for; same row shape and the
// same identity check as securityMissionChains.getPart.
function getChainPart(mission, catalog = baseline) {
  const row = catalog.chainsByMissionID?.[mission?.missionID];
  return row && row.nameID === mission.nameID && row.contentTemplate === mission.contentTemplate &&
    row.dungeonID === Number(mission.killMission?.dungeonID || 0) &&
    ["factionID", "corporationID", "agentTypeID"].every((field) => row[field] === Number(mission[field] || 0))
    ? row : null;
}

// Candidate order at a branch point, where evidence names the standard version; null otherwise.
function getChainNextOverride(missionID, agentLevel, catalog = baseline) {
  const ids = catalog.chainNextOverrides?.[missionID]?.[agentLevel];
  return Array.isArray(ids) ? [...ids] : null;
}

module.exports = { getRow, isOfferedAtLevel, getChainPart, getChainNextOverride };
