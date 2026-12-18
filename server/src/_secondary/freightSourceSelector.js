"use strict";

const MAX_SOURCES = 4;
const order = (a, b) => Number(b.domestic) - Number(a.domestic) || a.jumps - b.jumps || b.quantity - a.quantity || a.source.stationID - b.source.stationID;

// Disposable station-pair answers, including refusals, shared across goods in
// one synchronous pass. Retain only four candidates per destination good.
function createFreightSourceSelector({ catalog, routePlanner, isStationTransfer, canHaulRoute = null }) {
  const stations = new Map(), routes = new Map();
  function station(id) {
    if (!stations.has(id)) stations.set(id, catalog.getStation(id));
    return stations.get(id);
  }
  function path(source, destination, factionID) {
    const key = `${factionID}:${source.stationID}:${destination.stationID}`;
    if (!routes.has(key)) {
      const routeSpec = routePlanner.buildRouteSpec(source, destination, factionID);
      routes.set(key, routeSpec && (!canHaulRoute || canHaulRoute(routeSpec, factionID))
        ? { routeSpec, domestic: Boolean(canHaulRoute?.domestic?.(routeSpec, factionID)), jumps: isStationTransfer(routeSpec) ? 0 : routeSpec.systemIDs.length - 1 } : null);
    }
    return routes.get(key);
  }
  return ({ sources, destinationStation, factionID, lendable, authorize }) => {
    const candidates = [];
    let routeMissing = false;
    for (const source of sources) {
      if (source.stationID === destinationStation.stationID) continue;
      const quantity = lendable(source);
      if (!(quantity > 0)) continue;
      const permission = authorize(source);
      if (!permission) continue;
      const sourceStation = station(source.stationID);
      const route = sourceStation && path(sourceStation, destinationStation, factionID);
      if (!route) { routeMissing = true; continue; }
      candidates.push({ source, sourceStation, quantity, ...route, ...permission });
      candidates.sort(order);
      if (candidates.length > MAX_SOURCES) candidates.pop();
    }
    return { candidates, routeMissing };
  };
}

module.exports = { createFreightSourceSelector, MAX_SOURCES };
