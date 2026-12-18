"use strict";

// Operation centers step 11a/11b: the industry hubs. A hub is a usable center (not
// lost, not decommissioned) with the manufacturing, research, refining or trade role. With no
// such center the HQ is the hub, so every caller keeps today's behaviour when
// the CEO set nothing. The default HQ entry carries every role, so it stays a
// hub next to the centers the CEO adds, until the CEO takes the role off it.

const ROLES = Object.freeze(["manufacturing", "research", "refining", "trade"]);
// The roles whose work (batches, research) runs at the hub itself.
const WORK_ROLES = Object.freeze(["manufacturing", "research"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function hubOf(center) {
  return {
    key: center.key,
    stationID: toPositiveInt(center.stationID, 0),
    officeID: toPositiveInt(center.officeID, 0) || null,
    solarSystemID: toPositiveInt(center.solarSystemID, 0),
    stationName: center.stationName || null,
    isHQ: Boolean(center.isHQ),
  };
}

// [{ key, stationID, officeID, solarSystemID, stationName, isHQ }], the HQ
// first, then by station ID. Empty only when `centers` is missing, unreadable
// or the corp has no HQ station (callers then run as before, at the HQ).
function industryHubs(centers, corporationID, role) {
  if (!centers || typeof centers.of !== "function" || !ROLES.includes(role)) return [];
  let list = [];
  try {
    list = centers.of(corporationID).centers || [];
  } catch (_) {
    return [];
  }
  const usable = list.filter((center) => toPositiveInt(center.stationID, 0) && Array.isArray(center.roles) &&
    center.roles.includes(role) && !center.lost && !center.decommissioned &&
    // Trade hubs stay at NPC stations (player structures S1).
    !(role === "trade" && center.isStructure) &&
    // A structure whose service for the role is offline is not a hub for it
    // (player structures S2: operationCenters puts offers on structure centers).
    !(center.isStructure && center.offers && center.offers[role] === false) &&
    // A structure under attack gets no new batches (player structures S3).
    !(center.isStructure && center.reinforced));
  const picked = usable.length ? usable : list.filter((center) => center.isHQ && toPositiveInt(center.stationID, 0));
  return picked.map(hubOf).sort((a, b) => (a.isHQ === b.isHQ ? a.stationID - b.stationID : a.isHQ ? -1 : 1));
}

// Whether any manufacturing or research hub is away from the HQ. False means
// the corp does all its industry at the HQ as before.
function hasRemoteHub(centers, corporationID) {
  return WORK_ROLES.some((role) => industryHubs(centers, corporationID, role).some((hub) => !hub.isHQ));
}

module.exports = { ROLES, hasRemoteHub, industryHubs };
