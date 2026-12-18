"use strict";

// Duty routes change only when the runtime rebuilds or replaces its route
// definitions. Index that topology once, but evaluate live ownership, bases,
// territory and station policy every time a corporation asks. The returned
// permissions therefore have no lifetime beyond this synchronous call.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function count(work, key, amount = 1) {
  if (work && typeof work === "object") {
    work[key] = (work[key] || 0) + amount;
  }
}

function routeSummary(route) {
  return {
    routeID: route.routeID,
    systemID: toPositiveInt(route.systemID, 0),
    dutyAnchorID: toPositiveInt(route.dutyAnchorID, 0),
    resourceFamily: String(route.resourceFamily || "ore"),
    stationID: toPositiveInt(route.stationID, 0),
  };
}

function createMiningDutyRouteIndex(dependencies = {}) {
  const listRouteDefinitions = dependencies.listRouteDefinitions;
  const planFor = dependencies.planFor;
  const allowsRoute = dependencies.allowsRoute;
  const worldData = dependencies.worldData || null;
  if (typeof listRouteDefinitions !== "function" ||
      typeof planFor !== "function" ||
      typeof allowsRoute !== "function") {
    throw new Error("Mining duty route indexing requires routes and territory accessors.");
  }

  let indexed = null;

  function invalidate() {
    indexed = null;
  }

  function getIndex(work) {
    if (indexed) return indexed;
    count(work, "routeIndexBuilds");
    const all = [];
    const bySystemID = new Map();
    let ordinal = 0;
    for (const route of listRouteDefinitions()) {
      count(work, "routeRowsVisited");
      if (!route || route.kind !== "duty") continue;
      const entry = { route, summary: routeSummary(route), ordinal };
      ordinal += 1;
      all.push(entry);
      const systemID = entry.summary.systemID;
      if (!bySystemID.has(systemID)) bySystemID.set(systemID, []);
      bySystemID.get(systemID).push(entry);
    }
    const sorted = [...all]
      .sort((left, right) => left.summary.systemID - right.summary.systemID || left.ordinal - right.ordinal);
    indexed = { all, sorted, bySystemID };
    return indexed;
  }

  function listDutyRoutes(state, corporationID = 0, options = {}) {
    const work = options && options.work;
    const index = getIndex(work);
    if (!corporationID) {
      return index.sorted.map(entry => ({ ...entry.summary }));
    }

    const miners = [];
    const candidates = options.flightID ? [state?.flights?.[options.flightID]] : Object.values(state?.flights || {});
    for (const flight of candidates) {
      count(work, "flightRowsVisited");
      if (flight && flight.family === "miner" && flight.homeCorporationID === corporationID &&
          (!options.flightID || flight.flightID === options.flightID)) {
        miners.push(flight);
      }
    }
    if (miners.length === 0) return [];

    const plan = planFor(state);
    if (!plan || plan.present !== true) {
      return index.sorted.map(entry => ({ ...entry.summary }));
    }

    // allowsRoute currently depends on the employer and operational base, not
    // the individual hull. One representative per distinct base preserves the
    // answer while avoiding the same question once per miner in that wing.
    const representativeByBase = new Map();
    for (const miner of miners) {
      const stationID = toPositiveInt(miner.operationalBaseStationID, 0);
      if (!stationID) continue;
      const key = `${miner.homeCorporationID}:${stationID}`;
      if (!representativeByBase.has(key)) representativeByBase.set(key, miner);
    }
    count(work, "baseGroups", representativeByBase.size);

    const empireCorporation = typeof plan.empireCorporation === "function"
      ? plan.empireCorporation(corporationID)
      : null;
    const selected = new Map();
    for (const miner of representativeByBase.values()) {
      const base = typeof plan.base === "function"
        ? plan.base(miner.homeCorporationID, miner.operationalBaseStationID)
        : null;
      if (!base) continue;
      // Empire duty permission rejects a route outside the operational base's
      // system before any other policy check. Other territory plans may allow
      // a base's wider operating area, so retain the full route set for them.
      const candidates = empireCorporation
        ? index.bySystemID.get(toPositiveInt(base.systemID, 0)) || []
        : index.all;
      for (const entry of candidates) {
        count(work, "authorizationChecks");
        if (allowsRoute(state, miner, entry.route, worldData, plan)) {
          selected.set(String(entry.route.routeID), entry);
        }
      }
    }

    return [...selected.values()]
      .sort((left, right) => left.summary.systemID - right.summary.systemID || left.ordinal - right.ordinal)
      .map(entry => ({ ...entry.summary }));
  }

  return {
    invalidate,
    listDutyRoutes,
  };
}

module.exports = {
  createMiningDutyRouteIndex,
};
