"use strict";

// The Monitor's Requests view section for #260: one faction's PI operators,
// their planets and each lane's finite stock, with every blocker named.
//
// Persisted lanes are the truth (they survive restarts and include retired
// lanes still holding goods); the in-memory plan adds operator staffing and
// what the last plan could not cover. Read-only: copies, never live rows.

const PLANET_LIMIT = 40;

function section({ report, lanes, factionID, nowMs = Date.now(), catalog, names = {} }) {
  const name = (fn, id) => { try { return (fn && fn(id)) || null; } catch { return null; } };
  const plan = report?.plan || null;
  const planned = new Map((plan?.planets || []).map(row => [Number(row.planetID), row]));
  const planets = new Map();
  const totals = { lanes: 0, staffedLanes: 0, available: 0, produced: 0, picked: 0, retiredWithStock: 0 };
  for (const lane of (lanes || []).filter(row => Number(row.factionID) === Number(factionID))
    .sort((a, b) => a.planetID - b.planetID || a.lane - b.lane)) {
    const id = Number(lane.planetID), info = planned.get(id) || {};
    if (!planets.has(id)) {
      planets.set(id, { planetID: id, planetName: name(names.planetName, id),
        planetTypeID: Number(lane.planetTypeID), planetTypeName: catalog?.planetType(lane.planetTypeID)?.name || null,
        systemID: Number(lane.systemID), systemName: name(names.systemName, lane.systemID),
        berthStationID: Number(lane.berthStationID), berthName: name(names.stationName, lane.berthStationID),
        outsideTerritory: Boolean(lane.outsideTerritory), corridor: Boolean(info.corridor), jumps: info.jumps ?? null,
        operatorKey: lane.operatorKey || null, lanes: [] });
    }
    planets.get(id).lanes.push({ laneID: lane.laneID, lane: Number(lane.lane), typeID: Number(lane.typeID),
      typeName: catalog?.product(lane.typeID)?.name || name(names.typeName, lane.typeID),
      pendingTypeID: lane.pendingTypeID || null, available: Number(lane.available) || 0, capUnits: Number(lane.capUnits) || 0,
      produced: Number(lane.produced) || 0, picked: Number(lane.picked) || 0, undelivered: Number(lane.undelivered) || 0,
      staffed: Boolean(lane.staffed),
      retired: Boolean(lane.retired), lastBlocker: lane.retired ? "PI_LANE_RETIRED" : lane.lastBlocker || null,
      accruedThroughMs: Number(lane.accruedThroughMs) || 0, lastReceiptID: lane.lastReceiptID || null });
    totals.lanes++;
    if (lane.staffed && !lane.retired) totals.staffedLanes++;
    totals.available += Number(lane.available) || 0;
    totals.produced += Number(lane.produced) || 0;
    totals.picked += Number(lane.picked) || 0;
    if (lane.retired && Number(lane.available) > 0) totals.retiredWithStock++;
  }
  const rows = [...planets.values()];
  return {
    available: true, factionID: Number(factionID), recordedAtMs: report?.lastPassAtMs || null,
    bootAtMs: report?.bootAtMs || null, plannedAtMs: plan?.plannedAtMs || null,
    planAgeMs: plan ? Math.max(0, nowMs - plan.plannedAtMs) : null,
    blocker: plan?.blocker || null, requested: plan?.requested ?? report?.config?.operatorsPerFaction ?? null,
    shortfall: plan?.shortfall ?? null,
    operators: (plan?.operators || []).map(row => ({ operatorKey: row.operatorKey, flightID: row.flightID,
      corporationID: row.corporationID, staffed: row.staffed, blocker: row.blocker || null,
      planets: rows.filter(planet => planet.operatorKey === row.operatorKey).length })),
    hubStationID: plan?.hubStationID || null, hubName: plan?.hubStationID ? name(names.stationName, plan.hubStationID) : null,
    blocked: (plan?.blocked || []).map(row => ({ ...row })), missingNames: [...(plan?.missingNames || [])],
    idleLanes: plan?.idleLanes ?? null,
    planets: rows.slice(0, PLANET_LIMIT), more: Math.max(0, rows.length - PLANET_LIMIT), totals,
    rates: report?.config ? { lanesPerPlanet: report.config.lanesPerPlanet, laneUnitsPerHour: report.config.laneUnitsPerHour,
      maxLanesPerPass: report.config.maxLanesPerPass } : null,
    work: report?.work ? { ...report.work } : null,
  };
}

// Hook for the Monitor bridge: adds `planetaryOperators` to a Requests block.
// A failure here never costs the rest of the view.
function attach(block, { factionID, nowMs, names, source } = {}) {
  if (!block || !(Number(factionID) > 0)) return block;
  try {
    const runtime = source || require("./runtime").getDefault();
    const lanes = runtime.lanes(factionID);
    block.planetaryOperators = lanes === null
      ? { available: false, reason: "No economy pulse has run the planetary operators since the server started." }
      : section({ report: runtime.report(factionID), lanes, factionID, nowMs, names,
        catalog: require("./catalog").defaultCatalog() });
  } catch (error) {
    block.planetaryOperators = { available: false, reason: error.message };
  }
  return block;
}

module.exports = { section, attach, PLANET_LIMIT };
