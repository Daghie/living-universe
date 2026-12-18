"use strict";

const { ordinaryOrderBlocker, isUpperMiningWing, dutyDeliveryBaseMatches, isBasicDutyOrder,
  isEmpireFaction } = require("./miningOrderOwnership");
const CLOSED = new Set(["complete", "lost", "cancelled"]);
const SETTLED = new Set(["delivered", "credited", "empty", "lost"]);
const MAX_CANDIDATES = 64;
const STOP_PROGRESS_GRACE_MS = 10 * 60_000;

// A booking is a departure hold, not the current trip's mission or cargo owner.
// The mission keeps its flight ID so cancellation/restart can release it directly.
// Search visits at most 64 existing miner summaries per planning turn. No new
// population index or retained world snapshot belongs to this service.
function createMiningOrderStops(d) {
  let cursor = 0;
  function release(flightID, missionID) {
    const flight = d.flight(flightID);
    if (flight?.miningOrderNextStop?.missionID !== String(missionID)) return;
    delete flight.miningOrderNextStop;
    d.mark(flight);
  }
  function valid(flight) {
    const booking = flight?.miningOrderNextStop;
    if (!booking) return false;
    const mission = d.mission(booking.missionID);
    if (mission?.phase === "planning" && mission.nextStopFlightID === flight.flightID) return true;
    release(flight.flightID, booking.missionID);
    return false;
  }
  function ready(flight) {
    return flight.phase === "docked" && !flight.materialized && !d.holdUnits(flight) &&
      (!flight.miningManifest || SETTLED.has(flight.miningManifest.depositStatus));
  }
  function eligible(flight, request) {
    return flight?.family === "miner" && flight.homeFactionID === Number(request.factionID) &&
      flight.homeCorporationID === Number(request.corporationID) &&
      (isUpperMiningWing(flight) || isBasicDutyOrder(request)) &&
      dutyDeliveryBaseMatches(flight, request) &&
      !ordinaryOrderBlocker(flight, request.missionID) && !flight.retirementOperationID && !flight.missionID &&
      !flight.dutyRelocation && !flight.encounterID && !flight.freightJobID && !flight.missionJourney &&
      !flight.knownSpaceIceExpedition && !flight.gasExpedition && !(flight.replacementDemandIDs || []).length &&
      (!flight.lowsecExpedition || CLOSED.has(flight.lowsecExpedition.status)) &&
      d.route(flight)?.kind === "duty";
  }
  function progressing(flight, nowMs) {
    const booking = flight.miningOrderNextStop, manifest = flight.miningManifest;
    // A retry can move nextTransitionAtMs forever without mining or travelling.
    // Only actual trip/cargo progress renews the saved wait; respect the full
    // expected dwell before starting its ten-minute no-progress grace period.
    const key = JSON.stringify([flight.phase, flight.currentSystemID, manifest?.cycleID,
      manifest?.beltID, manifest?.completedAtMs, manifest?.depositStatus, d.holdUnits(flight)]);
    if (booking.progress?.key !== key) {
      const nextAtMs = Number(flight.nextTransitionAtMs);
      booking.progress = { key, deadlineAtMs: (Number.isFinite(nextAtMs) ? Math.max(nowMs, nextAtMs) : nowMs) + STOP_PROGRESS_GRACE_MS };
      d.mark(flight);
    }
    return nowMs < booking.progress.deadlineAtMs;
  }
  function prepare(request, summaries) {
    // Dedicated pirate wings stay with pirate dispatch. Other pirate wings keep
    // the existing ice/ordinary selection; this next-stop policy is for empires.
    if (!isEmpireFaction(request.factionID)) return { success: true };
    const preferred = request.nextStopFlightID && d.flight(request.nextStopFlightID);
    const nowMs = Number(request.nowMs) || 0;
    let stalledFlightID = null;
    if (preferred?.miningOrderNextStop?.missionID === request.missionID) {
      if (!eligible(preferred, request)) release(preferred.flightID, request.missionID);
      else {
        if (ready(preferred)) return { success: true, data: { nextStopFlightID: preferred.flightID } };
        if (progressing(preferred, nowMs)) return { success: false,
          errorMsg: "MINER_FINISHING_HOME_TRIP", data: { nextStopFlightID: preferred.flightID } };
        stalledFlightID = preferred.flightID;
        release(preferred.flightID, request.missionID);
      }
    }
    const count = Math.min(MAX_CANDIDATES, summaries.length);
    for (let visited = 0; visited < count; visited++) {
      const row = summaries[cursor++ % summaries.length], flight = d.flight(row.flightID);
      if (flight?.miningOrderNextStop) valid(flight);
      if (flight?.flightID === stalledFlightID || !eligible(flight, request)) continue;
      if (ready(flight)) return { success: true, data: { nextStopFlightID: flight.flightID } };
      flight.miningOrderNextStop = { missionID: String(request.missionID), bookedAtMs: request.nowMs };
      progressing(flight, nowMs);
      d.mark(flight);
      return { success: false, errorMsg: "MINER_FINISHING_HOME_TRIP", data: { nextStopFlightID: flight.flightID } };
    }
    return { success: false, errorMsg: summaries.length > MAX_CANDIDATES
      ? "MINER_NEXT_STOP_SEARCH_PENDING" : "NO_UNCLAIMED_HOME_DUTY_MINER", data: { nextStopFlightID: null } };
  }
  function hold(flight, nowMs) {
    if (!valid(flight)) return false;
    if (flight.phase !== "docked") return false;
    flight.nextTransitionAtMs = nowMs + 30_000;
    flight.lastTransitionReason = "waiting-for-mining-order-at-next-stop";
    d.mark(flight);
    return true;
  }
  return { prepare, release, hold };
}
module.exports = { createMiningOrderStops, MAX_CANDIDATES };
