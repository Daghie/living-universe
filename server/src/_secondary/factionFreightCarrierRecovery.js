"use strict";

// A source reservation is the authority to undo an old assignment. A job row
// alone never authorizes a credit. The custody receipt also bridges a restart
// after stock was returned but before the closed job could be saved.
function createCarrierRecovery({ getState, getPool, hasCarrier, checkpoint, completeJob, reportFailure }) {
  const active = new Set(["reserving", "in_transit", "delivery_pending"]);
  const reason = "legacy-freight-assignment-without-hauler";
  const UNRECOVERABLE = "unrecoverable";
  return function recover(livingState, nowMs) {
    let complete = true;
    // An empty flight table is a table not loaded yet, not a world without flights.
    const flightsLoaded = Object.keys(livingState.flights || {}).length > 0;
    for (const job of Object.values(getState().jobs || {})) {
      if (!job.factionLogistics || job.carrierRuleVersion || job.cargoActorIDs?.length ||
          job.factionSettledAtMs || !active.has(job.status) ||
          job.carrierRecovery?.state === UNRECOVERABLE) continue;
      const flight = livingState.flights?.[job.assignedFlightID];
      // A missing flight is a possible physical loss, not proof of an old
      // assignment to an intact crew with no cargo hull. Once the flights are
      // loaded that answer is final, so it is settled here; before they are, the
      // answer is unknown and the pass must come round again.
      if (!flight) { if (!flightsLoaded) complete = false; continue; }
      if (hasCarrier(flight, livingState)) continue;
      const roster = Array.isArray(flight.actorIDs) ? flight.actorIDs : [];
      if (!roster.length || roster.some(id => !livingState.actors?.[id]?.role ||
          livingState.actors[id].role === "hauler")) continue;
      try {
        const pool = getPool(), custody = pool.getOperation(job.corporationID, job.jobID);
        job.carrierRecovery = { version: 1, reason, state: "return_pending", startedAtMs: job.carrierRecovery?.startedAtMs || nowMs };
        checkpoint(job, nowMs);
        let receipt = null;
        if (custody) {
          const result = pool.cancelTransfer({ corporationID: job.corporationID, token: job.jobID,
            stationID: job.sourceStationID, destinationStationID: job.destinationStationID,
            items: [{ typeID: job.typeID, quantity: job.quantity }], reason, nowMs });
          if (!result.success) throw Error(result.errorMsg || "FREIGHT_CARRIER_RETURN_FAILED");
          receipt = result.receipt;
        } else if (job.status !== "reserving" || job.sourceReservationStatus === "applied") {
          // No receipt is no authority to credit anything, and none will appear: say
          // so once, keep the job as it is, and stop revisiting it.
          job.carrierRecovery.state = UNRECOVERABLE;
          job.carrierRecovery.error = "FREIGHT_CARRIER_RECOVERY_CUSTODY_MISSING";
          job.carrierRecovery.completedAtMs = nowMs;
          checkpoint(job, nowMs);
          reportFailure(job, Error("FREIGHT_CARRIER_RECOVERY_CUSTODY_MISSING"), nowMs);
          continue;
        }
        job.failureReason = reason;
        completeJob(job, flight, "cancelled", nowMs, { reason, receiptID: receipt?.receiptID || null });
        job.carrierRecovery.state = receipt ? "returned_to_source" : "unreserved_cancelled";
        job.carrierRecovery.receiptID = receipt?.receiptID || null;
        job.carrierRecovery.completedAtMs = nowMs;
        job.factionSettledAtMs = nowMs;
        checkpoint(job, nowMs);
      } catch (error) {
        complete = false;
        reportFailure(job, error, nowMs);
      }
    }
    return complete;
  };
}

module.exports = { createCarrierRecovery };
