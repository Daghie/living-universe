"use strict";

// One station per solar system (owner order 26/28 Nov 2026): every LU market order - phantom buys, Standard
// Market seed stock, faction bids and asks - sits at the system's MAIN TRADE station. That is the station the
// faction catalog already picks for the system (the region's regional hub, else the best name-kind score, then
// the lowest stationID: livingEconomyCatalog.getStationForSystem); a system the catalog skips falls back to the station
// with the most serviceIDs (pickByServices). Static data only, so the answer is the same
// on every boot. Systems with no stations have no main (nothing to pick).
// Plan: internal-docs/briefs/PLAN-market-one-station-20261128.md.

function toID(value) {
  const id = Math.trunc(Number(value));
  return id > 0 ? id : 0;
}

// Pure resolver. mainOfSystem: systemID -> stationID (0/null = unknown); systemOf: stationID -> systemID.
function createResolver({ mainOfSystem, systemOf }) {
  // Static data: one answer per system, computed once (isMainStation sits on the placing paths).
  const cache = new Map();
  const mainStationIDForSystem = (systemID) => {
    const system = toID(systemID);
    if (!cache.has(system)) cache.set(system, toID(mainOfSystem(system)));
    return cache.get(system);
  };
  // A station of an unknown system is its own main: it is never moved or refused.
  const mainStationIDOf = (stationID) => {
    const id = toID(stationID);
    if (!id) return 0;
    return mainStationIDForSystem(systemOf(id)) || id;
  };
  const isMainStation = (stationID) => {
    const id = toID(stationID);
    return id > 0 && mainStationIDOf(id) === id;
  };
  // stations: [{ stationID, solarSystemID }]. One move per non-main station of a system with a main station.
  const planMoves = (stations) => {
    const moves = [];
    for (const station of stations || []) {
      const from = toID(station && station.stationID);
      const system = toID(station && station.solarSystemID);
      const to = mainStationIDForSystem(system);
      if (from && to && from !== to) moves.push({ from_station_id: from, to_station_id: to, solar_system_id: system });
    }
    return moves.sort((a, b) => a.from_station_id - b.from_station_id);
  };
  return Object.freeze({ mainStationIDForSystem, mainStationIDOf, isMainStation, planMoves });
}

// Owner rule 'else the station with most services': a system the faction catalog has no row for (an excluded region)
// picks the station with the most serviceIDs, ties to the lowest stationID. stations: [{ stationID, serviceIDs }].
function pickByServices(stations) {
  let best = null;
  for (const station of stations || []) {
    const id = toID(station && station.stationID);
    if (!id) continue;
    const services = Array.isArray(station.serviceIDs) ? station.serviceIDs.length : 0;
    if (!best || services > best.services || (services === best.services && id < best.id)) best = { id, services };
  }
  return best ? best.id : 0;
}

let defaultResolver = null;
function resolver() {
  if (defaultResolver) return defaultResolver;
  // The named API (modApi), not engine paths: the secondary-mod boundary (modApi.test.js).
  const { livingEconomyCatalog: catalog, worldData } = require("../../modApi");
  defaultResolver = createResolver({
    mainOfSystem: (systemID) => catalog.getStationForSystem(systemID)?.stationID ||
      pickByServices(worldData.getStationsForSystem(systemID)),
    systemOf: (stationID) => worldData.getStationByID(stationID)?.solarSystemID || 0,
  });
  return defaultResolver;
}

module.exports = {
  createResolver,
  pickByServices,
  mainStationIDForSystem: (systemID) => resolver().mainStationIDForSystem(systemID),
  mainStationIDOf: (stationID) => resolver().mainStationIDOf(stationID),
  isMainStation: (stationID) => resolver().isMainStation(stationID),
  planMoves: (stations) => resolver().planMoves(stations),
};
