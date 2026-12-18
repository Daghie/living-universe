"use strict";

const ANOMIC_AGENT_LEVEL = 4;
// Native Anomic Agent, Team and Base mission IDs.
const ANOMIC_MISSION_IDS = Object.freeze([
  16087, 16089, 16090, 16091, 16092,
  16093, 16094, 16095, 16096,
  16152, 16153, 16154, 16168,
]);

function isAnomicMission(missionID) {
  return ANOMIC_MISSION_IDS.includes(Number(missionID));
}

module.exports = { ANOMIC_AGENT_LEVEL, ANOMIC_MISSION_IDS, isAnomicMission };
