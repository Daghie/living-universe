"use strict";

const TRAVEL_PHASES = new Set([
  "virtual_departure", "virtual_transit", "virtual_crossing", "virtual_station_approach",
  "virtual_duty_departure", "virtual_duty_return", "duty", "station_departure", "aligning",
  "gate_arrival", "warping_to_gate", "warping_across_system", "warping_to_station",
  "warping_to_duty", "duty_live", "returning_to_station", "gate_dwell", "station_dwell",
]);

// These reports add no timer or lookup. The native journey/cycle keeps its
// existing failure rules; a claim still waiting at its first berth is not a trip.
function expeditionTripActive(flight, holdUnits) {
  const operation = flight?.lowsecExpedition, journey = flight?.missionJourney;
  if (!operation || !["outbound", "mining", "returning"].includes(operation.status)) return false;
  if (operation.status === "returning" && holdUnits > 0 &&
      flight.lastMissionJourney?.ownerID === operation.ownerID && flight.lastMissionJourney.status === "returned") return true;
  return journey?.ownerID === operation.ownerID &&
    (operation.status !== "outbound" || journey.stage !== "waiting" ||
      Number(journey.legStartedAtMs) > 0 || Number(journey.cursor) > 0);
}

function dutyTripActive(flight, currentMissionCycle, deliveryBaseMatches) {
  if (!flight?.missionID || !deliveryBaseMatches || String(flight.missionResourceFamily || "ore") !== "ore") return false;
  const relocation = flight.dutyRelocation;
  if (relocation) {
    if (relocation.missionID !== flight.missionID) return false;
    return TRAVEL_PHASES.has(flight.phase) || Number(flight.currentNodeIndex) > 0 ||
      Boolean(flight.dynamicRouteSpec?.systemIDs?.length &&
        Number(flight.currentSystemID) !== Number(flight.dynamicRouteSpec.systemIDs[0]));
  }
  return Boolean(currentMissionCycle || TRAVEL_PHASES.has(flight.phase));
}

module.exports = { expeditionTripActive, dutyTripActive };
