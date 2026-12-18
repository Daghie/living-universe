"use strict";

const { getNextClusterDowntimeAtMs } = require("../_shared/clusterDowntime");
const TAKEN_HULL_FRACTION = 0.01;

function canDamageHub(system, factionID) {
  return Boolean(system?.isVulnerable && !system.transferAtMs && system.attackerID === factionID);
}

function captureDeadline(system, factionID, remainingHull, nowMs) {
  if (!canDamageHub(system, factionID) || !Number.isFinite(remainingHull) || remainingHull < 0 ||
      remainingHull > TAKEN_HULL_FRACTION + Number.EPSILON || !Number.isSafeInteger(nowMs) || nowMs < 0) return null;
  return getNextClusterDowntimeAtMs(nowMs, require("../../config").clusterDowntimeStarts);
}

module.exports = { canDamageHub, captureDeadline, TAKEN_HULL_FRACTION };