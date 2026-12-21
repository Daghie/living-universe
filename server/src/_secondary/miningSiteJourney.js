"use strict";
const { activeMiningOperation } = require("./miningOperation");
const { settleAbandonedHop } = require("./miningHopSettlement");

// A partial or stale record must not supply anchors for an ordinary mission.
// These identities are saved by prepare before the mining journey is assigned.
function getMiningSiteJourney(flight) {
  const op = flight?.miningSiteJourney;
  return flight?.family === "miner" && op?.ownerID &&
    op.ownerID === flight.miningManifest?.cycleID &&
    ["outbound", "mining", "returning"].includes(op.status) &&
    (!flight.missionJourney || (flight.missionJourney.kind === "mining_continuation" &&
      flight.missionJourney.ownerID === op.ownerID)) ? op : null;
}

// This is a continuation of held mining cargo, not a fresh assignment. Only its
// saved source handoff may enter the ordinary journey owner with that manifest.
function canContinueMiningJourney(flight, spec) {
  const op = flight?.miningSiteJourney, manifest = flight?.miningManifest;
  return Boolean(op && manifest && flight.family === "miner" &&
    flight.miningSiteTransition?.moving && manifest.siteTravelPending &&
    spec.kind === "mining_continuation" && op.ownerID === String(spec.ownerID) &&
    op.ownerID === manifest.cycleID && !manifest.depositedAtMs &&
    String(flight.missionID || "") === op.missionID &&
    Number(spec.destination?.systemID) === Number(op.site?.systemID) &&
    Number(spec.destination?.anchorID) === Number(op.site?.anchorID || op.site?.dutyAnchorID) &&
    !activeMiningOperation(flight) &&
    !flight.encounterID && !flight.retirementOperationID && !flight.freightJobID &&
    !flight.dutyRelocation && !flight.missionJourney && !(flight.replacementDemandIDs || []).length);
}

// Back at the belt: the journey keeps "arrived" while it shelters and re-flies; only the stage tells.
const atBelt = journey => journey?.status === "arrived" && journey.stage === "holding";

function createMiningSiteJourney(d) {
  function prepare(flight, site, previous, nowMs, moving) {
    if (!flight.miningSiteJourney && Number(site.systemID) === Number(previous.systemID)) return false;
    const op = flight.miningSiteJourney ||= { ownerID: flight.miningManifest.cycleID,
      missionID: String(flight.missionID || ""), homeRouteID: flight.routeID,
      startedAtMs: flight.miningManifest.startedAtMs, homeStationID: d.homeStation(flight),
      homeSystemID: Number(d.station(d.homeStation(flight))?.solarSystemID || previous.systemID) };
    op.typeID = Number(flight.missionTypeID || flight.miningManifest.requestedTypeID) || 0;
    op.site = { ...flight.miningManifest.currentSite };
    op.origin = { ...previous };
    if (site.miningSiteRoutes) op.miningSiteRoutes = structuredClone(site.miningSiteRoutes);
    op.status = moving ? "outbound" : "mining";
    if (!moving) {
      op.miningStartedAtMs = nowMs;
      op.workDurationMs = d.duration(flight);
      d.rearm(flight);
    }
    flight.nextTransitionAtMs = nowMs + (moving ? 1000 : op.workDurationMs);
    d.mark(flight);
    return true;
  }
  function travel(flight, pending, nowMs) {
    const op = flight.miningSiteJourney;
    if (!op) return false;
    const destination = { systemID: Number(op.site.systemID), anchorID: Number(op.site.anchorID || op.site.dutyAnchorID) };
    return flight.missionJourney
      ? d.journeys().divert(flight.flightID, op.ownerID, destination, nowMs, false)?.success === true
      : d.journeys().assign(flight.flightID, { ownerID: op.ownerID, kind: "mining_continuation", destination }, nowMs)?.success === true;
  }
  function tick(runtime, flight, nowMs) {
    const op = getMiningSiteJourney(flight);
    if (!op) return false;
    const journey = flight.missionJourney;
    if (!journey && flight.lastMissionJourney?.ownerID === op.ownerID) {
      if (flight.lastMissionJourney.status === "returned") {
        // Recalled between two belts: the hop reopened the record; close it so the ore is handed in once.
        settleAbandonedHop(flight, nowMs);
        d.settle(flight, op.homeRouteID, nowMs);
      }
      else if (flight.lastMissionJourney.status === "lost") d.lost(flight);
      else return true;
      d.clearSearch(flight);
      delete flight.miningSiteJourney;
      d.mark(flight);
      return true;
    }
    if (op.status === "returning") return true;
    // Hiding or flying back after a flight from an attacker earns nothing (owner decision 30 Oct 2026).
    if (op.status === "mining" && d.accrualPause?.gate(flight, nowMs, { arrived: atBelt(journey) })) return true;
    if (journey?.status !== "arrived" || journey.pending) return true;
    const route = d.route(flight);
    if (op.status === "outbound") {
      op.status = "mining"; op.miningStartedAtMs = nowMs;
      d.arrive(runtime, flight, route, nowMs);
      op.workDurationMs = d.duration(flight);
      d.mark(flight);
    }
    if (nowMs - op.miningStartedAtMs >= op.workDurationMs || d.nativeReady(flight)) {
      if (!d.mine(runtime, flight, route, nowMs)) {
        flight.nextTransitionAtMs = nowMs + 15000;
        return true;
      }
      if (d.continueMining(flight, route, nowMs)) return true;
      d.clearSearch(flight);
      d.stop(flight);
      if (d.journeys().returnHome(flight.flightID, op.ownerID, nowMs)?.success) op.status = "returning";
      d.mark(flight);
    } else flight.nextTransitionAtMs = Math.min(flight.nextTransitionAtMs, op.miningStartedAtMs + op.workDurationMs);
    return true;
  }
  return { prepare, travel, tick };
}

module.exports = { createMiningSiteJourney, canContinueMiningJourney, getMiningSiteJourney };
