"use strict";

const { DeadlineQueue } = require("../../liveEvents/deadlineQueue");
const { skillTierRank } = require("../governance/roleTaxonomy");
const ROLES = new Set(["shuttle", "courier", "market_operator"]);

// Route duties have no external request board. Exchange one qualified pilot
// between two real berths; both rosters retain their size and stock custody.
function createRouteTaskDispatch(d) {
  const byBerth = new Map(), byFlight = new Map(), queue = new DeadlineQueue();
  let visits = 0, candidateReads = 0;
  const key = (stationID, role, corporationID) => `${stationID}:${role}:${corporationID}`;
  function refresh(flight) {
    if (!flight) return;
    for (const [bucket, id] of byFlight.get(flight.flightID) || []) {
      byBerth.get(bucket)?.delete(id);
      if (!byBerth.get(bucket)?.size) byBerth.delete(bucket);
    }
    const indexed = [], stationID = d.berth(flight);
    if (stationID && d.idle(flight) && !flight.capsuleerRouteTransfer) {
      for (const pilot of d.actors(flight)) {
        if (!ROLES.has(pilot.role) || pilot.capsuleerRecovery || pilot.stockDrawn !== true ||
            pilot.pendingIceDestruction || pilot.fetch || pilot.retirementOperationID ||
            pilot.capsuleerDetached && Number(pilot.capsuleerDetached.stationID) !== stationID) continue;
        const bucket = key(stationID, pilot.role, pilot.corporationID);
        if (!byBerth.has(bucket)) byBerth.set(bucket, new Set());
        byBerth.get(bucket).add(pilot.actorID); indexed.push([bucket, pilot.actorID]);
      }
    }
    byFlight.set(flight.flightID, indexed);
    const task = flight.capsuleerRouteTask;
    if (task && (task.status !== "assigned" || flight.capsuleerRouteTransfer?.taskID === task.taskID)) {
      queue.schedule(flight.flightID, task.holdUntilMs);
    } else queue.remove(flight.flightID);
  }
  function hold(flight, row) {
    const pilot = d.pilot(row.ownerPilotID);
    if (!pilot || !ROLES.has(pilot.role) || !String(row.taskID).startsWith("route:")) return;
    if (flight.capsuleerRouteTask?.lossID === row.lossID) return;
    flight.capsuleerRouteTask = { taskID: row.taskID, lossID: row.lossID,
      ownerPilotID: pilot.actorID, role: pilot.role, corporationID: pilot.corporationID,
      factionID: pilot.factionID, skillTier: pilot.skillTier, status: "held", holdUntilMs: row.holdUntilMs };
    refresh(flight);
  }
  function apply(flight, task, transfer, now) {
    const donor = d.flight(transfer.donorFlightID), replacement = d.pilot(transfer.pilotID), old = d.pilot(task.ownerPilotID);
    if (!donor || !replacement || !old) throw Error("CAPSULEER_ROUTE_TRANSFER_IDENTITY_MISSING");
    // A checkpoint may have committed before its reply was lost. Back-references
    // plus the original transfer intent make either replay use the same pilot.
    if (replacement.flightID !== flight.flightID) {
      if (old.flightID !== flight.flightID || replacement.flightID !== donor.flightID ||
          !flight.actorIDs.includes(old.actorID) || !donor.actorIDs.includes(replacement.actorID)) {
        throw Error("CAPSULEER_ROUTE_TRANSFER_CUSTODY_MISMATCH");
      }
      flight.actorIDs = flight.actorIDs.map(id => id === old.actorID ? replacement.actorID : id);
      donor.actorIDs = donor.actorIDs.map(id => id === replacement.actorID ? old.actorID : id);
      replacement.flightID = flight.flightID; old.flightID = donor.flightID;
    }
    delete replacement.capsuleerDetached;
    const demands = task.demandIDs || [];
    flight.replacementDemandIDs = (flight.replacementDemandIDs || []).filter(id => !demands.includes(id));
    donor.replacementDemandIDs = [...new Set([...(donor.replacementDemandIDs || []), ...demands])];
    task.status = "assigned"; task.assignedPilotID = replacement.actorID; task.assignedAtMs = now;
    d.markActor(old); d.markActor(replacement); d.mark(flight); d.mark(donor);
    if (!d.checkpoint(now)) return false;
    delete flight.capsuleerRouteTransfer; delete donor.capsuleerRouteTransfer;
    d.mark(flight); d.mark(donor);
    if (!d.checkpoint(now)) return false;
    refresh(flight); refresh(donor); d.wake(flight, now);
    return true;
  }
  function advance(flight, now) {
    const task = flight.capsuleerRouteTask;
    if (!task || now < task.holdUntilMs) return false;
    if (flight.capsuleerRouteTransfer) return apply(flight, task, flight.capsuleerRouteTransfer, now);
    if (task.status === "assigned") return true;
    const stationID = d.berth(flight);
    if (!stationID || !d.idle(flight, true)) return false;
    const ids = byBerth.get(key(stationID, task.role, task.corporationID));
    let replacement = null;
    for (const id of ids || []) {
      candidateReads++;
      const pilot = d.pilot(id), donor = pilot && d.flight(pilot.flightID);
      if (!pilot || pilot.capsuleerRecovery || pilot.stockDrawn !== true || pilot.factionID !== task.factionID ||
          donor === flight && id !== task.ownerPilotID ||
          skillTierRank(pilot.skillTier) < skillTierRank(task.skillTier) || d.berth(donor) !== stationID ||
          !d.idle(donor) || donor.capsuleerRouteTransfer ||
          pilot.capsuleerDetached && pilot.capsuleerDetached.stationID !== stationID) continue;
      if (id !== task.ownerPilotID) { replacement = pilot; break; }
      replacement ||= pilot;
    }
    if (!replacement) return false;
    if (replacement.actorID === task.ownerPilotID) {
      delete replacement.capsuleerDetached; task.status = "assigned";
      task.assignedPilotID = replacement.actorID; task.assignedAtMs = now;
      d.markActor(replacement); d.mark(flight);
      if (!d.checkpoint(now)) return false;
      refresh(flight); d.wake(flight, now); return true;
    }
    const donor = d.flight(replacement.flightID);
    const transfer = { taskID: task.taskID, lossID: task.lossID, pilotID: replacement.actorID, donorFlightID: donor.flightID };
    flight.capsuleerRouteTransfer = transfer; donor.capsuleerRouteTransfer = transfer;
    d.mark(flight); d.mark(donor);
    if (!d.checkpoint(now)) return false;
    return apply(flight, task, transfer, now);
  }
  function tick(now, limit = 32) {
    for (let i = 0; i < limit; i++) {
      const next = queue.popDue(now); if (!next) break;
      visits++;
      const flight = d.flight(next.key); if (!flight) continue;
      try { if (advance(flight, now)) continue; } catch (error) { d.error?.(error); }
      queue.schedule(next.key, now + 60_000);
    }
  }
  function rebuild() {
    byBerth.clear(); byFlight.clear(); queue.clear();
    for (const flight of d.flights()) refresh(flight);
  }
  // b28 solo split: a flight row deleted at runtime drops its index entries (refresh(undefined) cannot).
  function forget(flightID) {
    for (const [bucket, id] of byFlight.get(flightID) || []) {
      byBerth.get(bucket)?.delete(id);
      if (!byBerth.get(bucket)?.size) byBerth.delete(bucket);
    }
    byFlight.delete(flightID);
    queue.remove(flightID);
  }
  return { hold, refresh, forget, tick, rebuild, status: () => ({ visits, candidateReads, queued: queue.size }) };
}
module.exports = { createRouteTaskDispatch };
