"use strict";

// The single implementation of "a flight has come out of a conflict encounter".
// `livingUniverseRuntime` delegates here rather than keeping its own copy: the two
// diverged once already, when a merge kept the runtime's inline body and left this
// file orphaned, so the mission-journey branch below lived in one of them and the
// suite covered the other.
//
// `port` is the runtime's side of the seam:
//   cleanupPhysicalFlight(flight)   despawn whatever the flight had in space
//   getRoute(routeID)               the route definition, or undefined
//   getState()                      the runtime state, for loss bookkeeping
//   getReplacementMs()              how long a lost virtual flight waits for a hull
//   syncActorSystem(flight)         move the flight's actors to its new system
//   markFlightDirty(flight)         queue the flight for persistence
//   returnMissionHome(flightID, ownerID, nowMs)   hand a mission flight back to its journey
//   authorities                     the flight-authority registry, asked which
//                                   owner settles this flight's losses itself
//
// The phase names below are written as literals rather than taken from the
// runtime's `PHASE`. They are persisted on the flight row, so they are part of
// the save format and not free to rename on either side.

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function snapshotFor(encounter, flight) {
  return encounter.participantSnapshots && encounter.participantSnapshots[flight.flightID] || {};
}

function restoreRouteIdentity(flight, snapshot) {
  flight.encounterID = null;
  flight.routeID = snapshot.routeID || flight.routeID;
  flight.dynamicRouteSpec = snapshot.dynamicRouteSpec || flight.dynamicRouteSpec;
  flight.routeClass = snapshot.routeClass || flight.routeClass;
  flight.riskBand = snapshot.riskBand || flight.riskBand;
}

function restoreFlightAfterConflict(port, flight, encounter, hasLosses, nowMs) {
  if (hasLosses && port.recoverGroup) {
    const snapshot = snapshotFor(encounter, flight);
    restoreRouteIdentity(flight, snapshot);
    port.recoverGroup(flight, nowMs);
    port.syncActorSystem(flight); port.markFlightDirty(flight);
    return;
  }
  if (hasLosses && port.authorities.handlesOwnConflictLoss(flight)) {
    // Retain the casualty node and loss proof instead of moving cargo home.
    const snapshot = snapshotFor(encounter, flight);
    port.cleanupPhysicalFlight(flight);
    restoreRouteIdentity(flight, snapshot);
    flight.currentNodeIndex = Number(snapshot.currentNodeIndex) || 0;
    flight.currentSystemID = Number(snapshot.currentSystemID) || flight.currentSystemID;
    flight.direction = Number(snapshot.direction) < 0 ? -1 : 1;
    flight.phase = String(snapshot.phase || "virtual_transit");
    flight.virtualTravel = null;
    port.authorities.preserveLossLocation(flight, nowMs, port.getState());
    port.syncActorSystem(flight);
    port.markFlightDirty(flight);
    return;
  }
  // Every escort, guard and hunt member leaves combat this way. Falling through to
  // the route-home branch below would orphan the journey's reservation.
  if (flight.missionJourney) {
    flight.encounterID = null;
    port.returnMissionHome(flight.flightID, flight.missionJourney.ownerID, nowMs);
    return;
  }
  const snapshot = snapshotFor(encounter, flight);
  port.cleanupPhysicalFlight(flight);
  restoreRouteIdentity(flight, snapshot);
  const route = port.getRoute(flight.routeID);
  if (hasLosses && route) {
    const homeNodeIndex = route.kind === "duty"
      ? 0
      : Math.max(0, Math.min(route.systemIDs.length - 1, toPositiveInt(flight.homeNodeIndex, 0)));
    flight.currentNodeIndex = homeNodeIndex;
    flight.currentSystemID = route.systemIDs[homeNodeIndex];
    flight.direction = homeNodeIndex === route.systemIDs.length - 1 ? -1 : 1;
    flight.phase = "docked";
    flight.virtualTravel = null;
    flight.nextTransitionAtMs = nowMs + port.getReplacementMs();
    flight.lastTransitionReason = "conflict-loss-replacement-scheduled";
  } else {
    flight.currentNodeIndex = Number(snapshot.currentNodeIndex) || 0;
    flight.currentSystemID = toPositiveInt(snapshot.currentSystemID, flight.currentSystemID);
    flight.direction = Number(snapshot.direction) < 0 ? -1 : 1;
    flight.phase = String(snapshot.phase || "docked");
    flight.virtualTravel = snapshot.virtualTravel || null;
    flight.nextTransitionAtMs = nowMs + Math.max(1_000, toFiniteNumber(snapshot.remainingTransitionMs, 1_000));
    flight.lastTransitionReason = "conflict-complete-route-resumed";
  }
  port.syncActorSystem(flight);
  port.markFlightDirty(flight);
}

module.exports = { restoreFlightAfterConflict };
