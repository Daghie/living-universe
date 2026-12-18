"use strict";

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../../modApi").livingSimClock.simNow();

// The killmail that stages a player's kill credit is written after the hull's
// wreck (and so after this receipt), so credit that is not there yet is
// collected on later replays for this long before the loss is booked uncredited.
const KILL_CREDIT_GRACE_MS = 60_000;

function createKnownSpaceIceDestructionRecorder(d) {
  const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
  // Pending losses are replaced by this path, so the physical-loss sweep never
  // sees them and never consumes their kill credit. Consume it here, once: the
  // ledger entry is removed on read, so the result is kept on the durable row.
  function collectKillCredit(flight, pending, actorID, nowMs) {
    if (!pending.killCreditPending) return;
    const killerCharacterID = Math.max(0, Math.trunc(Number(d.consumeKillCredit?.(actorID, nowMs)) || 0));
    if (killerCharacterID > 0) {
      pending.killerCharacterID = killerCharacterID;
      pending.killCreditPending = false;
      d.creditPlayerKill?.(pending, killerCharacterID);
      d.mark(flight);
    } else if (nowMs - (Number(pending.telemetryContext?.nowMs) || 0) > KILL_CREDIT_GRACE_MS) {
      pending.killCreditPending = false;
      d.mark(flight);
    }
  }
  function replayPending(flight, nowMs = simNow()) {
    const operation = (flight?.knownSpaceIceExpedition || flight?.gasExpedition);
    if (!operation) return true;
    for (const [actorID, pending] of Object.entries(operation.equipmentLossSettlements || {})) {
      const actor = d.state()?.actors?.[actorID];
      // The loss is owed (stock token, telemetry, durable receipt) whether or not
      // its actor row still exists here. A row that is gone, or now belongs to
      // another flight, only forfeits the actor-row updates; refusing to settle
      // would leave this flight's claim and custody pending for ever.
      const actorOwned = Boolean(actor) && String(actor.flightID) === flight.flightID;
      if (pending.status === "complete") {
        // A later actor-row write can lag the completed flight row. This
        // marker is only a fence for this exact destruction, not a ban on a
        // legitimately issued replacement hull.
        if (actorOwned && actor.pendingIceDestruction === pending.operationID) {
          delete actor.pendingIceDestruction;
          d.markActor?.(actor);
        }
        collectKillCredit(flight, pending, actorID, nowMs);
        if (actorOwned && d.onCompleted?.(actor, flight, pending, nowMs) === false) return false;
        continue;
      }
      if (pending.status !== "settled") {
        let result;
        try {
          result = pending.stockToken ? d.settleEquipmentLoss?.(pending, nowMs)
            : { success: true, receipt: { status: "no-issued-token" } };
        } catch (error) { result = { success: false, errorMsg: String(error.message) }; }
        if (!result?.success) {
          operation.lastError = result?.errorMsg || "ICE_EQUIPMENT_LOSS_SETTLEMENT_PENDING";
          d.mark(flight);
          return false;
        }
        pending.receipt = copy(result.receipt || null);
        pending.status = "settled";
        if (actorOwned) {
          if (!actor.stockReservationID || actor.stockReservationID === pending.stockToken) {
            actor.stockReservationID = null;
            actor.stockDrawn = false;
            actor.stockGeneration = Math.max(Number(actor.stockGeneration) || 0, pending.stockGeneration + 1);
            actor.awaitingStockShipTypeID = Number(actor.primaryShipTypeID || actor.shipTypeID) || pending.shipTypeID;
            actor.awaitingStockSinceMs ||= nowMs;
            actor.shipCondition = null;
            actor.stockLocationStationID = actor.homeStationID;
          }
          actor.losses = Math.max(Number(actor.losses) || 0, pending.lossesBefore + 1);
          actor.replacementCount = Math.max(Number(actor.replacementCount) || 0, pending.replacementsBefore + 1);
          actor.lastRecordedLossEntityID = pending.entityID;
        }
        const journey = flight.missionJourney?.ownerID === operation.ownerID
          ? flight.missionJourney : flight.lastMissionJourney?.ownerID === operation.ownerID
            ? flight.lastMissionJourney : null;
        if (journey) journey.bookedCasualties = [...new Set([...(journey.bookedCasualties || []), actorID])];
        if (actorOwned) d.markActor?.(actor);
      }
      if (!pending.telemetryRecorded) {
        // Credit may already be staged (consume it now) or may arrive with the
        // killmail just after this receipt (collected on a later replay).
        if (pending.killCreditPending === undefined) {
          pending.killerCharacterID = Math.max(0, Math.trunc(Number(d.consumeKillCredit?.(actorID, nowMs)) || 0));
          pending.killCreditPending = pending.killerCharacterID <= 0 && Boolean(d.consumeKillCredit);
        }
        d.recordLossTelemetry?.(pending, pending.killerCharacterID || 0);
        pending.telemetryRecorded = true;
      }
      operation.pendingDurabilityBoundary = "ice-equipment-loss-settlement";
      d.mark(flight);
      let durable = false;
      try { durable = d.checkpoint(nowMs) === true; } catch (_error) { /* Retry exact token later. */ }
      if (!durable) {
        operation.lastError = "ICE_EQUIPMENT_LOSS_PERSISTENCE_PENDING";
        return false;
      }
      delete operation.pendingDurabilityBoundary;
      pending.status = "complete";
      if (actorOwned) {
        if (actor.pendingIceDestruction === pending.operationID) delete actor.pendingIceDestruction;
        d.markActor?.(actor);
      }
      if (actorOwned && d.onCompleted?.(actor, flight, pending, nowMs) === false) return false;
      d.mark(flight);
    }
    return true;
  }
  function record(entity, outcome, nowMs = simNow()) {
    const state = d.state();
    const flightID = String(entity?.livingUniverseFlightID || "");
    const actorID = String(entity?.livingUniverseActorID || "");
    const flight = state?.flights?.[flightID];
    const actor = state?.actors?.[actorID];
    const operation = (flight?.knownSpaceIceExpedition || flight?.gasExpedition);
    const rejected = errorMsg => ({ success: false, errorMsg });
    if (!operation || !actor || !flight.actorIDs?.includes(actorID) ||
        String(actor.flightID) !== flightID || Number(actor.liveEntityID) !== Number(entity.itemID) ||
        (flight.missionID && String(flight.missionID) !== operation.ownerID) ||
        (flight.missionJourney && flight.missionJourney.ownerID !== operation.ownerID) ||
        operation.depositID || operation.deliveryID) return rejected("ICE_DESTRUCTION_OWNER_MISMATCH");
    if (outcome?.kind !== "destroyed-to-wreck" || outcome.removalConfirmed !== true || Number(outcome.wreckID) <= 0 ||
        Number(outcome.sourceEntityID) !== Number(entity.itemID) || !Array.isArray(outcome.cargo)) {
      return rejected("ICE_DESTRUCTION_OUTCOME_UNCONFIRMED");
    }
    const previous = operation.cargoDestructionEvidence?.[actorID];
    const previousLoss = operation.equipmentLossSettlements?.[actorID];
    const replacementLife = operation.resourceFamily === "gas" && previous && previousLoss?.status === "complete" &&
      actor.stockReservationID && actor.stockReservationID !== previousLoss.stockToken &&
      Number(actor.stockGeneration) > previousLoss.stockGeneration;
    if (replacementLife && (entity.capsuleerIssueToken !== actor.stockReservationID ||
        Number(entity.capsuleerStockGeneration) !== Number(actor.stockGeneration))) {
      return rejected("GAS_DESTRUCTION_ISSUED_LIFE_MISMATCH");
    }
    const sourceRecovery = d.beforeRecord?.(flight, actor, outcome, nowMs);
    if (sourceRecovery?.success === false) return sourceRecovery;
    const ore = outcome.cargo.filter(row => !row.moduleID &&
      Number(row.typeID) === Number(operation.typeID)).map(row => ({
      typeID: Number(row.typeID), quantity: Math.max(0, Math.trunc(Number(row.quantity) || 0)),
      volume: Math.max(0, Number(row.volume) || 0), typeName: String(row.itemName || row.typeName || ""),
    })).filter(row => row.quantity > 0);
    const units = ore.reduce((sum, row) => sum + row.quantity, 0);
    const baseLossID = [(operation.resourceFamily || "ice").toUpperCase() + "-CARGO-CASUALTY", operation.ownerID, operation.startedAtMs, actorID].join(":");
    const lossID = previous && !replacementLife ? previous.lossID || baseLossID
      : operation.resourceFamily === "gas" ? `${baseLossID}:${Number(actor.stockGeneration) || 0}:${Number(entity.itemID)}` : baseLossID;
    const evidence = { entityID: Number(entity.itemID), wreckID: Number(outcome.wreckID),
      units, custody: "wreck", globallyDestroyedUnits: 0, observedAtMs: nowMs };
    if (operation.resourceFamily === "gas") evidence.lossID = lossID;
    const prior = replacementLife ? null : previous;
    if (prior && (prior.entityID !== evidence.entityID || prior.wreckID !== evidence.wreckID || prior.units !== units) ||
        Object.hasOwn(operation.cargoLossReceipts || {}, lossID) && operation.cargoLossReceipts[lossID] !== units) {
      operation.lastError = "ICE_DESTRUCTION_RECEIPT_CONFLICT";
      d.mark(flight);
      return rejected(operation.lastError);
    }
    if (!prior) {
      const journey = flight.missionJourney?.ownerID === operation.ownerID ? flight.missionJourney : null;
      operation.destroyedHullEvidence ||= {};
      operation.destroyedHullEvidence[actorID] = {
        snapshot: copy(journey?.hulls?.[actorID] || flight.journeyHullState?.[actorID] || null),
        actualModules: copy(outcome.fittedModules || []), actualCargo: copy(outcome.cargo),
      };
      operation.equipmentLossSettlements ||= {};
      operation.equipmentLossSettlements[actorID] = {
        operationID: `${lossID}:equipment`, entityID: Number(entity.itemID), actorID,
        flightID, corporationID: Number(actor.corporationID) || 0,
        stockToken: actor.stockReservationID || null, stockGeneration: Number(actor.stockGeneration) || 0,
        shipTypeID: Number(actor.shipTypeID) || 0, lossesBefore: Number(actor.losses) || 0,
        replacementsBefore: Number(actor.replacementCount) || 0, status: "pending",
        cloneHome: { stationID: Number(actor.homeStationID), systemID: Number(actor.homeSystemID) },
        telemetryActor: copy({ actorID, flightID, pilot: actor.pilot, role: actor.role,
          shipTypeID: actor.shipTypeID, profileID: actor.profileID,
          corporationID: actor.corporationID, corporationName: actor.corporationName,
          factionName: actor.factionName, factionID: actor.factionID,
          homeStationID: actor.homeStationID, currentSystemID: actor.currentSystemID }),
        telemetryContext: { nowMs, systemID: Number(entity.systemID || actor.currentSystemID) || 0 },
      };
      actor.pendingIceDestruction = `${lossID}:equipment`;
      if (journey) {
        journey.casualties = [...new Set([...(journey.casualties || []), actorID])];
        if (journey.hulls) delete journey.hulls[actorID];
      }
      if (flight.journeyHullState) delete flight.journeyHullState[actorID];
      d.markActor?.(actor);
      operation.cargoDestructionEvidence ||= {};
      operation.cargoDestructionEvidence[actorID] = evidence;
      operation.cargoLossReceipts ||= {};
      operation.cargoLossReceipts[lossID] = units;
      operation.cargoLossActorIDs ||= {};
      operation.cargoLossActorIDs[lossID] = actorID;
      // Keep the exact destruction-time hold until the receipt is durable.
      // These units now belong to the wreck, not to world consumption.
      d.setActorHold(actor, ore);
      operation.pendingDurabilityBoundary = "cargo-destruction-observed";
    }
    if (operation.cargoObservationUnknown) delete operation.cargoObservationUnknown[actorID];
    if (operation.cargoLossObservedUnits) delete operation.cargoLossObservedUnits[actorID];
    operation.cargoLossEvidencePending = Object.keys(operation.cargoObservationUnknown || {}).some(id =>
      !operation.cargoDestructionEvidence?.[id]);
    d.mark(flight);
    // Only a receipt that has not been journaled needs its own checkpoint. Once it
    // is, a retry that is waiting for the settlement checkpoint goes straight to
    // replay: re-checkpointing here would put a fresh batch in flight each time
    // and keep the settlement checkpoint queued behind it forever.
    if (operation.pendingDurabilityBoundary !== "cargo-destruction-observed") {
      return replayPending(flight, nowMs) ? { success: true, replayed: true }
        : rejected(operation.lastError || "ICE_EQUIPMENT_LOSS_SETTLEMENT_PENDING");
    }
    let durable = false;
    try { durable = d.checkpoint(nowMs) === true; } catch (_error) { /* Keep pending evidence. */ }
    if (!durable) {
      operation.lastError = "ICE_DESTRUCTION_RECEIPT_PERSISTENCE_PENDING";
      d.mark(flight);
      return rejected(operation.lastError);
    }
    delete operation.pendingDurabilityBoundary;
    d.mark(flight);
    if (!replayPending(flight, nowMs)) return rejected(operation.lastError || "ICE_EQUIPMENT_LOSS_SETTLEMENT_PENDING");
    return { success: true, lossID, units, wreckID: evidence.wreckID };
  }
  record.replayPending = replayPending;
  return record;
}

module.exports = { createKnownSpaceIceDestructionRecorder };
