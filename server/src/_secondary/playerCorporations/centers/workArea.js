"use strict";

// Operation centers (step 5): the systems a pilot works in. A pilot works
// within its base's radius, in systems whose shown security meets its hull's
// floor. Pure: the system graph and the securities are passed in.

const { shownSecurity } = require("./operationCenters");

const NO_FLOOR = -1.0;

const toId = (value) => Math.trunc(Number(value)) || 0;
// Security in whole tenths as the client shows it (0.45 reads as 0.5).
const tenthsOf = (security) => {
  const shown = shownSecurity(security);
  return Number.isNaN(shown) ? null : Math.round(shown * 10);
};

// area: { solarSystemID, radius, floor }. systemsInRange(systemID, radius) ->
// [{ systemID, jumps }] (the base system may or may not be in it).
// securityOf(systemID) -> raw security. Returns [{ systemID, jumps }]: the
// base system first, then the rest by jumps (ties by system ID), those with a
// shown security at or above the floor, compared in tenths as integers. A
// system whose security is unknown counts only when there is no floor (-1.0).
function systemsInArea(area, systemsInRange, securityOf) {
  const home = toId(area && area.solarSystemID);
  if (!home) return [];
  const radius = Math.max(0, Math.trunc(Number(area.radius)) || 0);
  const floor = Number.isFinite(Number(area.floor)) ? Number(area.floor) : NO_FLOOR;
  const floorTenths = Math.round(floor * 10);
  let found = [];
  try {
    found = systemsInRange(home, radius) || [];
  } catch (_) {
    found = [];
  }
  const byId = new Map([[home, 0]]);
  for (const entry of found) {
    const systemID = toId(entry && typeof entry === "object" ? entry.systemID : entry);
    if (!systemID || byId.has(systemID)) continue;
    const jumps = entry && typeof entry === "object" && Number.isFinite(Number(entry.jumps)) ? Number(entry.jumps) : radius;
    if (jumps > radius) continue;
    byId.set(systemID, jumps);
  }
  const allowed = (systemID) => {
    let raw = NaN;
    try {
      raw = Number(securityOf(systemID));
    } catch (_) {
      raw = NaN;
    }
    const value = tenthsOf(raw);
    return value === null ? floorTenths <= Math.round(NO_FLOOR * 10) : value >= floorTenths;
  };
  return [...byId].map(([systemID, jumps]) => ({ systemID, jumps }))
    .filter((entry) => allowed(entry.systemID))
    .sort((left, right) => (left.systemID === home ? -1 : right.systemID === home ? 1 : 0)
      || left.jumps - right.jumps || left.systemID - right.systemID);
}

module.exports = { systemsInArea, tenthsOf, NO_FLOOR };
