"use strict";

// Living Universe traffic on the star map, added to stock's own rows.
const activity = require("../services/map/livingMapActivity");

// Off-grid LU losses have no killmail; they count as ship kills (LU pilots are capsuleer-like).
function addKills(countsBySystemID, hours, nowMs, isPublicSystem) {
  for (const [systemID, count] of activity.listKillCounts(hours, nowMs)) {
    if (!isPublicSystem(systemID)) continue;
    const current = countsBySystemID.get(systemID) || { totalShipKills: 0, factionKills: 0, podKills: 0 };
    current.totalShipKills += count;
    countsBySystemID.set(systemID, current);
  }
}

function addJumps(stockRows, hours, nowMs, isPublicSystem) {
  const rows = new Map(stockRows.map(row => [row[0], [...row]]));
  for (const [systemID, count] of activity.listJumpCounts(hours, nowMs)) {
    if (!isPublicSystem(systemID)) continue;
    const row = rows.get(systemID) || [systemID, 0, 0, 0];
    row[1] += count;
    rows.set(systemID, row);
  }
  return [...rows.values()].sort((left, right) => left[0] - right[0]);
}

module.exports = { addJumps, addKills };
