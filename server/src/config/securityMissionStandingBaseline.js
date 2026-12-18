"use strict";

const baseline = require("./securityMissionStandingBaseline.json");
const corporationStanding = require("./securityMissionCorporationStanding.json");
const measured = require("./securityMissionStandingMeasured.json");

// Existing engine estimates. Matching Tranquility evidence takes priority.
const PROVISIONAL_COMPLETION_AGENT_RAW = Object.freeze({ 2: 0.014, 3: 0.02, 4: 0.028, 5: 0.036 });

function project(coefficients, baseLP) {
  return Object.fromEntries(["agentRaw", "corpRaw"].map((field) =>
    [field, Math.max(-1, Math.min(1, coefficients[field] * Math.max(0, baseLP)))]));
}

// A direct TQ packet outranks a screenshot-derived value.
function getMeasuredAgentRaw(mission, level) {
  const row = measured.dungeonsByID[mission?.killMission?.dungeonID];
  return row?.level === level ? row.agentRaw : undefined;
}

function getCompleted(mission, level, baseLP, corporationID) {
  const row = baseline.completedByDungeonID[mission?.killMission?.dungeonID];
  const dungeon = row?.level === level ? row : null;
  const provisionalAgentRaw = PROVISIONAL_COMPLETION_AGENT_RAW[level];
  const calibrated = dungeon ?? (provisionalAgentRaw === undefined
    ? project(baseline.completionCoefficientsPerBaseLP, baseLP)
    : { agentRaw: provisionalAgentRaw });
  const agentRaw = getMeasuredAgentRaw(mission, level) ?? calibrated.agentRaw;
  const sizeFactor = corporationStanding.sizeFactorByCorporationID[corporationID];
  const share = corporationStanding.shareByAgentLevel[level] ?? corporationStanding.projectedShareForHigherLevels;
  // Corporation size 1 is the fallback when neither size nor a captured rate is available.
  const corpRaw = sizeFactor > 0 ? agentRaw * share / sizeFactor : calibrated.corpRaw ?? agentRaw * share;
  return { agentRaw, corpRaw };
}

module.exports = { PROVISIONAL_COMPLETION_AGENT_RAW, getCompleted };
