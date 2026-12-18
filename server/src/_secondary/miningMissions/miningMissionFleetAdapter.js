"use strict";

// The mission layer's only way to touch a ship.
//
// Everything the authority knows about miners comes through here, and
// everything it does to one goes through here. That is deliberate: the living
// universe's flight machine owns departure, travel, materialisation, the cycle
// and the deposit, and a mission that reached past this file to move a ship
// would be a second opinion about where that ship is.
//
// **Where a miner comes from.** A mission first looks for an idle miner
// already in the demanded system, because a miner that is there is a miner
// that starts mining this pulse. When there is none, it sends one: the runtime
// puts a docked, empty miner on an ordinary network route to the destination
// station and swaps in the duty route when it arrives, which is the freight
// lane's own cross-system machinery rather than a second one. The mission does
// not fly it -- it asks, and then watches what the flight reports, so there is
// still exactly one opinion about where that ship is.
//
// The nearest idle miner wins, measured in jumps, and the claim is taken
// **before** the journey starts and held for its whole length. A miner already
// crossing for someone else is not idle, whatever its phase says.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function normalizeFamily(value, fallback = "ore") {
  return String(value || "").trim().toLowerCase() || fallback;
}

// Phases in which a miner is between trips and can take a new assignment
// without anything being interrupted.
const CLAIMABLE_PHASES = new Set(["docked", "virtual_docked", "idle"]);
const { ordinaryOrderBlocker, dutyDeliveryBaseMatches } = require("./miningOrderOwnership");

function createMiningMissionFleetAdapter(dependencies = {}) {
  const livingUniverse = dependencies.livingUniverse;
  if (!livingUniverse || !livingUniverse.missions) {
    throw new Error("The living universe mission surface is required.");
  }
  const surface = livingUniverse.missions;
  // "Is there actually a roid of this ore on that belt right now" -- the
  // runtime answer, as against the static table's "this system carries it".
  const listOffGridMineables = typeof dependencies.listOffGridMineables === "function"
    ? dependencies.listOffGridMineables
    : null;
  let planningDutyRoutesByCorporation = null;
  let planningSummaries = null;

  // A mission tick is synchronous. Share route permission answers only inside
  // that one planning slice, then drop them before any later world mutation can
  // make them stale. Belt contents, expeditions and miner availability remain
  // live questions on every mission.
  function beginPlanningPass() {
    planningDutyRoutesByCorporation = new Map();
    planningSummaries = null;
  }

  function endPlanningPass() {
    planningDutyRoutesByCorporation = null;
    planningSummaries = null;
  }

  function minerSummaries() {
    if (!planningDutyRoutesByCorporation) return surface.listMinerFlightSummaries();
    return planningSummaries ||= surface.listMinerFlightSummaries();
  }

  function listPermittedDutyRoutes(corporationID, flightID) {
    const key = `${toPositiveInt(corporationID, 0)}:${flightID || ""}`;
    if (planningDutyRoutesByCorporation?.has(key)) {
      return planningDutyRoutesByCorporation.get(key);
    }
    const routes = surface.listDutyRoutes(toPositiveInt(corporationID, 0), { flightID });
    planningDutyRoutesByCorporation?.set(key, routes);
    return routes;
  }

  // Every system a mission could be sent to work, with the belt it would work.
  function listMinableSystems(mission = {}) {
    return [...listPermittedDutyRoutes(mission.corporationID, mission.nextStopFlightID)
      .filter((route) => route.systemID > 0 && route.dutyAnchorID > 0)
      .filter((route) => normalizeFamily(route.resourceFamily) === normalizeFamily(mission.resourceFamily)),
      ...(surface.listExpeditionSites?.(mission.typeID, mission.corporationID) || [])];
  }

  // Does this belt carry the demanded ore, right now? The static table located
  // the system; this is the part that stops a mission reporting success against
  // an empty belt.
  function beltCarriesType(route, typeID) {
    if (route.expedition === true) return true;
    if (!listOffGridMineables) {
      return true;
    }
    try {
      return listOffGridMineables({
        systemID: route.systemID,
        beltID: route.dutyAnchorID,
        resourceFamily: normalizeFamily(route.resourceFamily),
        yieldTypeIDs: [toPositiveInt(typeID, 0)],
      }).length > 0;
    } catch (_error) {
      // An unreadable belt is not a belt without ore. Let the miner go and let
      // the cycle report what it finds.
      return true;
    }
  }

  // Idle, unclaimed, and not already on its way somewhere for somebody else.
  function isAvailable(flight, request = {}) {
    return Boolean(
      flight &&
      (!request.nextStopFlightID || flight.flightID === request.nextStopFlightID) &&
      dutyDeliveryBaseMatches(flight, request) &&
      !ordinaryOrderBlocker(flight, request.missionID) &&
      flight.materialized !== true &&
      !flight.missionID &&
      !flight.relocatingToRouteID &&
      CLAIMABLE_PHASES.has(flight.phase),
    );
  }

  // The emptiest hold first, which is his rule too -- a pilot with ore already
  // aboard would deliver a mixed manifest against this demand.
  function byEmptiestHold(left, right) {
    return (
      left.holdUnits - right.holdUnits ||
      String(left.flightID).localeCompare(String(right.flightID))
    );
  }

  function belongsToRequest(flight, request) {
    const corporationID = toPositiveInt(request.corporationID, 0);
    const factionID = toPositiveInt(request.factionID, 0);
    return (
      (!corporationID || Number(flight.corporationID) === corporationID) &&
      (!factionID || Number(flight.factionID) === factionID)
    );
  }

  function planKnownSpaceIce(request = {}) {
    if (typeof surface.planKnownSpaceIce !== "function") {
      return { success: false, errorMsg: "KNOWN_SPACE_ICE_DISCOVERY_UNAVAILABLE" };
    }
    return surface.planKnownSpaceIce(request);
  }

  function prepareMiner(request) {
    return surface.prepareMiningOrder?.(request, minerSummaries()) || { success: true };
  }

  function releaseWaitingMiner(flightID, missionID) {
    surface.releaseMiningOrderNextStop?.(flightID, missionID);
  }

  function claimOptions(request) {
    const dynamicIceJourney = String(request.routeID || "").startsWith("known-space-ice:");
    return {
      typeID: request.typeID,
      resourceFamily: normalizeFamily(request.resourceFamily),
      corporationID: toPositiveInt(request.corporationID, 0),
      factionID: toPositiveInt(request.factionID, 0),
      stationID: toPositiveInt(request.stationID, 0),
      destinationSystemID: toPositiveInt(request.destinationSystemID, 0),
      requestedUnits: toPositiveInt(request.requestedUnits, 0),
      ...(dynamicIceJourney ? { dynamicIceJourney: true } : {}),
    };
  }

  function claimMiner(request = {}) {
    if (String(request.routeID || "").startsWith("expedition:")) return surface.claimMiningExpedition(request);
    if (String(request.routeID || "").startsWith("known-space-ice:")) {
      const flightID = String(request.icePlan && request.icePlan.flightID || "");
      if (!flightID || typeof surface.claimKnownSpaceIce !== "function") {
        return { success: false, errorMsg: "ICE_JOURNEY_REQUEST_INCOMPLETE" };
      }
      if (request.icePlan.pirateTrip === true) return surface.claimKnownSpaceIce(request);
      const flightClaim = surface.claimMinerFlightForMission(
        flightID,
        request.missionID,
        request.typeID,
        claimOptions(request),
      );
      if (!flightClaim.success) return flightClaim;
      const journey = surface.claimKnownSpaceIce(request);
      if (journey && journey.success === true) return journey;
      surface.releaseMinerFlightClaim(flightID, request.missionID);
      return journey || { success: false, errorMsg: "ICE_JOURNEY_ASSIGNMENT_FAILED" };
    }
    const systemID = toPositiveInt(request.systemID, 0);
    const missionID = String(request.missionID || "");
    if (systemID <= 0 || !missionID) {
      return { success: false, errorMsg: "CLAIM_REQUEST_INCOMPLETE" };
    }
    const summaries = minerSummaries();
    const inSystem = summaries
      .filter((flight) => isAvailable(flight, request) && flight.holdUnits <= 0 && flight.systemID === systemID &&
        belongsToRequest(flight, request) &&
        normalizeFamily(flight.resourceFamily) === normalizeFamily(request.resourceFamily))
      .sort(byEmptiestHold);
    let refusal = null;
    for (const candidate of inSystem) {
      const result = surface.claimMinerFlightForMission(
        candidate.flightID,
        missionID,
        request.typeID,
        claimOptions(request),
      );
      if (result?.success) {
        // A system may contain many belts. Use the surveyed route even when
        // the booked wing is already in that system, before claiming success.
        if (!candidate.routeID || candidate.routeID === String(request.routeID || "")) return result;
        const moved = surface.relocateMinerFlightToDutyRoute(candidate.flightID, request.routeID, missionID);
        if (moved.success) return result;
        surface.releaseMinerFlightClaim(candidate.flightID, missionID);
        refusal = moved.errorMsg || "MINER_RELOCATION_REFUSED";
        continue;
      }
      refusal = result?.errorMsg || "MINER_CLAIM_REFUSED";
    }

    // Nobody here. Send somebody -- but only a miner with nothing aboard, so
    // the ore a previous trip earned is delivered to the dock that ordered it
    // rather than carried across the map.
    const destinationRouteID = String(request.routeID || "");
    if (!destinationRouteID) {
      return { success: false, errorMsg: refusal || "MINING_ORDER_ROUTE_MISSING" };
    }
    const elsewhere = summaries
      .filter((flight) => isAvailable(flight, request) && flight.holdUnits <= 0 && flight.systemID !== systemID &&
        belongsToRequest(flight, request))
      .sort(byEmptiestHold);
    for (const candidate of elsewhere) {
      // Claimed before it moves: a relocation with no claim on it is a miner
      // two missions can both believe is theirs.
      const claim = surface.claimMinerFlightForMission(
        candidate.flightID,
        missionID,
        request.typeID,
        claimOptions(request),
      );
      if (!claim.success) { refusal = claim.errorMsg || "MINER_CLAIM_REFUSED"; continue; }
      const sent = surface.relocateMinerFlightToDutyRoute(
        candidate.flightID,
        destinationRouteID,
        missionID,
      );
      if (sent.success) {
        return {
          success: true,
          data: {
            flightID: candidate.flightID,
            relocating: sent.data.relocating === true,
            jumps: toPositiveInt(sent.data.jumps, 0),
          },
        };
      }
      // It could not go. Let go of it so the next mission is not blocked by a
      // claim that bought nothing.
      surface.releaseMinerFlightClaim(candidate.flightID, missionID);
      refusal = sent?.errorMsg || "MINER_RELOCATION_REFUSED";
    }
    // A miner mid-trip is not a miner this mission can have. The demand
    // outlives the wait.
    const own = summaries.filter(flight => belongsToRequest(flight, request));
    const available = own.filter(flight => !ordinaryOrderBlocker(flight, missionID));
    return { success: false, errorMsg: refusal ||
      (own.length && !available.length ? ordinaryOrderBlocker(own[0], missionID) :
        available.some(flight => CLAIMABLE_PHASES.has(flight.phase) && flight.holdUnits > 0)
          ? "MINER_HOLD_NOT_EMPTY" : available.some(flight => flight.missionID || flight.relocatingToRouteID)
            ? "MINER_ALREADY_CLAIMED" : "NO_DOCKED_MINER") };
  }

  function releaseMiner(flightID, options = {}) {
    const iceRelease = surface.releaseKnownSpaceIce?.(
      flightID,
      options.missionID,
      options.nowMs,
    );
    if (iceRelease && typeof iceRelease === "object" && iceRelease.success !== true) {
      return iceRelease;
    }
    if (iceRelease === true || iceRelease?.success === true) {
      const released = surface.releaseMinerFlightClaim(flightID, options.missionID);
      if (!released || released.success !== true) return released;
      if (surface.checkpointKnownSpaceIce?.(options.nowMs) === false) {
        return { success: false, errorMsg: "ICE_FLIGHT_RELEASE_PERSISTENCE_PENDING" };
      }
      return released;
    }
    if (normalizeFamily(options.resourceFamily) === "ice") {
      const released = surface.releaseMinerFlightClaim(flightID, options.missionID);
      if (!released || released.success !== true) return released;
      if (surface.checkpointKnownSpaceIce?.(options.nowMs) === false) {
        return { success: false, errorMsg: "ICE_FLIGHT_RELEASE_PERSISTENCE_PENDING" };
      }
      return released;
    }
    if (surface.releaseMiningExpedition?.(flightID, options.missionID, options.nowMs)) return { success: true };
    return surface.releaseMinerFlightClaim(flightID, options.missionID);
  }

  function reportMiner(flightID) {
    return surface.reportKnownSpaceIce?.(flightID) ||
      surface.reportMiningExpedition?.(flightID) || surface.reportMinerFlight(flightID);
  }

  return {
    beginPlanningPass,
    endPlanningPass,
    listMinableSystems,
    beltCarriesType,
    planKnownSpaceIce,
    prepareMiner,
    releaseWaitingMiner,
    claimMiner,
    releaseMiner,
    reportMiner,
  };
}

module.exports = {
  CLAIMABLE_PHASES,
  createMiningMissionFleetAdapter,
};
