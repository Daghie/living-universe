"use strict";

// Undock, warp across the system, dock again -- the leg the gate-to-gate route
// machines have no move for.
//
// This is generic: any flight on a `station_transfer` route uses it. Both tick
// machines used to open by asking whether the flight was a manufacturer
// research flight, so anything else fell through to the native machine even on
// a route built for this. The route kind is the only gate now.
const VIRTUAL = "virtual_station_transfer";
const KIND = "station_transfer";

// A same-system station hop as the route planner sees it: two nodes in one
// system, no gate between them. The planner owns validation and construction --
// this only names the spec. It used to carry a `stationTransfer: true` flag and
// be injected into the planner past its own checks.
//
// The route ID keeps its `manufacturer_` prefix because it is persisted on
// flight rows, so renaming it would strand every flight already on one.
function buildRoute(origin, destination) {
  if (!origin || !destination || Number(origin.systemID) !== Number(destination.systemID) ||
      Number(origin.stationID) === Number(destination.stationID) || !(Number(origin.systemID) > 0) ||
      !(Number(origin.stationID) > 0) || !(Number(destination.stationID) > 0)) return null;
  return { routeID: `manufacturer_station_${origin.stationID}_${destination.stationID}`,
    dynamic: true, systemIDs: [Number(origin.systemID), Number(origin.systemID)],
    endpointStationIDs: [Number(origin.stationID), Number(destination.stationID)],
    routeClass: "local", riskBand: "local", allowedLogisticsClasses: [], warpLegsAU: null };
}

const isStationTransfer = (route) => route?.kind === KIND;

// What makes a freight spec a station hop rather than a gate route: two nodes,
// one system, two different stations. The planner asks this and then does its
// own endpoint resolution -- nothing here decides a route is valid.
function isStationTransferSpec(spec) {
  const systemIDs = spec?.systemIDs, stationIDs = spec?.endpointStationIDs;
  if (!Array.isArray(systemIDs) || systemIDs.length !== 2) return false;
  if (!Array.isArray(stationIDs) || stationIDs.length !== 2) return false;
  return Number(systemIDs[0]) > 0 && Number(systemIDs[0]) === Number(systemIDs[1]) &&
    Number(stationIDs[0]) > 0 && Number(stationIDs[1]) > 0 &&
    Number(stationIDs[0]) !== Number(stationIDs[1]);
}

function createStationTransfer(port) {
  function heldDeparture(flight, nowMs) {
    const routeID = flight.routeID;
    return Boolean(port.holdProtection?.(flight, nowMs) || flight.routeID !== routeID);
  }
  function arrive(route, flight, nowMs) {
    flight.currentNodeIndex = flight.direction > 0 ? 1 : 0;
    port.settleAtStation(route, flight, nowMs, "manufacturer-station-transfer-arrived");
  }

  function virtualize(runtime, route, flight, nowMs, reason) {
    port.cleanupPhysicalFlight(flight);
    const from = route.stations[flight.direction > 0 ? 0 : 1];
    const to = route.stations[flight.direction > 0 ? 1 : 0];
    const estimate = port.estimateInSystemTravel(flight, from, to,
      { poweredUndock: true, destinationKind: "station" });
    port.setVirtualTravelPhase(flight, VIRTUAL, estimate, nowMs, reason, runtime);
  }

  function tickVirtual(runtime, route, flight, nowMs, fallback) {
    if (!isStationTransfer(route)) return fallback(runtime, route, flight, nowMs);
    // A persisted phase an owner parks its own casualty in, so the owner's
    // resume hook on the native machine has to see it before this one moves.
    if (flight.phase === "research_ship_lost") return fallback(runtime, route, flight, nowMs);
    if (flight.virtualTravel?.appliedTimeMultiplier > 1 && port.getSceneWithPlayers(runtime, flight.currentSystemID)) {
      port.rebaseAcceleratedVirtualTravelForObservation(flight, nowMs);
    }
    if (nowMs < flight.nextTransitionAtMs) return;
    if (flight.phase === VIRTUAL) { arrive(route, flight, nowMs); return; }
    if (flight.phase === "docked") {
      if (heldDeparture(flight, nowMs)) return;
      if (port.authorities.holdDeparture(flight, nowMs)) { port.markFlightDirty(flight); return; }
      if (port.shouldHoldFlightAwaitingStock(flight, nowMs)) {
        flight.nextTransitionAtMs = nowMs + port.getReplacementMs();
        port.markFlightDirty(flight);
        return;
      }
      if (port.spawnStationDeparture(runtime, route, flight, nowMs)) return;
    }
    // A replacement resumes from within the same system. It still owes a
    // complete timed station leg; loss never instantaneously credits arrival.
    virtualize(runtime, route, flight, nowMs, "manufacturer-station-transfer");
  }

  function tickPhysical(runtime, route, flight, nowMs, fallback) {
    if (!isStationTransfer(route)) return fallback(runtime, route, flight, nowMs);
    if (flight.phase === "docked" && heldDeparture(flight, nowMs)) return;
    const scene = port.getSceneWithPlayers(runtime, flight.currentSystemID);
    if (!scene) { virtualize(runtime, route, flight, nowMs, "station-transfer-unobserved"); return; }
    if (port.handleLoss(route, flight, runtime, nowMs) || port.holdFlightForCombat(runtime, flight, nowMs)) return;
    if (flight.phase === "station_departure" && nowMs >= flight.nextTransitionAtMs) {
      const lead = port.getLiveEntities(runtime, flight).find((item) => item.itemID === flight.leadEntityID);
      const undock = flight.poweredUndock;
      const elapsed = nowMs - Number(undock?.startedAtMs || nowMs);
      if (!lead || !undock || port.distanceBetween(lead.position, undock.origin) < undock.clearanceMeters) {
        if (undock && elapsed < undock.maximumDurationMs) return;
        virtualize(runtime, route, flight, nowMs, "station-transfer-undock-timeout");
        return;
      }
      const destination = route.endpointStationIDs[flight.direction > 0 ? 1 : 0];
      if (!port.buildWarpPlan(runtime, flight, port.getSceneAnchor(scene, destination), "warping_to_station", nowMs)) {
        virtualize(runtime, route, flight, nowMs, "station-transfer-warp-refused");
      }
    } else if (flight.phase === "aligning") {
      if (nowMs >= flight.nextTransitionAtMs || !port.tickWarpPlan(runtime, flight, nowMs)) {
        virtualize(runtime, route, flight, nowMs, "station-transfer-alignment-timeout");
      }
    } else if (flight.phase === "warping_to_station") {
      if (port.areEntitiesLanded(runtime, flight)) {
        flight.phase = "station_dwell";
        flight.nextTransitionAtMs = nowMs + port.arrivalDwellMs;
        port.markFlightDirty(flight);
      } else if (nowMs >= flight.nextTransitionAtMs) {
        virtualize(runtime, route, flight, nowMs, "station-transfer-warp-timeout");
      }
    } else if (flight.phase === "station_dwell" && nowMs >= flight.nextTransitionAtMs) {
      const to = route.stations[flight.direction > 0 ? 1 : 0];
      port.beginDock?.(runtime, flight, Number(to?.itemID || to?.stationID || to) || 0);
      port.cleanupPhysicalFlight(flight, { reason: "dock" });
      arrive(route, flight, nowMs);
    }
  }
  return { tickVirtual, tickPhysical };
}

module.exports = {
  buildRoute, createStationTransfer, isStationTransfer, isStationTransferSpec, KIND, VIRTUAL,
};
