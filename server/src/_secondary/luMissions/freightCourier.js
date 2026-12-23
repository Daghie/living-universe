"use strict";

// b27 P4: freight courier missions, cosmetic first. A real Distribution agent at a station that LU faction
// freight leaves from offers a stock courier mission along that real route: the drop-off is the route's
// destination and the cargo is the good LU hauls there. The stock courier flow does the rest (cargo in
// the pickup hangar at accept, hand-in at the drop-off, the stock courier reward, LP and standing).
// No faction stock or money moves yet (Tier A of the 7 Nov design); a later tier may reserve the route.
//
// Exploit bound: the cargo is created at accept like every stock courier's, so its market value is
// capped per level; accepting, selling the cargo and quitting (stock standing penalty) never beats the run.
// Cost: the route board is rebuilt in the 5-minute sweep from one pass over the active freight jobs.

const { FREIGHT_COURIER_SHELL, fillCourierShell } = require("./shells");

const KIND = "freightCourier";
// Per agent level: the most cargo volume (m3; EVE keeps L1/L2 couriers small) and cargo value (ISK).
const LEVEL_CAPS = Object.freeze({
  1: { volumeM3: 450, cargoValueISK: 50000, highSecOnly: true },
  2: { volumeM3: 450, cargoValueISK: 150000, highSecOnly: true },
  3: { volumeM3: 5000, cargoValueISK: 500000, highSecOnly: false },
  4: { volumeM3: 15000, cargoValueISK: 1500000, highSecOnly: false },
  5: { volumeM3: 30000, cargoValueISK: 3000000, highSecOnly: false },
});
const HIGH_SEC = 0.45;
const MAX_SOURCES = 256;
const MAX_ROUTES_PER_SOURCE = 8;

function createFreightCourier({ economy, itemVolume, stationSecurity, settings, log = null }) {
  let bySource = new Map(); // sourceStationID -> routes
  const counters = { offers: 0, routes: 0, sources: 0, sweeps: 0 };

  function eligibleRoutes(agentRecord) {
    const caps = LEVEL_CAPS[agentRecord.level];
    if (!caps) return [];
    return (bySource.get(Number(agentRecord.stationID)) || []).filter((route) =>
      route.factionID === Number(agentRecord.factionID) &&
      (!caps.highSecOnly || Number(stationSecurity(route.destinationStationID)) >= HIGH_SEC));
  }

  function claims(agentRecord) {
    if (!settings().enabled || !agentRecord || agentRecord.isInSpace === true) return false;
    if (agentRecord.missionKind !== "courier") return false;
    return eligibleRoutes(agentRecord).length > 0;
  }

  function offer(agentRecord, characterID, nowMs, past) {
    const routes = eligibleRoutes(agentRecord);
    if (!routes.length) return null;
    const caps = LEVEL_CAPS[agentRecord.level];
    const loads = [];
    for (const route of routes) {
      const volume = Math.max(0.0001, Number(itemVolume(route.typeID) || 0));
      const quantity = Math.min(route.quantity, Math.floor(caps.volumeM3 / volume),
        Math.floor(caps.cargoValueISK / route.priceISK));
      if (quantity > 0) loads.push({ route, quantity });
    }
    if (!loads.length) return null;
    // C25: the saved mission sequence rises with every new mission, so the offer asked for right after one
    // takes another route with a load, also after a restart. No memory: it would drift from the sequence.
    const n = Number(past?.sequence) || 0;
    const { route, quantity } = loads[Math.abs((Number(characterID) * 31 + n) % loads.length)];
    counters.offers += 1;
    return fillCourierShell(FREIGHT_COURIER_SHELL, {
      typeID: route.typeID, quantity, dropoffStationID: route.destinationStationID,
    });
  }

  async function sweep() {
    if (!settings().enabled) return;
    const next = new Map();
    for (const route of economy().listFreightRoutes()) {
      const list = next.get(route.sourceStationID) || [];
      if (!next.has(route.sourceStationID)) {
        if (next.size >= MAX_SOURCES) continue;
        next.set(route.sourceStationID, list);
      }
      if (list.length < MAX_ROUTES_PER_SOURCE) list.push(route);
    }
    bySource = next;
    counters.sweeps += 1;
    counters.sources = next.size;
    counters.routes = [...next.values()].reduce((sum, list) => sum + list.length, 0);
    if (log) log.info(`[LuMissions] freight routes sources=${counters.sources} routes=${counters.routes}`);
  }

  function stats() {
    return { ...counters };
  }

  return { kind: KIND, shells: [FREIGHT_COURIER_SHELL], claims, offer, sweep, stats };
}

module.exports = { KIND, LEVEL_CAPS, createFreightCourier };
