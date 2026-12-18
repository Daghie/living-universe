"use strict";

function pirateHomeTrip(claimed, systemIDs) {
  // The persisted territory plan claims the corridor's own nullsec home region
  // (pirateTerritory.claimedSystemIDs), separately from its hunting/operating
  // area. Both endpoints AND every intervening system must belong to that claim.
  return Boolean(claimed?.size && systemIDs?.length && systemIDs.every(id => claimed.has(Number(id))));
}

// The flight row owns this trip, independently of the cargo's settlement row.
// Delivery clears the cargo job before the empty hauler returns to its source.
// No clock releases a waiting trip or creates/refunds any cargo custody.
function createShipmentEscort(d) {
  const terminal = new Set(["cancelled", "lost", "returned_held", "returned", "abandoned"]);
  function sync(f, now) {
    let trip = f.shipmentEscort;
    const cargo = d.risk(f);
    const plan = !trip && cargo && d.tripPlan?.(f, cargo);
    const mandatory = plan ? plan.requiresEscort : cargo && cargo.riskBand !== "highsec" && !d.homeTrip(f);
    // b26 Card 1: an escorted market pick-up (cargo.marketPickup) takes its wing before the empty outbound leg.
    if (!trip && d.hauler(f) && cargo && mandatory && (cargo.reposition || cargo.planetTrip || cargo.marketPickup || d.hasCargo(f))) {
      const route = d.route?.(f.routeID);
      const sourceSystemID = Number(cargo.sourceSystemID || f.currentSystemID);
      const sourceNodeIndex = route?.systemIDs?.indexOf(sourceSystemID) ?? f.currentNodeIndex;
      const sourceStationID = Number(cargo.sourceStationID || d.dockedStation?.(f) || f.operationalBaseStationID);
      trip = f.shipmentEscort = { jobID: String(cargo.jobID || f.freightJobID || ""), routeID: f.routeID,
        sourceSystemID, sourceStationID, sourceNodeIndex, startedAtMs: now,
        departed: f.phase !== "docked", returning: false,
        ...(plan ? { ...plan, tripVersion: 1 } : {}) };
      d.mark(f);
    }
    if (!trip) return false;
    // Older branch saves carried a cargo power target. One eligible wing is
    // the complete shipment escort now, so retire that obsolete requirement.
    if (Object.hasOwn(trip, "requiredPower")) { delete trip.requiredPower; d.mark(f); }
    if (!trip.departed && (f.phase !== "docked" || Number(f.currentSystemID) !== trip.sourceSystemID)) {
      trip.departed = true; d.mark(f);
    }
    // The empty pickup and the later cargo share the original escort and home
    // return. Loading neither releases the wing nor starts another escort call.
    if (trip.pickupStationID && f.freightJobID) {
      trip.jobID = String(f.freightJobID);
      delete trip.pickupStationID; delete trip.pickupFinished;
      d.mark(f);
    }
    const job = d.job?.(trip.jobID);
    const closed = trip.pickupStationID && !trip.pickupFinished ? false :
      job ? job.status === "delivered" || terminal.has(job.status) :
        !f.freightJobID && !d.hasCargo(f);
    const stationID = Number(d.dockedStation?.(f));
    const home = Number(f.currentSystemID) === trip.sourceSystemID &&
      (stationID ? stationID === trip.sourceStationID : Number(f.currentNodeIndex) === trip.sourceNodeIndex);
    // A delivery still owes its return. An aborted trip ends at its actual safe
    // dock; the existing fallback/recovery owner chooses and reaches that dock.
    if (closed && f.phase === "docked" && !f.missionJourney &&
        (!trip.departed || home || job && terminal.has(job.status))) {
      delete f.shipmentEscort; d.mark(f); return false;
    }
    if (closed && !trip.returning) { trip.returning = true; d.mark(f); }
    if (trip.returning && !trip.returnRouteAssigned &&
        f.phase === "docked" && !f.missionJourney) {
      // Revalidation can change delivery, including a plan that originally
      // ended at home. A vanished load instead turns back at the pickup.
      if ((!trip.returnRouteSpec || Number(trip.returnRouteSpec.endpointStationIDs?.[0]) !== stationID) && d.returnRoute) {
        const route = d.returnRoute(f, stationID, trip.sourceStationID);
        if (route) { trip.returnRouteSpec = route; d.mark(f); }
      }
      // Replaying a saved trip adopts the same route. Cargo settlement remains
      // with its original job; this is only the physical empty return.
      if (trip.returnRouteSpec && d.assignRoute?.(f, trip.returnRouteSpec, now)) {
        trip.returnRouteAssigned = true; d.mark(f);
      }
    }
    return true;
  }
  return { sync };
}

function awaitingPickup(flight, stationID) {
  const trip = flight?.shipmentEscort;
  return Boolean(trip?.pickupStationID && !trip.pickupFinished && !trip.returning &&
    !flight.freightReposition && flight.phase === "docked" &&
    Number(trip.pickupStationID) === Number(stationID));
}
function pickupOffer(flight, offer) {
  const trip = flight?.shipmentEscort;
  // #301 forecasts reserve no cargo. At the pickup keep native dispatch
  // priority across the work actually offered there, with the same escort.
  return !trip?.pickupStationID || Number(offer.sourceStation.stationID) === Number(trip.pickupStationID);
}
module.exports = { createShipmentEscort, pirateHomeTrip, awaitingPickup, pickupOffer };
