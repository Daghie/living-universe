"use strict";

const engine = require("../../modApi");

// Dedicated pirate wings have one travel owner. Ordinary mission claims must
// never park them between that owner's dispatch and the ordinary departure gate.
function ordinaryOrderBlocker(flight, missionID = "") {
  if (flight?.pirateMining || flight?.pirateMiningEscort) return "DEDICATED_PIRATE_MINER";
  if (flight?.miningOrderNextStop && flight.miningOrderNextStop.missionID !== String(missionID)) {
    return "MINER_RESERVED_FOR_NEXT_STOP";
  }
  return null;
}

function releasePirateOrder(flight, d, nowMs) {
  if (!flight?.pirateMining || (!flight.missionID && !flight.dutyRelocation)) return false;
  // Finish any real travel/cargo owner first. A generic relocation stopped at
  // its recorded berth may be released without moving a ship or changing cargo.
  if (flight.phase !== "docked" || flight.materialized || flight.missionJourney ||
      flight.knownSpaceIceExpedition || flight.gasExpedition ||
      flight.lowsecExpedition && !["complete", "lost", "cancelled"].includes(flight.lowsecExpedition.status)) return false;
  const missionID = flight.missionID || flight.dutyRelocation?.missionID || null;
  const result = d.release(flight.flightID, missionID);
  if (!result?.success) return false;
  delete flight.dutyRelocation;
  flight.lastReleasedMiningOrder = { missionID, atMs: nowMs, reason: "DEDICATED_PIRATE_MINER" };
  flight.nextTransitionAtMs = nowMs;
  d.mark(flight);
  return true;
}

const isUpperMiningWing = flight => Number(flight?.rung) > 0
  ? [3, 4].includes(Number(flight.rung)) : ["experienced", "specialist"].includes(flight?.tier);

const isEmpireFaction = factionID => Number(factionID) >= 500001 && Number(factionID) <= 500004;

// Basic ore uses a home duty, whose return berth is the operational base.
// Booking a different base cannot buy delivery to the requested station.
function isBasicDutyOrder(request) {
  const policy = engine.lowsecResourcePolicy;
  return String(request.resourceFamily || "ore") === "ore" &&
    policy.FAMILIES[policy.familyForTypeID(request.typeID)]?.tier === policy.TIERS.BASIC;
}
function dutyDeliveryBaseMatches(flight, request) {
  return !isEmpireFaction(request.factionID || flight.homeFactionID || flight.factionID) || !isBasicDutyOrder(request) || !Number(request.stationID) ||
    Number(flight.operationalBaseStationID || flight.homeStationID) === Number(request.stationID);
}

module.exports = { ordinaryOrderBlocker, releasePirateOrder, isUpperMiningWing, dutyDeliveryBaseMatches, isBasicDutyOrder,
  isEmpireFaction };
