"use strict";

// A casualty is booked immediately. Regrouping the flight waits for its survivors
// to disengage. Keeping the dead entity ID on the actor until regrouping also
// lets subsequent ticks distinguish an old casualty from a newly lost wingmate.
function hasRecordedPhysicalLoss(actor) {
  return Number(actor && actor.liveEntityID) > 0 &&
    actor.lastRecordedLossEntityID === actor.liveEntityID;
}

// A stored native hull stands in for a missing scene entity: native destruction cascades the
// hull and controller rows, so a surviving row means the ship was dematerialized, not killed.
// That is only true while the row follows the ship. A path that removes the scene entity
// without cascading would leave a dead ship looking alive for ever, so a hull that is neither
// back in the scene nor gone from the store within this window is reported once. It is never
// booked as a loss from here: the row may be the only record of a real survivor.
const STORED_HULL_STALE_MS = 10 * 60_000;
const MISSING_LOSS_EVIDENCE_STALE_MS = 10 * 60_000;
const STORED_HULL_WATCH_LIMIT = 4096;

function createFlightLossRecovery({
  getState, getFlightActors, getLiveEntities, isFlightPinnedByCombat, isFlightObserved,
  getEconomy, consumeKillCredit, recordShipDestruction, describeVictim,
  cleanupPhysicalFlight, getReplacementMs, syncActorSystem,
  getStoredHull = () => null, logPhysicalLoss = () => {}, logStoredHullStale = () => {},
  logMissingLossEvidence = () => {},
  // `authorities` is the flight-authority registry: an owner that parks its own
  // casualty at the loss location answers preserveLossLocation and this module
  // stops short of routing the flight home.
  markActorDirty, markFlightDirty, dockedPhase, authorities, recoverGroup, confirmedLoss,
  releaseBudget = () => {},
}) {
  // flightID:entityID -> when the stored-hull branch first answered for it, and whether it was
  // reported. Only entries for a hull that is currently missing from its scene exist.
  const storedHullSince = new Map();
  // flightID:entityID -> when PHYSICAL_LOSS_EVIDENCE_PENDING first saw a hull missing with no
  // stored row and no destruction outcome. Reported once after MISSING_LOSS_EVIDENCE_STALE_MS.
  const missingEvidenceSince = new Map();

  function watchStoredHull(flight, entityID, nowMs) {
    const key = `${flight.flightID}:${entityID}`;
    const watch = storedHullSince.get(key);
    if (!watch) {
      storedHullSince.set(key, { sinceMs: nowMs, reported: false });
      if (storedHullSince.size > STORED_HULL_WATCH_LIMIT) {
        storedHullSince.delete(storedHullSince.keys().next().value);
      }
      return;
    }
    if (watch.reported || nowMs - watch.sinceMs < STORED_HULL_STALE_MS) return;
    watch.reported = true;
    const state = getState();
    if (state && state.metrics) {
      state.metrics.storedHullStale = (Number(state.metrics.storedHullStale) || 0) + 1;
    }
    logStoredHullStale(flight, entityID, nowMs - watch.sinceMs);
  }

  function watchMissingEvidence(flight, actor, nowMs) {
    const key = `${flight.flightID}:${actor.liveEntityID}`;
    const watch = missingEvidenceSince.get(key);
    if (!watch) {
      missingEvidenceSince.set(key, { sinceMs: nowMs, reported: false });
      if (missingEvidenceSince.size > STORED_HULL_WATCH_LIMIT) {
        missingEvidenceSince.delete(missingEvidenceSince.keys().next().value);
      }
      return;
    }
    if (watch.reported || nowMs - watch.sinceMs < MISSING_LOSS_EVIDENCE_STALE_MS) return;
    watch.reported = true;
    const state = getState();
    if (state && state.metrics) {
      state.metrics.missingLossEvidenceStale = (Number(state.metrics.missingLossEvidenceStale) || 0) + 1;
    }
    logMissingLossEvidence(flight, actor, nowMs - watch.sinceMs);
  }

  // options.chaser = { entityIDs, systemID } (combat-w4): book the loss of a hull DETACHED from this flight and flying in another
  // system. Only the hull list and the place of the loss come from the chaser; every write still goes to the real flight, whose own
  // entityIDs / currentSystemID are never touched (nothing to save, index or reschedule under borrowed values).
  function handleLoss(route, flight, runtime, nowMs, options = {}) {
    const chaser = options.chaser || null;
    const lossSystemID = chaser ? chaser.systemID : flight.currentSystemID;
    const hullIDs = chaser ? chaser.entityIDs : flight.entityIDs;
    const live = new Set(getLiveEntities(runtime, chaser ? { currentSystemID: chaser.systemID, entityIDs: chaser.entityIDs } : flight)
      .map(entity => entity.itemID));
    // Native destruction cascades the hull and controller rows. A matching
    // stored hull is a surviving projection, not evidence of a combat death --
    // for a bounded time; see STORED_HULL_STALE_MS.
    const missing = new Set();
    for (const id of hullIDs || []) {
      if (live.has(id)) {
        if (storedHullSince.size > 0) storedHullSince.delete(`${flight.flightID}:${id}`);
        if (missingEvidenceSince.size > 0) missingEvidenceSince.delete(`${flight.flightID}:${id}`);
      } else if (getStoredHull(id, flight)) {
        if (missingEvidenceSince.size > 0) missingEvidenceSince.delete(`${flight.flightID}:${id}`);
        watchStoredHull(flight, id, nowMs);
      } else {
        if (storedHullSince.size > 0) storedHullSince.delete(`${flight.flightID}:${id}`);
        missing.add(id);
      }
    }
    if (missing.size === 0) return false;

    const candidates = getFlightActors(flight).filter(actor => (
      missing.has(actor.liveEntityID) && !hasRecordedPhysicalLoss(actor) && !actor.pendingIceDestruction
    ));
    const proofs = new Map(candidates.map(actor => [actor.actorID, confirmedLoss?.(actor, flight)]));
    if (confirmedLoss && candidates.some(actor => !proofs.get(actor.actorID))) {
      for (const actor of candidates) {
        if (proofs.get(actor.actorID)) {
          if (missingEvidenceSince.size > 0) missingEvidenceSince.delete(`${flight.flightID}:${actor.liveEntityID}`);
        } else {
          watchMissingEvidence(flight, actor, nowMs);
        }
      }
      flight.lastError = "PHYSICAL_LOSS_EVIDENCE_PENDING";
      flight.nextTransitionAtMs = nowMs + 60_000; markFlightDirty(flight);
      return true;
    }
    if (missingEvidenceSince.size > 0) {
      for (const actor of candidates) missingEvidenceSince.delete(`${flight.flightID}:${actor.liveEntityID}`);
    }
    const actors = candidates;
    if (actors.length > 0) {
      const state = getState();
      const economy = getEconomy();
      const encounterID = `flight-loss:${flight.flightID}:${nowMs}`;
      // Describe the hull that died before recordShipDestruction issues a fallback.
      const victims = actors.map(actor => describeVictim(actor, {
        targetSystemID: lossSystemID,
      }));
      if (!recoverGroup && actors.some(actor => actor.role === "hauler")) {
        economy.notifyFlightLoss(flight, actors.map(actor => actor.actorID), nowMs);
      }
      if (flight.miningManifest && !recoverGroup) {
        flight.miningManifest.depositStatus = "lost";
        flight.miningManifest.depositedAtMs = nowMs;
        flight.miningManifest.lastError = "MINING_FLIGHT_LOSS";
      }
      for (const actor of actors) {
        logPhysicalLoss(actor, flight);
        const entityID = actor.liveEntityID, generation = actor.stockGeneration, issueToken = actor.stockReservationID;
        const lossesBefore = Number(actor.losses) || 0, replacementsBefore = Number(actor.replacementCount) || 0;
        if (!recoverGroup) {
          actor.losses = lossesBefore + 1;
          actor.replacementCount = replacementsBefore + 1;
        }
        const killerCharacterID = consumeKillCredit(actor.actorID, nowMs);
        recordShipDestruction(actor, "physical", {
          nowMs, systemID: lossSystemID, encounterID, killerCharacterID,
          entityID, generation, issueToken, lossesBefore, replacementsBefore,
          ...proofs.get(actor.actorID),
        });
        actor.lastRecordedLossEntityID = entityID;
        markActorDirty(actor);
        if (killerCharacterID > 0) {
          state.metrics.playerCreditedPhysicalLosses =
            (Number(state.metrics.playerCreditedPhysicalLosses) || 0) + 1;
        }
      }
      if (!recoverGroup) economy.registerSalvageOpportunity?.({ encounterID, victims, systemID: lossSystemID, nowMs });
      state.metrics.replacements += actors.length;
      flight.replacementDemandIDs = [...new Set([
        ...(flight.replacementDemandIDs || []),
        ...(!recoverGroup ? economy.registerReplacementLoss({ encounterID, victims, nowMs }) : []),
      ].map(String).filter(Boolean))];
    }

    if (recoverGroup) {
      // Preserve real surviving hulls and their node. The group controller owns
      // any fallback; it never moves them as a side effect of booking a clone.
      if (!chaser) {      // (a detached hull is not in the flight's own list: the wing's hulls and state stay as they are)
        flight.entityIDs = (flight.entityIDs || []).filter(id => !missing.has(id));
        flight.leadEntityID = flight.entityIDs[0] || 0;
        if (!flight.entityIDs.length) { flight.materialized = false; releaseBudget(flight); }
      }
      recoverGroup(flight, actors, nowMs);
      markFlightDirty(flight);
      return Boolean(flight.capsuleerGroupRecovery) && options.preserveFlight !== true;
    }

    if (options.preserveFlight === true) return false;

    // Use current combat state, not the travel pin's ten-minute release. A
    // replacement timer must never delete a living, tackled opponent.
    if (isFlightPinnedByCombat(runtime, flight, nowMs)) {
      flight.lastTransitionReason = "loss-recovery-held-in-combat";
      markFlightDirty(flight);
      return true;
    }

    cleanupPhysicalFlight(flight);
    if (authorities.preserveLossLocation(flight, nowMs, getState())) {
      syncActorSystem(flight);
      markFlightDirty(flight);
      return true;
    }
    flight.currentNodeIndex = 0;
    flight.currentSystemID = route.systemIDs[0];
    flight.direction = 1;
    flight.phase = dockedPhase;
    flight.nextTransitionAtMs = nowMs + getReplacementMs();
    flight.lastTransitionReason = "loss-replacement-scheduled";
    flight.lastError = `SHIP_LOSS:${missing.size}`;
    syncActorSystem(flight);
    markFlightDirty(flight);
    return true;
  }

  function isFlightWarping(runtime, flight) {
    const scene = runtime && runtime.scenes instanceof Map
      ? runtime.scenes.get(Number(flight.currentSystemID) || 0) : null;
    // Committed to a warp: in mode WARP, or its order waits in the scene's movement queue
    // for the next Destiny tick (EveJS 261028; this was pendingWarp and warpState).
    return flight.materialized === true && getLiveEntities(runtime, flight).some(entity =>
      entity.mode === "WARP" || entity.sessionlessWarpIngress ||
      (typeof scene?.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity)));
  }

  // Both roaming entry points must check before supply holds or projecting a
  // new group location. Either operation can otherwise erase a fighting wing.
  function holdForRoaming(route, flight, runtime, nowMs) {
    return flight.materialized === true && isFlightObserved(runtime, flight) && (
      (route && handleLoss(route, flight, runtime, nowMs)) ||
      isFlightPinnedByCombat(runtime, flight, nowMs) || isFlightWarping(runtime, flight)
    );
  }

  return { handleLoss, holdForRoaming, isFlightWarping };
}

module.exports = {
  createFlightLossRecovery, hasRecordedPhysicalLoss, STORED_HULL_STALE_MS, MISSING_LOSS_EVIDENCE_STALE_MS,
};
