"use strict";
const { simNow } = require("./livingSimClock");

// Journey rows are the persisted custody record. Selection never reserves a
// flight; claim checks the live row again before transferring that custody.
const owned = (flight, ownerID) => Boolean(flight?.missionJourney &&
  flight.missionJourney.ownerID === String(ownerID));
const canHandoff = (flight, ownerID) => owned(flight, ownerID) &&
  flight.missionJourney.status === "arrived" && !flight.missionJourney.pending;
const standby = flight => flight?.missionJourney?.kind === "security_standby" &&
  canHandoff(flight, flight.missionJourney.ownerID);

function unreserved(flight, { handoffOwnerID } = {}) {
  // b28 solo split: soloSplitHeld = a split/merge row whose save is not durable yet.
  return Boolean(flight && !flight.retirementOperationID && !flight.encounterID && !flight.soloSplitHeld &&
    !(flight.family === "miner" && flight.lowsecExpedition?.empireRequest && flight.lowsecExpedition.status === "rendezvous") &&
    (!flight.missionJourney || (handoffOwnerID != null && canHandoff(flight, handoffOwnerID))) &&
    // A wing on a gank belongs to it until it ends; no other role may claim it.
    !flight.gankOp &&
    !flight.missionID && !flight.manufacturerTrip && !flight.gasExpedition && !flight.freightJobID &&
    !flight.shipmentEscort && !flight.dutyRelocation &&
    !flight.miningManifest && !(flight.replacementDemandIDs || []).length);
}

// b22 #285: the work trips a raider may interrupt. Only the NPC economy's own hauler/miner trips: never an escort,
// a standby, a player's journey or an encounter's own wing.
const TRIP_KINDS = new Set([
  "freight", "freight_job", "outpost_freight", "station_collection", "collection",
  "mining_expedition", "known_space_ice", "known_space_gas",
]);
const tripJourney = flight => Boolean(flight && flight.missionJourney &&
  TRIP_KINDS.has(String(flight.missionJourney.kind || "")) &&
  !String(flight.missionJourney.ownerID || "").startsWith("LUC-"));
const tripAdmitted = flight => tripJourney(flight) &&
  ["hauler", "miner"].includes(String(flight.family || "")) &&
  !flight.shipmentEscort && !flight.capsuleerGroupRecovery && !flight.capsuleerRecoveryID &&
  !["returning", "returned"].includes(String(flight.missionJourney.status || "")) &&
  !(flight.missionJourney.pending && flight.missionJourney.pending.returning);
// The encounter hold: a work trip whose flight is in an encounter that does not own the journey stands where it
// is. It is derived from encounterID (already saved), so it needs no new status or flag.
const tripHeld = flight => Boolean(flight && flight.encounterID && tripJourney(flight) &&
  flight.missionJourney.ownerID !== flight.encounterID);
// The end of a held trip's fight: the flight is let go, the journey is NOT touched (no return home, no restart).
function releaseTrip(flight) {
  if (!tripHeld(flight)) return false;
  flight.encounterID = null;
  return true;
}

// An encounter may intercept working ships. It must not steal journey custody,
// but freight/mining reservations are not immunity from an encounter. A tracked work trip is admitted
// (b22 #285): the journey stays with its owner and is held through the fight (tripHeld).
const encounterReady = flight => Boolean(flight && !flight.retirementOperationID &&
  !flight.encounterID && (!flight.missionJourney || tripAdmitted(flight)));

function supplyReady(flight, d) {
  const actors = d.actors(flight);
  return actors.length > 0 && !actors.some(d.recordedLoss) &&
    !d.replacementHold(flight) && d.issuedFits(flight);
}

function createFlightAssignments(d) {
  function ready(flight, now = simNow(), options = {}) {
    return unreserved(flight, options) && Boolean(flight.actorIDs?.length) &&
      !d.pinned?.(flight, now) && d.available(flight);
  }
  function claim(flight, spec, now = simNow(), options = {}) {
    if (!spec || !String(spec.ownerID || "").trim()) return { success: false, errorMsg: "JOURNEY_INVALID_ASSIGNMENT" };
    if (!ready(flight, now, options)) return { success: false, errorMsg: "FLIGHT_RESERVED" };
    // Availability adapters may inspect mutable world state. Check custody and
    // combat again after them, without repeating the expensive supply scan.
    if (!unreserved(flight, options) || d.pinned?.(flight, now)) return { success: false, errorMsg: "FLIGHT_RESERVED" };
    if (flight.missionJourney) {
      return d.journeys.handoff(flight.flightID, options.handoffOwnerID, spec, now);
    }
    return d.journeys.assign(flight.flightID, spec, now);
  }
  return { ready, claim, owned, standby };
}

module.exports = { createFlightAssignments, unreserved, owned, canHandoff, standby, encounterReady, supplyReady, tripHeld, releaseTrip };
