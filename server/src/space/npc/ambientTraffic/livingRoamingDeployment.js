"use strict";
const path = require("path");
const securityBands = require(path.join(__dirname, "../../securityBands"));
const { boundaryCamps } = require("../../../_secondary/pirateRoaming");
const factionPlacement = require("./livingFactionPlacementPolicy");

module.exports = function createRoamingDeployment({ getRoamingRouteCandidates, getRoamingGroupLimit, flightFamilies, isConflictFlightEligible, scaleOffGridActivityDurationMs, getTransitMs, getCrossingMs, toPositiveInt, deterministicUnit, toFiniteNumber, worldData, scaleRoamingRange }) {
  return function buildRoamingTaskGroupRows(state) {
    const routes = getRoamingRouteCandidates();
    if (routes.length <= 0) return [];
    const limit = getRoamingGroupLimit();
    const routeByID = new Map(routes.map(route => [route.routeID, route]));
    const eligible = Object.values(state && state.flights || {})
      .filter(flight => flight.family !== "police" && flight.pirateRole !== "scout" && !flight.missionJourney && flightFamilies.getFamily(flight.family)?.roams &&
        routeByID.has(flight.routeID) && isConflictFlightEligible(flight, state))
      .sort((a, b) => String(a.flightID).localeCompare(String(b.flightID)));
    const buckets = new Map();
    for (const flight of eligible) {
      const key = `${flight.homeCorporationID}|${flight.family}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(flight);
    }
    const flights = [];
    for (let layer = 0; flights.length < limit; layer++) {
      let added = false;
      for (const bucket of buckets.values()) {
        if (!bucket[layer] || flights.length >= limit) continue;
        flights.push(bucket[layer]);
        added = true;
      }
      if (!added) break;
    }
    const rows = [];
    const campsByRoute = new Map();
    const transitFallbackMs = scaleOffGridActivityDurationMs(
      getTransitMs() + getCrossingMs(),
      5_000,
    );
    for (const flight of flights) {
      const route = routeByID.get(flight.routeID);
      const factionID = toPositiveInt(flight.homeFactionID || flight.factionID, 0);
      const pilotRoles = (Array.isArray(flight.actorIDs) ? flight.actorIDs : [])
        .map(actorID => state.actors && state.actors[actorID])
        .filter(Boolean)
        .map(actor => String(actor.role || ""));
      const pirate = factionPlacement.PIRATE_FACTION_IDS.includes(factionID) &&
        pilotRoles.length > 0 && pilotRoles.every(role => role === "highsec_pirate");
      if (pirate && !campsByRoute.has(route.routeID)) {
        campsByRoute.set(route.routeID, boundaryCamps(route, worldData, securityBands.classifySystem));
      }
      const gateIDs = route.edges.map((edge) => toPositiveInt(edge.sourceGateID, 0) || "");
      const reverseGateIDs = route.edges.map(
        (edge) => toPositiveInt(edge.destinationGateID, 0) || "",
      );
      const transitMsByEdge = route.edges.map((_edge, edgeIndex) => {
        const variance = 0.85 + (
          deterministicUnit(route.routeID, edgeIndex, "roaming-transit") * 0.3
        );
        const centerMs = Math.max(5_000, Math.round(transitFallbackMs * variance));
        return {
          minMs: Math.max(5_000, Math.round(centerMs * 0.85)),
          maxMs: Math.max(5_000, Math.round(centerMs * 1.15)),
        };
      });
      const edgeWeights = route.edges.map((edge) => {
        if (pirate && route.offensiveSystemIDs) return 1.75;
        const sourceSecurity = toFiniteNumber(
          worldData.getSolarSystemByID(edge.sourceSystemID)?.security,
          1,
        );
        const destinationSecurity = toFiniteNumber(
          worldData.getSolarSystemByID(edge.destinationSystemID)?.security,
          1,
        );
        const security = Math.min(sourceSecurity, destinationSecurity);
        return security <= 0
          ? 2.5
          : !securityBands.isHighsecSecurityStatus(security)
            ? 1.75
            : security < 0.8
              ? 0.75
              : 0.25;
      });
      const sharedRoute = {
        routeID: route.routeID,
        systemIDs: [...route.systemIDs],
        gateIDs,
        reverseGateIDs,
        transitMsByEdge,
      };
      const timing = {
        initialDelay: scaleRoamingRange(5 * 60_000, 90 * 60_000, 15_000),
        dwell: scaleRoamingRange(60_000, 5 * 60_000, 5_000),
        transit: {
          minMs: Math.max(5_000, Math.round(transitFallbackMs * 0.8)),
          maxMs: Math.max(5_000, Math.round(transitFallbackMs * 1.25)),
        },
        camp: scaleRoamingRange(15 * 60_000, 90 * 60_000, 60_000),
        cooldown: scaleRoamingRange(15 * 60_000, 60 * 60_000, 60_000),
      };
      rows.push({ flight, route, spec: {
        groupID: `roaming_${flight.flightID}`,
        factionKey: String(factionID || flight.doctrineFactionKey || "unaffiliated"),
        coalitionKey: `faction:${factionID || 0}`,
        campaignID: String(route.campaignID || flight.campaignID || ""),
        doctrineKey: String(flight.spawnGroupID || ""),
        engagementRole: pirate ? "aggressor" : "defender",
        memberFlightIDs: [flight.flightID], hostileGroupIDs: [],
        directionPolicy: "deterministic", combatCapable: true, route: sharedRoute, timing,
        campPolicy: { enabled: pirate, probability: pirate ? 0.32 : 0,
          requireLocations: pirate,
          systemIDs: pirate ? route.offensiveSystemIDs || [] : [],
          locations: pirate ? campsByRoute.get(route.routeID) : [],
          edgeIndexes: route.edges.map((_edge, i) => i), edgeWeights },
        metadata: { family: flight.family,
          factionID: factionID || null,
          corporationID: flight.homeCorporationID || null,
          allegianceKey: `${factionID || 0}:${flight.homeCorporationID || 0}`,
          offensiveSystemIDs: route.offensiveSystemIDs,
          nullsecSystemIDs: route.offensiveSystemIDs ? route.systemIDs.filter(id =>
            Number(worldData.getSolarSystemByID(id)?.security) <= 0) : undefined,
          operationalBaseStationID: flight.operationalBaseStationID || null,
          riskBand: String(route.riskBand || "highsec"), playerNeutral: true },
      } });
    }
    return rows;
  }


}
