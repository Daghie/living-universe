"use strict";

// Frozen with the original single-item freight job, from the target builder's
// existing pilot walk. No loss callback enumerates the population or guesses
// that an absent/cancelled/late hauler was destroyed.
function waitingPilot(actor) {
  return { actorID: actor.actorID, generation: Number(actor.stockGeneration) || 0,
    waitingSinceMs: Number(actor.awaitingStockSinceMs) || 0,
    ...(actor.doctrineID ? { doctrineID: actor.doctrineID } : {}) };
}
function createShipFetchFreightLoss(d) {
  function apply(job, nowMs) {
    if (!job?.factionLogistics || !job.fetchWaitingPilots?.length || job.fetchLossNotifiedAtMs) return false;
    const losses = Object.values(job.carrierCargoByActorID || {}).filter(cargo => cargo.status === "lost" && Number(cargo.lostAtMs) > 0);
    if (!losses.length) return false;
    const lostAtMs = Math.min(...losses.map(cargo => Number(cargo.lostAtMs) || nowMs));
    if (d.notify(job, lostAtMs) !== true) throw Error("SHIP_FETCH_FREIGHT_LOSS_CHECKPOINT_PENDING");
    job.fetchLossNotifiedAtMs = nowMs;
    delete job.fetchWaitingPilots;
    d.mark(job);
    return true;
  }
  return { apply };
}
function notifyWaitingPilots(job, lostAtMs, d) {
  for (const ref of job.fetchWaitingPilots || []) {
    const actor = d.actor(ref.actorID);
    if (!actor || actor.stockDrawn === true || actor.fetch ||
        Number(actor.factionID) !== Number(job.factionID) ||
        Number(actor.homeStationID) !== Number(job.destinationStationID) ||
        (Number(actor.stockGeneration) || 0) !== ref.generation ||
        ref.doctrineID && actor.doctrineID !== ref.doctrineID ||
        (Number(actor.awaitingStockSinceMs) || 0) !== ref.waitingSinceMs) continue;
    actor.fetchFreightLostAtMs = Math.max(Number(actor.fetchFreightLostAtMs) || 0, lostAtMs);
    d.mark(actor);
  }
  return d.checkpoint(lostAtMs);
}
module.exports = { waitingPilot, createShipFetchFreightLoss, notifyWaitingPilots };
