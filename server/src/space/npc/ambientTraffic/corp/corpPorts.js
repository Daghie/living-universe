"use strict";

// LANE A FOUNDATION (item 87) - the CORP port set for createMissionTravel.
//
// A corp flight is a mover OUTSIDE `state.flights` (precedent: livingCapsuleerRecovery's
// `capsuleer:<id>` mover): the journey engine serves it through `getFlight`, and every
// port the LU runtime would use to stamp identity, dirty LU save sets or schedule LU
// deadline queues is overridden here. Build conditions from REVIEW-87 ROUND 2:
//   C1: mark/schedule/sync are no-ops (the corp sim-row writer and the corp scheduler
//       own those), and getEconomy/getMiningCargo are empty.
//   C2: the spawn identity comes from the ACTOR shape, not from a port:
//       getFlightActors returns { factionID: 0, profileID: <corp row>, pilot:
//       { characterID, allianceID }, corporationID } and operatorID is `flight => corpID`.
//   F1/F2: adopt/recordLosses never stamp livingUniverseFlightID/capsuleer tokens and
//       never call the LU handleLoss; 73c is the only loss ledger (corpHulls.js).
//
// Frozen interface used by lanes B/C/D:
//   createCorpPorts({ ownerPorts, getFlight, getFlightActors, identity, physical, log })
//     -> a port object to spread OVER createExternalTravelPorts(owner) when building
//        the travel:  createMissionTravel({ ...ownerPorts, ...createCorpPorts(...) })
//   The caller (corpFlights.js) passes the flight map in through getFlight.

// C1: the travel engine's only economy read is "does this actor carry LU freight"
// (livingMissionTravel.js:56); a corp flight never carries the LU economy's cargo.
const NO_OP = Object.freeze({ actorCarriesFreight: () => false });

function createCorpPorts(d) {
  const getFlight = d.getFlight;
  const identity = d.identity;
  if (typeof getFlight !== "function") throw new TypeError("createCorpPorts requires getFlight");
  const actorOf = flight => (d.getFlightActors ? d.getFlightActors(flight) : []);
  const sourceRoute = typeof d.getRoute === "function" ? d.getRoute : null;
  // RV-87 finding 1: the REAL livingMissionJourney.assign calls d.getRoute(flight.routeID)
  // with the STRING route id (livingMissionJourney.js:163), not with the mover. Resolve
  // that string to the mover's own corpRoute first (the route book's miner/haul route, or
  // the role window's corp-duty route kept on the mover), then fall back to the injected
  // route source (the composition's route book). An object argument is still answered
  // from its corpRoute for callers that pass a mover.
  function routeOf(request) {
    if (request && typeof request === "object") {
      return request.corpRoute || (sourceRoute ? sourceRoute(request) : null);
    }
    const routeID = request == null ? "" : String(request);
    if (!routeID) return null;
    const mover = typeof d.getMoverByRouteID === "function" ? d.getMoverByRouteID(routeID) : null;
    if (mover && mover.corpRoute) return mover.corpRoute;
    return sourceRoute ? sourceRoute(routeID) : null;
  }

  return {
    // --- C1: no LU dirty set, no LU deadline queue, no LU ledger -----------------
    mark() {},
    schedule() {},
    sync() {},
    detachRoaming() {},
    resume() {},
    getEconomy: () => NO_OP,
    getMiningCargo: () => [],

    // --- the mover itself ---------------------------------------------------------
    getFlight,
    getFlightActors: flight => actorOf(flight),
    // C2: operatorID is a function of the flight, never a manager-level constant.
    operatorID: flight => Number(flight && flight.corpID) || 0,
    // A corp flight is always a mover the corp map knows; a stale id is not a flight.
    getRoute: routeOf,
    // 87 design §2: every corp flight spawn/transfer is its own operator kind.
    operatorKind: "player_corp_flight",

    // --- identity (C2/F1): the spawn reads these; no LU stamp anywhere -----------
    ...(identity ? {
      profileOf: identity.profileOf,
      hullOwnerOf: identity.hullOwnerOf,
      hullNameOf: identity.hullNameOf,
    } : {}),

    // --- physical admission: accounting only, never a hidden cap (owner Q3) ------
    // The corp hull state calls physical.reserve() for counters and materializes even
    // above the ordinary ceiling; corpFlights/corpHulls carry the rate-limited log.
    physical: d.physical || null,
  };
}

module.exports = { createCorpPorts };
