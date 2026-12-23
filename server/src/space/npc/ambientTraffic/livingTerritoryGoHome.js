"use strict";

// b22 B3 (#390): where a flight goes when the territory check keeps refusing its saved route.
// Returns true when the flight was handled (and rescheduled), false when it must stay held and be tried again.
//   - no base: false (held; the caller has already logged and counted the refusal).
//   - materialized: never cleaned off the grid here. A live mission journey flies home with returnHome. FA-8 (owner
//     rule): any other visible ship warps to its base station and docks (d.visibleHome, livingFlightEscape
//     goHome) when the base lies in the system it stands in and a legal planned home route exists; otherwise it holds
//     in place as before (never a route outside the base's own legal ones, so C32 stays: a pirate never goes to high-sec).
//   - virtual: docked at its base on the first legal planned route of that base; with no legal route the
//     route id is kept, but the flight is still docked at the base rather than held in space.
function createTerritoryGoHome(d) {
  return function goHome(flight, nowMs, runtime) {
    const j = flight.missionJourney;
    if (j && j.ownerID && j.status !== "arrived" && d.returnHome(flight.flightID, j.ownerID, nowMs)?.success) return true;
    const base = d.baseFor(flight);
    const home = base && (base.routeIDs || []).map(id => d.routeByID(String(id))).find(def => def &&
      Number(def.systemIDs?.[0] ?? def.systemID) === Number(base.systemID) && d.allowsRoute(flight, def));
    if (flight.materialized) {
      // Base in this system: its station. Else the best station in the current system (0), then the ordinary virtual go-home.
      return Boolean(base && home && !flight.missionJourney && typeof d.visibleHome === "function" &&
        d.visibleHome(flight, Number(base.systemID) === Number(flight.currentSystemID) ? base.stationID : 0, nowMs, runtime) === true);
    }
    if (!base) return false;
    if (home) {
      flight.routeID = home.routeID;
      if (!home.dynamic) flight.dynamicRouteSpec = null;
    }
    flight.missionJourney = null;
    flight.currentSystemID = base.systemID;
    flight.currentNodeIndex = 0;
    flight.direction = 1;
    flight.phase = d.dockedPhase;
    flight.virtualTravel = null;
    flight.nextTransitionAtMs = nowMs + d.dwellMs();
    for (const actor of d.actors(flight)) actor.stockLocationStationID = base.stationID;
    d.syncActorSystem(flight);
    d.markDirty(flight);
    d.schedule(flight, nowMs);
    // b29: a station pick-up this hauler was flying cannot be flown from the base: free it now (no 30-min stall).
    if (typeof d.onSentHome === "function") {
      try { d.onSentHome(flight, nowMs); } catch (error) {
        d.log?.(`[LivingUniverse] flight ${flight.flightID} sent home: freeing its pick-up job failed ` +
          `(${String(error?.message || error)}); the 30-min collection stall deadline frees it instead`);
      }
    }
    return true;
  };
}

module.exports = { createTerritoryGoHome };
