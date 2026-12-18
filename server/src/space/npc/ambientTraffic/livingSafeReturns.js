"use strict";

const { createSafeReturns } = require("../../../_secondary/capsuleerRecovery/safeReturns");
const { outcomeKey } = require("../../../_secondary/capsuleerRecovery/outcomes");
const returnCredits = require("../../../_secondary/capsuleerRecovery/returnCredits");
const condition = require("./livingDeploymentCondition");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const normalize = rows => {
  const totals = new Map();
  for (const row of rows) if (Number(row.quantity) > 0)
    totals.set(Number(row.typeID), (totals.get(Number(row.typeID)) || 0) + Number(row.quantity));
  return [...totals].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
};

function createLivingSafeReturns(d) {
  function current(row) {
    const actor = d.state().actors[row.actorID];
    if (!actor || actor.stockReservationID !== row.issueToken ||
        Number(actor.stockGeneration || 0) !== row.generation) return false;
    // A cold population checkpoint may still name a fit already lost in stock.
    // Its credit proof can finish the intent but cannot restore that hull.
    if (d.ledger().deployments.getIssue(row.corporationID, row.issueToken)?.status !== "issued") return false;
    if (actor.capsuleerProjectionID && actor.capsuleerProjectionID !== row.projectionID) return false;
    if (actor.liveEntityID && Number(actor.liveEntityID) !== row.entityID) return false;
    const entity = actor.liveEntityID && (d.entity(actor.liveEntityID) || d.native.getNativeEntity(actor.liveEntityID));
    return !entity || (entity.capsuleerProjectionID || "") === row.projectionID;
  }
  return createSafeReturns({
    DeadlineQueue: d.DeadlineQueue,
    storage: d.storage, epoch: () => d.state()?.createdAtMs, home: d.home,
    actor(entity) {
      const actor = d.state()?.actors?.[entity.livingUniverseActorID];
      return actor && actor.stockReservationID === entity.capsuleerIssueToken &&
        Number(actor.stockGeneration || 0) === Number(entity.capsuleerStockGeneration || 0) ? actor : null;
    },
    pending: row => d.pending(row.actorID, row.issueToken, row.generation),
    quiesce: row => d.quiesce?.(row),
    reconcileLoss(row) {
      // An upgrade may retain a return from before combat saw active holds.
      // Exact confirmed destruction owns that cargo even if fit-loss settlement
      // is retrying. Its recovery owner settles stock after this hold clears;
      // absence, elapsed time or a newer pilot generation alone are not proof.
      const loss = d.storage.get("outcomes", outcomeKey(row.entityID, {
        worldCreatedAtMs: row.worldCreatedAtMs, pilotID: row.actorID,
        issueToken: row.issueToken, generation: row.generation,
      }));
      if (!loss || !["confirmed", "complete"].includes(loss.phase) || loss.removalConfirmed !== true ||
          Number(loss.sourceEntityID) !== row.entityID || loss.pilot?.ownerKind !== "livingUniverse" ||
          loss.pilot.worldCreatedAtMs !== row.worldCreatedAtMs || loss.pilot.pilotID !== row.actorID ||
          loss.pilot.issueToken !== row.issueToken || Number(loss.pilot.generation || 0) !== row.generation ||
          Number(loss.pilot.corporationID) !== Number(row.corporationID)) return null;
      const issue = d.ledger().deployments.getIssue(row.corporationID, row.issueToken, { fence: true });
      if (!issue || issue.actorID !== row.actorID || Number(issue.shipTypeID) !== Number(row.shipTypeID))
        throw Error("SAFE_RETURN_COMBAT_ISSUE_REQUIRED");
      const details = { ...row, operationID: row.id };
      // A committed proof still uses the backend's full replay validation,
      // without projecting the obsolete hull while loss settlement retries.
      if (returnCredits.credited(issue, details, returnCredits.proof(details)))
        return { id: loss.id, acknowledgeCredit: true };
      if (issue.status !== "issued" && !(issue.status === "lost" && issue.lossSettlement?.operationID === loss.id))
        throw Error("SAFE_RETURN_COMBAT_LOSS_SETTLEMENT_REQUIRED");
      return { id: loss.id };
    },
    capture(actor, entity) {
      const saved = copy(actor);
      condition.capture(saved, entity, d.native);
      condition.reconcileDrones(saved, d.entity);
      const managedBay = d.droneBay?.(entity);
      if (managedBay) saved.remainingDroneBay = copy(managedBay);
      const nativeCargo = d.native.listNativeCargoForEntity(entity.itemID)
        .filter(row => !Number(row.moduleID) && Number(row.flagID) !== 87);
      let cargo = normalize(nativeCargo);
      const flight = d.state().flights[actor.flightID];
      const freight = d.economy().describeSafeReturnCargo?.(actor, flight, nativeCargo) || null;
      const other = new Map(cargo.map(row => [row.typeID, row.quantity]));
      const research = d.captureResearchJourney?.(actor, flight, nativeCargo, entity);
      if (research) for (const item of research.items) {
        other.set(item.typeID, (other.get(item.typeID) || 0) - item.quantity);
      }
      if (freight) for (const item of freight.items) {
        if ((other.get(item.typeID) || 0) < item.quantity) throw Error("SAFE_RETURN_FREIGHT_CARGO_REQUIRED");
        if (freight.factionLogistics || freight.settled) other.set(item.typeID, other.get(item.typeID) - item.quantity);
      }
      // A completed delivery receipt owns goods still left in a stale physical
      // projection. They are absent from the returning pilot's cargo custody.
      if (freight?.settled) cargo = normalize([...other].map(([typeID, quantity]) => ({ typeID, quantity })));
      if (research) cargo = normalize([...other].map(([typeID, quantity]) => ({ typeID, quantity })));
      return { shipTypeID: actor.shipTypeID, shipCondition: saved.shipCondition,
        shipEquipment: saved.shipEquipment, remainingDroneBay: saved.remainingDroneBay,
        cargo, otherCargo: normalize([...other].map(([typeID, quantity]) => ({ typeID, quantity }))), freight,
        ...(research?.snapshot ? { researchJourney: research.snapshot } : {}) };
    },
    credit(row) {
      const ledger = d.ledger();
      ledger.factionAccess?.configure(d.state());
      if (!ledger.deployments.getIssue(row.corporationID, row.issueToken))
        ledger.factionResources.importDeployments();
      return ledger.deployments.safeReturnIssuedFit({ ...row, operationID: row.id, nowMs: row.atMs }).success;
    },
    project(row) {
      // An older prepared return may overlap a newer saved projection from an
      // earlier build. Its frozen credit/removal must not change that sortie.
      if (!current(row)) return true;
      if (row.researchJourney) return d.projectResearchJourney(row);
      if (d.settleMiningCargo?.(row) === false) return false;
      const actor = d.state().actors[row.actorID];
      const flight = d.state().flights[row.flightID];
      if (d.economy().completeSafeReturnCargo?.(actor, flight, row) === false) return false;
      actor.shipCondition = copy(row.shipCondition);
      actor.shipEquipment = copy(row.shipEquipment);
      actor.remainingDroneBay = copy(row.remainingDroneBay);
      actor.miningHold = { ore: [], volumeM3: 0 };
      actor.state = "safe_return_pending";
      actor.stockLocationStationID = row.stationID;
      actor.stockBaseStationID = row.stationID;
      actor.capsuleerDetached = { stationID: row.stationID, systemID: row.systemID, safeReturnID: row.id };
      actor.lastSafeReturnID = row.id;
      d.cleanupDrones?.(actor, row);
      actor.launchedDroneTypes = {}; actor.liveDroneEntityIDs = [];
      if (flight) {
        if (flight.salvageManifest && actor.lastSafeReturnCargoID !== row.id) {
          const returned = new Map(row.cargo.map(item => [item.typeID, item.quantity]));
          flight.salvageManifest.outputs = (flight.salvageManifest.outputs || []).flatMap(item => {
            const used = Math.min(Number(item.quantity), returned.get(Number(item.typeID)) || 0);
            returned.set(Number(item.typeID), (returned.get(Number(item.typeID)) || 0) - used);
            return item.quantity > used ? [{ ...item, quantity: item.quantity - used }] : [];
          });
        }
        if (flight.miningManifest) {
          flight.miningManifest.ore = normalize((flight.actorIDs || []).flatMap(id => d.state().actors[id]?.miningHold?.ore || []));
          flight.miningManifest.totalVolumeM3 = (flight.actorIDs || []).reduce((sum, id) => sum +
            Number(d.state().actors[id]?.miningHold?.volumeM3 || 0), 0);
        }
        for (const saved of [flight.journeyHullState?.[row.actorID], flight.missionJourney?.hulls?.[row.actorID]])
          if (saved) { saved.cargo = (saved.cargo || []).filter(item => Number(item.moduleID) || Number(item.flagID) === 87); }
        d.markFlight(flight);
      }
      actor.lastSafeReturnCargoID = row.id;
      d.markActor(actor);
      return d.checkpoint(row.atMs);
    },
    remove(row) {
      if (d.removeProjection?.(row) === false) return false;
      const stored = d.native.getNativeEntity(row.entityID);
      if (stored && stored.livingUniverseActorID === row.actorID && stored.capsuleerIssueToken === row.issueToken &&
          Number(stored.capsuleerStockGeneration || 0) === row.generation &&
          (stored.capsuleerProjectionID || "") === row.projectionID &&
          d.native.removeNativeEntityCascade(row.entityID, { capsuleerRemoval: "handoff" }).success !== true) return false;
      return d.native.flushNativeRemoval?.().success !== false;
    },
    complete(row) {
      if (!current(row)) return true;
      if (row.researchJourney) return d.completeResearchJourney(row);
      const actor = d.state().actors[row.actorID], flight = d.state().flights[row.flightID];
      actor.liveEntityID = 0; actor.state = "docked"; actor.currentSystemID = row.systemID;
      if (flight) {
        flight.entityIDs = (flight.entityIDs || []).filter(id => Number(id) !== row.entityID);
        if (Number(flight.leadEntityID) === row.entityID) flight.leadEntityID = flight.entityIDs[0] || 0;
        if (!flight.entityIDs.length) { flight.materialized = false; d.releaseBudget(flight); }
        if (!(flight.actorIDs || []).some(id => {
          const member = d.state().actors[id];
          return member && !member.capsuleerDetached && !member.capsuleerRecovery;
        })) {
          // There is no surviving sortie to keep working or travelling. This
          // closes its projection without a casualty, clone, task hold or fit.
          if (flight.missionJourney) {
            const journey = flight.missionJourney;
            flight.journeyHullState = journey.hulls;
            flight.lastMissionJourney = { ownerID: journey.ownerID, status: "safe-returned", endedAtMs: row.atMs,
              casualties: journey.casualties || [], bookedCasualties: journey.bookedCasualties || [] };
            flight.missionJourney = null;
          }
          flight.phase = "docked";
          flight.currentSystemID = row.systemID;
          flight.virtualTravel = null; flight.warpPlan = null; flight.poweredUndock = null; flight.miningFleetID = 0;
          flight.lastTransitionReason = "noncombat-safe-return";
          d.dockFlight?.(flight, row);
        }
        d.markFlight(flight);
      }
      d.markActor(actor);
      return d.checkpoint(row.atMs);
    },
  });
}

module.exports = { createLivingSafeReturns };
