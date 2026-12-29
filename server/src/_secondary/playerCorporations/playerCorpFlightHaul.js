"use strict";

// LANE A2 (item 87 P1, owner Q6) - hauler, relocation and pod movers.
//
// A corp trip (courier, center haul, work trip, relocation, pod) used to be a
// virtual clock: TRIP_BASE_MS plus TRIP_PER_JUMP_MS (jobs/couriers). Item 87
// makes the trip a REAL flight on the corp mover (createCorpFlights, outside
// state.flights): the member undocks at its home station, flies the legal gate
// route to the destination, docks. The trip record is created WITH the flight
// plan and its arriveAtMs is the flight's own estimate
// (livingMissionJourney.timing(flight).etaMs over the corp route, with the
// member's own fitted hull through getState() - BC6). The flight is the truth:
// the record follows it, never a lerp; a slower flight makes a longer trip and
// never an unpaid one (owner Q2: pay per contract is unchanged).
//
// Only a DOCKED, idle mover is dispatched. Anything else (already flying, in
// an op, a lost hull) returns a refusal and the caller keeps its old clock
// (the trip still books, the member simply is not drawn flying it).
//
// FROZEN SHAPE (wiring + jobs/couriers + jobs/centerHauls use this):
//   createCorpHaulMover({ flights, routes, timing?, flightOf?, log, now })
//     planTrip({ characterID, kind, fromSystemID, fromStationID,
//                toSystemID, toStationID, ownerID?, at?, deadlineMs? })
//       -> { success: true, data: { startedAtMs, arriveAtMs, etaMs, routeIDs,
//            flightID, routeID } } | { success: false, errorMsg }
//     cancelTrip(characterID, ownerID, at?)   // return the mover home
//     isFlying(characterID) -> boolean

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCorpHaulMover(deps = {}) {
  const flights = deps.flights;
  // R4: clears a claim of a closed op (composition); absent = nothing is judged stale.
  const releaseStaleClaim = typeof deps.releaseStaleClaim === "function" ? deps.releaseStaleClaim : () => false;
  if (!flights || typeof flights.get !== "function" || typeof flights.assign !== "function") {
    throw new TypeError("createCorpHaulMover requires flights (createCorpFlights)");
  }
  const routes = deps.routes || null;
  // C97: (corporationID, fromSystemID, toSystemID) -> [[systemID...], ...], the corp's own way first, then shorter ones
  // (playerCorpHaulRoutes ways). Without it the route book and the journey each take the plain gate path.
  const waysOf = typeof deps.waysOf === "function" ? deps.waysOf : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const flightOf = typeof deps.flightOf === "function" ? deps.flightOf : (id) => flights.get(id);
  // The flight's own ETA (corpJourneys.timing). Interface v2 exports it as
  // flights.timing(characterID); the deps.timing hook and _testing.travel stay
  // for v1 bases and tests.
  const timing = typeof deps.timing === "function"
    ? deps.timing
    : (mover) => {
      const travel = flights._testing && typeof flights._testing.travel === "function" ? flights._testing.travel() : null;
      return travel && travel.journeys && typeof travel.journeys.timing === "function" ? travel.journeys.timing(mover) : null;
    };

  function timingOf(characterID, mover) {
    if (typeof flights.timing === "function") {
      try {
        const time = flights.timing(characterID);
        if (time && Number.isFinite(Number(time.etaMs))) return time;
      } catch (_error) {
        // fall through to the deps hook
      }
    }
    return timing(mover);
  }

  function docked(mover) {
    return !mover.phase || String(mover.phase) === "docked";
  }

  // The time a way would take by the flight's own clock (nothing is booked), or null when it cannot be read.
  function plannedMs(characterID, destination) {
    if (typeof flights.plannedTiming !== "function") return null;
    const time = flights.plannedTiming(characterID, destination);
    return time && Number(time.etaMs) > 0 ? Number(time.etaMs) : null;
  }

  // { characterID, kind, fromSystemID, fromStationID, toSystemID,
  //   toStationID, ownerID?, at?, deadlineMs? } -> { success, data | errorMsg }
  function planTrip(request = {}) {
    const characterID = toPositiveInt(request.characterID, 0);
    const fromSystemID = toPositiveInt(request.fromSystemID, 0);
    const toSystemID = toPositiveInt(request.toSystemID, 0);
    const toStationID = toPositiveInt(request.toStationID, 0);
    if (!characterID) return { success: false, errorMsg: "CORP_TRIP_NO_MEMBER" };
    if (!fromSystemID || !toSystemID) return { success: false, errorMsg: "CORP_TRIP_NO_SYSTEM" };
    const mover = flightOf(characterID);
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // Item 87 R12: a member held by a corp operation (opID claim) is never given
    // a haul: the trip would berth its rally journey and fly it off. The
    // planners skip such a member (freeHaulers); this is the backstop.
    if (mover.opID && !releaseStaleClaim(mover)) return { success: false, errorMsg: "CORP_FLIGHT_HELD_BY_OP" };
    const at = Number.isFinite(Number(request.at)) ? Number(request.at) : now();
    // Interface v2: a journey that ARRIVED (the leg before this one, a return
    // home) is berthed FIRST - a just-arrived mover is "holding", not docked,
    // so the old docked check would refuse it forever. An in-transit journey
    // is never dropped: the trip waits for it (the caller keeps its clock).
    const journeyStatus = mover.missionJourney ? String(mover.missionJourney.status || "") : "";
    if (journeyStatus && !["arrived", "returned"].includes(journeyStatus)) {
      return { success: false, errorMsg: "CORP_FLIGHT_IN_TRANSIT" };
    }
    if (journeyStatus && typeof flights.dockAt === "function") {
      const berthed = flights.dockAt(characterID, toPositiveInt(request.fromStationID, 0) || toPositiveInt(mover.stationID, 0), at);
      if (berthed && berthed.success === false) return berthed;
    }
    if (!docked(mover)) return { success: false, errorMsg: "CORP_FLIGHT_NOT_DOCKED" };
    let route = null;
    // Takes one way: the route book's route of it on the mover, and the same list for the journey (tripWay, only while
    // this order is made; never saved). A mover that stands elsewhere than the trip's start (P5 A1) flies from there.
    const standsAt = toPositiveInt(mover.currentSystemID, 0) || fromSystemID;
    function takeWay(systemIDs) {
      mover.tripWay = systemIDs;
      if (!routes) return true;
      route = routes.routeFor({
        characterID,
        homeSystemID: fromSystemID,
        homeStationID: toPositiveInt(request.fromStationID, 0) || toPositiveInt(mover.homeStationID, 0),
        dutySystemID: toSystemID,
        dutyStationID: toStationID,
        systemIDs: standsAt === fromSystemID ? systemIDs : null,
        at,
      });
      if (!route) return false;
      // v3 persists mover.corpRoute on the row; the route is set here before the
      // assign so a restart's first journey tick resolves its anchors.
      mover.corpRoute = route;
      mover.routeID = route.routeID;
      return true;
    }
    const destination = toStationID
      ? { systemID: toSystemID, anchorID: toStationID }
      : { systemID: toSystemID };
    const ways = waysOf ? waysOf(toPositiveInt(mover.corpID, 0), standsAt, toSystemID) : [];
    const deadlineMs = Number(request.deadlineMs) > 0 ? Number(request.deadlineMs) : 0;
    let assigned = null;
    try {
      if (!takeWay(ways[0] || null)) return { success: false, errorMsg: "CORP_ROUTE_UNAVAILABLE" };
      // C97: a trip with a deadline takes the first way that arrives in time; none does = the shortest.
      for (let next = 1; deadlineMs && next < ways.length; next += 1) {
        const takesMs = plannedMs(characterID, destination);
        if (takesMs !== null && at + takesMs <= deadlineMs) break;
        if (!takeWay(ways[next])) return { success: false, errorMsg: "CORP_ROUTE_UNAVAILABLE" };
      }
      assigned = flights.assign(characterID, {
        ownerID: String(request.ownerID || `corp_trip:${characterID}`),
        kind: String(request.kind || "corp_haul"),
        destination,
      }, at);
    } finally {
      delete mover.tripWay;
    }
    if (!assigned || assigned.success === false) {
      return assigned && assigned.success === false
        ? assigned
        : { success: false, errorMsg: "CORP_FLIGHT_ASSIGN_FAILED" };
    }
    const time = timingOf(characterID, mover);
    const etaMs = time && Number.isFinite(Number(time.etaMs)) ? Math.max(1, Math.trunc(Number(time.etaMs))) : 0;
    if (!(etaMs > 0)) {
      // The flight was ordered but its ETA is unreadable: undo it rather than
      // hand the job a made-up clock (the flight stays the truth).
      try { flights.returnHome(characterID, String(request.ownerID || `corp_trip:${characterID}`), at); } catch (_error) { /* the tick docks a stale flight */ }
      return { success: false, errorMsg: "CORP_FLIGHT_NO_ETA" };
    }
    if (log) log.info(`[PlayerCorpFlights] ${mover.flightID} trip ${request.kind || "corp_haul"} ${fromSystemID}->${toSystemID} eta ${etaMs} ms`);
    return {
      success: true,
      data: {
        startedAtMs: at,
        arriveAtMs: at + etaMs,
        etaMs,
        route: route ? [...route.systemIDs] : null,
        routeID: route ? route.routeID : (mover.routeID || null),
        flightID: mover.flightID,
      },
    };
  }

  function cancelTrip(characterID, ownerID, at = now()) {
    const mover = flightOf(toPositiveInt(characterID, 0));
    if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
    // Item 87 R12: an op-held member is not flown home by a haul cancel.
    if (mover.opID && !releaseStaleClaim(mover)) return { success: false, errorMsg: "CORP_FLIGHT_HELD_BY_OP" };
    return flights.returnHome(characterID, String(ownerID || `corp_trip:${characterID}`), at);
  }

  function isFlying(characterID) {
    const mover = flightOf(toPositiveInt(characterID, 0));
    return Boolean(mover && !docked(mover));
  }

  return Object.freeze({ cancelTrip, isFlying, planTrip });
}

module.exports = { createCorpHaulMover };
