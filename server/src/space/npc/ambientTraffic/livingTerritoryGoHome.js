"use strict";

// b22 B3 (#390): where a flight goes when the territory check keeps refusing its saved route.
// Returns true when the flight was handled (and rescheduled), false when it must stay held and be tried again.
//   - no base: false (held; the caller has already logged and counted the refusal).
//   - materialized: never cleaned off the grid here. A live mission journey flies home with returnHome;
//     otherwise it holds until the flight is virtual, and then goes home.
//   - virtual: docked at its base on the first legal planned route of that base; with no legal route the
//     route id is kept, but the flight is still docked at the base rather than held in space.
function createTerritoryGoHome(d) {
  return function goHome(flight, nowMs) {
    const j = flight.missionJourney;
    if (j && j.ownerID && j.status !== "arrived" && d.returnHome(flight.flightID, j.ownerID, nowMs)?.success) return true;
    if (flight.materialized) return false;
    const base = d.baseFor(flight);
    if (!base) return false;
    const home = (base.routeIDs || []).map(id => d.routeByID(String(id))).find(def => def &&
      Number(def.systemIDs?.[0] ?? def.systemID) === Number(base.systemID) && d.allowsRoute(flight, def));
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
