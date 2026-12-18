"use strict";
const { freezeCargo, remainingCargo, loseCargo } = require("./freightCustody");
const { HOUR_MS } = require("./index");

function createFreightRecovery(d) {
  let source = null;
  const returns = new Set();
  let returnCursor = returns.values();
  function loadReturns() {
    const jobs = d.jobs?.();
    if (!jobs || jobs === source) return;
    source = jobs; returns.clear();
    for (const job of Object.values(jobs)) if (!job.factionLogistics &&
      ["return_pending", "return_release_pending"].includes(job.status)) returns.add(job.jobID);
    returnCursor = returns.values();
  }
  const portionDetails = (job, actorID, cargo, disposition, nowMs) => ({ corporationID: job.corporationID,
    token: job.jobID, stationID: job.sourceStationID, destinationStationID: job.destinationStationID,
    originalItems: [{ typeID: job.typeID, quantity: job.quantity }],
    portionID: `${job.jobID}:${actorID}:${cargo.issueToken || cargo.generation}`, items: cargo.items,
    disposition, arrivedStationID: disposition === "delivered" ? job.destinationStationID : disposition === "returned" ? job.sourceStationID : 0,
    nowMs });
  function freeze(job, flight, actors, count) {
    if (!job.carrierCargoByActorID) { freezeCargo(job, flight, actors, count); d.persist(job); }
    return job.carrierCargoByActorID;
  }
  function faction(job, nowMs) {
    if (!job.carrierCargoByActorID) return false;
    const pool = d.pool();
    for (const [actorID, cargo] of Object.entries(job.carrierCargoByActorID)) {
      if (job.status === "lost" && cargo.status === "carrying") {
        cargo.status = "lost"; cargo.lossID ||= `whole-job:${job.jobID}`;
        d.persist(job);
      }
      const disposition = cargo.status === "lost" ? "lost" : job.status === "delivery_pending" ? "delivered"
        : job.status === "return_pending" ? "returned" : null;
      if (!disposition || cargo.settlement) continue;
      d.persist(job);
      const result = pool.settleTransferPortion(portionDetails(job, actorID, cargo, disposition,
        disposition === "returned" ? job.returnRecovery.arrivedAtMs : nowMs));
      if (!result.success) throw Error(result.errorMsg || "FREIGHT_PORTION_SETTLEMENT_PENDING");
      cargo.settlement = result.portion; d.persist(job);
    }
    return true;
  }
  function cancel(flight, group, nowMs) {
    const job = d.job(group.task.freightJobID);
    if (!job || ["lost", "cancelled"].includes(job.status)) return true;
    if (job.status === "delivery_pending" || job.status === "delivered") return true;
    if (job.returnRecovery && job.returnRecovery.operationID !== group.id) throw Error("FREIGHT_RETURN_OWNER_COLLISION");
    job.returnRecovery ||= { operationID: group.id, status: "returning", cancelledAtMs: nowMs };
    d.persist(job); return true;
  }
  function returnAtOrigin(flight, group, station, nowMs) {
    loadReturns();
    const job = d.job(group.task.freightJobID);
    if (!job || ["lost", "cancelled", "delivered"].includes(job.status)) return true;
    if (!job.returnRecovery || job.returnRecovery.operationID !== group.id || Number(station.stationID) !== Number(job.sourceStationID) ||
        Number(flight.currentSystemID) !== Number(station.systemID)) throw Error("FREIGHT_PHYSICAL_ORIGIN_RETURN_REQUIRED");
    if (["returned_held", "return_release_pending"].includes(job.status)) {
      if (job.assignedFlightID) { job.returnRecovery.flightID ||= job.assignedFlightID; job.assignedFlightID = ""; d.persist(job); }
      return true;
    }
    if (job.status !== "return_pending") {
      job.returnRecovery.arrivedAtMs = nowMs; job.returnRecovery.holdUntilMs = nowMs + HOUR_MS;
      job.returnRecovery.status = "settling"; job.status = "return_pending";
      d.persist(job);
    }
    if (!job.factionLogistics) returns.add(job.jobID);
    return false; // The economy pulse owns the stock/wallet custody transaction.
  }
  function returned(job) {
    job.status = "returned_held"; job.returnRecovery.status = "held-at-origin";
    for (const cargo of Object.values(job.carrierCargoByActorID)) if (cargo.status === "carrying") cargo.status = "returned";
    d.persist(job);
    returns.delete(job.jobID);
  }
  function release(hold, nowMs) {
    loadReturns();
    const job = d.job(hold.freightJobID);
    if (!job) throw Error("FREIGHT_RETURN_JOB_REQUIRED");
    if (job.status === "cancelled" && job.returnRecovery?.status === "released-at-origin") return true;
    if (nowMs < job.returnRecovery?.holdUntilMs) return false;
    if (job.factionLogistics) {
      for (const [actorID, cargo] of Object.entries(job.carrierCargoByActorID)) if (cargo.status === "returned") {
        const result = d.pool().releaseTransferPortion(portionDetails(job, actorID, cargo, "returned", nowMs));
        if (!result.success) return false;
        cargo.settlement = result.portion;
      }
      released(job, nowMs); return true;
    }
    job.status = "return_release_pending"; d.persist(job); returns.add(job.jobID); return false;
  }
  function released(job, nowMs) {
    job.status = "cancelled"; job.completedAtMs = nowMs;
    job.returnRecovery.status = "released-at-origin"; job.returnRecovery.releasedAtMs = nowMs;
    d.persist(job);
    returns.delete(job.jobID);
  }
  return { freeze, lose: loseCargo, quantity: remainingCargo, faction, cancel, returnAtOrigin, returned, release, released, portionDetails,
    returning(limit = 64) {
      loadReturns(); const picked = [], count = Math.min(returns.size, Math.max(0, Math.min(64, limit)));
      for (let i = 0; i < count; i++) {
        let next = returnCursor.next();
        if (next.done) { returnCursor = returns.values(); next = returnCursor.next(); }
        const job = d.job(next.value); if (job) picked.push(job);
      }
      return picked;
    } };
}

module.exports = { createFreightRecovery };
