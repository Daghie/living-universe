"use strict";

// Owner decision, 21 October 2026: an unstarted home wait with no wing booked
// may yield to usable home work. No timeout cancels a trip already away.
function unstartedHomeWait(flight, stationID, domestic) {
  const trip = flight?.shipmentEscort;
  return Boolean(trip && !trip.departed && !trip.returning && flight.phase === "docked" &&
    !flight.missionJourney && !flight.securityAssignment?.flightIDs?.length &&
    Number(stationID) === Number(trip.sourceStationID) &&
    domestic({ systemIDs: [Number(flight.currentSystemID)] }));
}
function homeOffers(rows, domestic) { return rows.filter(row => domestic(row.routeSpec)); }
function homeWork({ flight, stationID, rows, profile, planner, domestic }) {
  const offers = homeOffers(rows, domestic);
  const loaded = planner.chooseForFlight(flight, stationID, offers, profile);
  if (loaded) return loaded;
  const pickup = planner.chooseRepositionForFlight(flight, stationID, offers, profile);
  return pickup && domestic(pickup.repositionRouteSpec) ? pickup : null;
}

// Checkpoint before returning custody. The caller uses its existing idempotent
// cancellation receipt; replay finishes that same intent before any new work.
function createWaitRelease(d) {
  function prepare(flight, now, job = d.job(flight)) {
    if (job) { job.homeWorkReleaseAtMs ||= now; d.checkpoint(job, now); }
    return job;
  }
  function finish(flight, job, now) {
    let pending = null;
    if (job) {
      if (!job.homeWorkReleasedAtMs) {
        job.sourceReservationStatus = "refunded";
        d.complete(job, flight, now);
        job.homeWorkReleasedAtMs = now;
      }
      // #430: a bounded checkpoint that ran out is a wait, not a failure: the settled job is staged and its
      // batch commits later, and reconcile skips a settled job from now on. So the flight is freed now and
      // the pending answer is passed on afterwards. A real failure still stops before the flight is touched.
      try { d.checkpoint(job, now); }
      catch (error) { if (error?.pending !== true) throw error; pending = error; }
    }
    if (flight) {
      if (flight.freightReposition) d.closePickup(flight, now);
      delete flight.shipmentEscort;
      if (!flight.securityAssignment?.flightIDs?.length) flight.securityAssignment = null;
      flight.securityStatus = "home-work-available";
      d.mark(flight);
    }
    if (pending) throw pending;
  }
  return { prepare, finish };
}
module.exports = { unstartedHomeWait, homeOffers, homeWork, createWaitRelease };

function createMarketWaitRelease(d) {
  const release = createWaitRelease(d);
  return async (flight, now, stockMap, workBudget, savedJob = null) => {
    const job = savedJob || d.job(flight);
    if (job && (job.factionLogistics || job.estateDelivery || job.stationCollection)) return false;
    release.prepare(flight, now, job);
    if (job && job.sourceReservationStatus === "applied") {
      const result = await d.refund(job, stockMap, workBudget);
      if (!result.success) return false;
    }
    release.finish(flight, job, now);
    return true;
  };
}
module.exports.createMarketWaitRelease = createMarketWaitRelease;
