"use strict";

// One saved mover per fetching pilot. The existing journey engine owns gates,
// warp, tackle, observed materialization and native hull snapshots. The deadline
// queue contains active trips only, rebuilt by the existing fetch wave on load.
function createShipFetchTravel(d) {
  const queue = new d.DeadlineQueue();
  let mover;
  const travel = d.createTravel({ ...d.ports,
    getJourneyPath(source, target, flight) {
      const path = flight.shipFetchSystemIDs || [];
      const from = path.indexOf(Number(source)), to = path.indexOf(Number(target));
      return from >= 0 && to >= from ? path.slice(from, to + 1) : null;
    },
    validateJourneyPath: (flight, systemIDs) => d.canRoute(flight, systemIDs),
    getFlight: id => mover?.flightID === id ? mover : null,
    getRoute: () => mover && { routeID: mover.routeID, kind: "duty",
      stationID: mover.homeStationID, systemID: mover.homeSystemID, systemIDs: [mover.homeSystemID] },
    getMiningCargo: () => [], getEconomy: () => ({ actorCarriesFreight: () => false }),
    mark() {}, schedule() {}, sync() {}, detachRoaming() {}, resume() {},
    recordLosses(_runtime, flight) {
      // Only native confirmed outcomes authorize a loss. Absence never does.
      if (flight.entityIDs.some(id => !d.ports.getLiveEntities(d.ports.getSpaceRuntime(), flight)
        .some(entity => entity.itemID === id) && !d.ports.getStoredHull(id, flight))) {
        throw Error("SHIP_FETCH_HULL_EVIDENCE_PENDING");
      }
    },
  });
  function makeMover(actor, trip) {
    const parent = d.state().flights[actor.flightID] || {};
    const stationID = trip.phase === "outbound" ? trip.originStationID : trip.sourceStationID;
    const systemID = Number(d.world.getStationByID(stationID)?.solarSystemID);
    const flight = { flightID: `ship-fetch:${trip.token}:${trip.phase}`, capsuleerRecoveryID: `ship-fetch:${trip.token}`,
      capsuleerParentFlightID: actor.flightID, actorIDs: [actor.actorID], family: "traffic",
      homeCorporationID: actor.corporationID, homeFactionID: actor.factionID,
      homeStationID: stationID, homeSystemID: systemID,
      operationalBaseStationID: parent.operationalBaseStationID || trip.originStationID,
      routeID: `ship-fetch:${trip.token}`, currentSystemID: systemID, currentNodeIndex: 0,
      shipFetchSystemIDs: trip.phase === "outbound" ? [...trip.systemIDs] : [...trip.systemIDs].reverse(),
      direction: 1, phase: "docked", materialized: false, entityIDs: [], nextTransitionAtMs: trip.dispatchedAtMs };
    if (trip.phase === "outbound") {
      const profile = d.capsule();
      flight.shipFetchCapsule = { actorID: actor.actorID, flightID: actor.flightID,
        role: "shuttle", profileID: profile.profileID, doctrineID: profile.profileID,
        shipTypeID: profile.shipTypeID, shipName: "Capsule", pilot: actor.pilot,
        corporationID: actor.corporationID, factionID: actor.factionID,
        stockDrawn: true, stockReservationID: `ship-fetch-capsule:${trip.token}`,
        stockGeneration: actor.stockGeneration, currentSystemID: systemID };
    }
    return flight;
  }
  function track(actor, nowMs) { if (actor.fetch) queue.schedule(actor.actorID, nowMs); }
  function cleanup(actor, trip) {
    if (trip.mover) {
      if (d.pending(actor, trip)) return false;
      travel.hulls.capture(d.ports.getSpaceRuntime(), trip.mover);
      if (d.ports.cleanup(trip.mover) === false) return false;
      actor.liveEntityID = 0;
    }
    return true;
  }
  function advance(actor, trip, nowMs) {
    if (d.pending(actor, trip)) return false;
    mover = trip.mover ||= makeMover(actor, trip);
    const targetID = trip.phase === "outbound" ? trip.sourceStationID : trip.originStationID;
    if (!mover.missionJourney) {
      const station = d.world.getStationByID(targetID);
      const result = travel.journeys.assign(mover.flightID, { ownerID: trip.token, kind: "ship_fetch",
        destination: { systemID: Number(station?.solarSystemID), anchorID: targetID } }, nowMs);
      if (!result.success) {
        // C32: a trip flies only its saved road. A 1.0.1 road through high-sec is never ordered again, so a pirate's
        // leg is done by data, under the same watched/held test as a wing's way home.
        const systemID = Number(station?.solarSystemID);
        if (result.errorMsg !== "JOURNEY_ROUTE_UNAVAILABLE" ||
            !travel.journeys.goHomeByData(mover, systemID, nowMs, mover.shipFetchSystemIDs)) {
          trip.blocker = result.errorMsg; d.mark(actor); return false;
        }
        delete trip.blocker;
        // The mover's home moves with it: if the boarding after this leg is refused, the next try starts where it stands.
        mover.homeStationID = targetID; mover.homeSystemID = systemID;
        mover.currentSystemID = actor.currentSystemID = systemID; actor.state = "virtual"; d.mark(actor);
        return cleanup(actor, trip);
      }
    }
    // Fence the original trip/reservation and each prior movement before another
    // native side effect. A refused save keeps this same intent for retry.
    d.mark(actor);
    if (!d.checkpoint(nowMs)) { trip.blocker = "SHIP_FETCH_MOVEMENT_CHECKPOINT_PENDING"; return false; }
    travel.journeys.tick(d.ports.getSpaceRuntime(), mover, nowMs);
    actor.currentSystemID = mover.currentSystemID;
    actor.liveEntityID = mover.leadEntityID || 0;
    actor.state = mover.materialized ? "materialized" : "virtual";
    if (mover.shipFetchCapsule?.capsuleerProjectionID) actor.capsuleerProjectionID = mover.shipFetchCapsule.capsuleerProjectionID;
    d.mark(actor);
    if (mover.lastError) trip.blocker = mover.lastError; else delete trip.blocker;
    const arrived = mover.missionJourney?.status === "arrived";
    if (arrived && !cleanup(actor, trip)) return false;
    return arrived;
  }
  function boarded(actor, trip) {
    delete trip.mover;
    track(actor, trip.boardedAtMs);
  }
  function tick(state, nowMs, step) {
    const started = performance.now();
    for (let count = 0; count < 64 && performance.now() - started < 8; count++) {
      const next = queue.popDue(nowMs);
      if (!next) break;
      const actor = state.actors[next.key];
      if (!actor?.fetch) continue;
      step(actor);
      if (actor.fetch) queue.schedule(actor.actorID, nowMs + 1000);
    }
  }
  function recover(actor, nowMs) {
    const flight = actor.fetch?.mover;
    if (flight) {
      flight.materialized = false; flight.entityIDs = []; flight.leadEntityID = 0;
      travel.journeys.recover(flight, nowMs);
    }
    track(actor, nowMs);
  }
  return { advance, boarded, cleanup, track, tick, recover };
}
module.exports = { createShipFetchTravel };
