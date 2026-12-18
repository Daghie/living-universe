"use strict";

// Disposable derived answers for one synchronous, read-only planning slice.
// Drop the scope before an await or mutation. Nothing here grants station stock
// access, changes a fit, or retains an authoritative record beyond that slice.
function createFactionFreightTravel({ state, plan, authority, station, stationTransfer,
  pirateHomeTrip, findPaths }) {
  const crews = new WeakMap(), claims = new Map(), routes = new WeakMap(), validRoutes = new WeakMap(), paths = new Map();
  function hauler(flight) {
    if (!flight || typeof flight !== "object") return false;
    if (!crews.has(flight)) crews.set(flight, ["hauler", "convoy"].includes(flight.family) &&
      state.actors?.[flight.actorIDs?.[0]]?.role === "hauler");
    return crews.get(flight);
  }
  function owner(flight) {
    if (!hauler(flight) || !plan.baseFor(flight)) return null;
    return plan.corporation(flight.homeCorporationID);
  }
  function home(corporation) {
    const id = corporation.corporationID;
    if (!claims.has(id)) claims.set(id, new Set(corporation.pirateTerritory?.claimedSystemIDs || []));
    return claims.get(id);
  }
  function physical(route) {
    if (!route || typeof route !== "object") return false;
    if (validRoutes.has(route)) return validRoutes.get(route);
    const ids = route.systemIDs || [route.systemID], graph = authority().graph;
    let allowed = Array.isArray(ids) && ids.length > 0 &&
      (route.typedEdges == null || (Array.isArray(route.typedEdges) &&
        route.typedEdges.every(edge => edge?.kind === "stargate"))) &&
      ids.every((id, i) => graph.has(Number(id)) && (!i || stationTransfer(route) ||
        graph.get(Number(ids[i - 1]))?.includes(Number(id))));
    if (allowed && route.endpointStationIDs) allowed = Array.isArray(route.endpointStationIDs) &&
      route.endpointStationIDs.length === 2 && route.endpointStationIDs.every((id, i) =>
        Number(station(id)?.solarSystemID) === Number(ids[i ? ids.length - 1 : 0]));
    validRoutes.set(route, allowed);
    return allowed;
  }
  function allows(flight, route) { return Boolean(owner(flight) && physical(route)); }
  function domestic(flight, route) {
    const corporation = owner(flight);
    if (!corporation || !route || typeof route !== "object") return false;
    let byOwner = routes.get(route);
    if (!byOwner) routes.set(route, byOwner = new Map());
    if (byOwner.has(corporation.corporationID)) return byOwner.get(corporation.corporationID);
    const ids = route.systemIDs || [route.systemID];
    let allowed = false;
    if (plan.empireCorporation(corporation.corporationID)) {
      allowed = authority().allows(corporation.factionID, route);
    } else if (corporation.pirateTerritory && Array.isArray(ids) && pirateHomeTrip(home(corporation), ids)) {
      const graph = authority().graph;
      allowed = (route.typedEdges == null || (Array.isArray(route.typedEdges) &&
        route.typedEdges.every(edge => edge?.kind === "stargate"))) &&
        ids.every((id, i) => graph.has(Number(id)) && (!i || stationTransfer(route) ||
          graph.get(Number(ids[i - 1]))?.includes(Number(id))));
    }
    if (allowed && route.endpointStationIDs) allowed = Array.isArray(route.endpointStationIDs) &&
      route.endpointStationIDs.length === 2 && route.endpointStationIDs.every((id, i) =>
        Number(station(id)?.solarSystemID) === Number(ids[i ? ids.length - 1 : 0]));
    byOwner.set(corporation.corporationID, allowed);
    return allowed;
  }
  function path(flight, source, target) {
    const corporation = owner(flight);
    if (!corporation) return null;
    if (plan.empireCorporation(corporation.corporationID)) {
      return authority().area(corporation.factionID, source, Infinity).get(target) || null;
    }
    const claimed = home(corporation);
    if (!claimed.has(source) || !claimed.has(target)) return null;
    const key = `${corporation.corporationID}:${source}`;
    if (!paths.has(key)) paths.set(key, findPaths(authority().graph, source, claimed));
    return paths.get(key).get(target) || null;
  }
  return { hauler, domestic, allows, path };
}

module.exports = { createFactionFreightTravel };
