"use strict";

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../modApi").livingSimClock.simNow();

const copy = value => JSON.parse(JSON.stringify(value));
const active = operation => ["reserved", "issued"].includes(operation?.status);

const isMixHauler = actor =>
  actor?.haulerMixVersion === 1 && actor.role === "hauler" && Boolean(actor.primaryDoctrineID);

// Retirement, a fetch, capsuleer recovery or an ice loss already owns this pilot.
const claimedElsewhere = (actor, flight) => Boolean(actor.retirementOperationID || flight?.retirementOperationID ||
  actor.fetch || actor.capsuleerRecovery || actor.capsuleerDetached || actor.pendingIceDestruction);

// Only the small, finite starter of a selected hauler-mix pilot. Ordinary
// combat fallback recovery and saved crews without that selection keep their rules.
function waiting(actor, flight) {
  return isMixHauler(actor) && actor.stockDrawn === true && actor.doctrineID === actor.haulerSmallDoctrineID &&
    Number(actor.primaryShipTypeID) > 0 && Number(actor.primaryShipTypeID) !== Number(actor.shipTypeID) &&
    !claimedElsewhere(actor, flight) && !actor.haulerMoveupIntent;
}

function primaryActor(actor, loadout) {
  const next = { ...actor };
  loadout.restorePrimary(next);
  return next;
}

// The existing stock ledger owns every item. A saved intent merely fences the
// return/issue and its actor projection, just as the mining refit owner does.
function createHaulerMoveup(d) {
  const { loadout, condition, normalizeItems } = d;
  const sameItems = (a, b) => JSON.stringify(normalizeItems(a)) === JSON.stringify(normalizeItems(b));
  // One most recent warning identity per live actor, released with that actor.
  const warned = new WeakMap();
  function warn(actor, intent, reason) {
    if (warned.has(actor) && warned.get(actor) === intent.id) return;
    warned.set(actor, intent.id);
    d.warn?.(actor, reason);
  }
  function checkpoint(nowMs) {
    try { return d.checkpoint(nowMs) === true; } catch (_error) { return false; }
  }
  function checkpointPending() {
    try { return d.checkpointPending?.() === true; } catch (_error) { return false; }
  }
  function custody(intent) {
    const ledger = d.ledger();
    const old = ledger.deployments.getIssue(intent.corporationID, intent.oldToken);
    const next = ledger.deployments.getIssue(intent.corporationID, intent.newToken);
    return { old, next, uncommitted: old?.status === "issued" && !active(next) };
  }
  function abandon(actor, intent, reason, nowMs) {
    delete actor.haulerMoveupIntent;
    d.mark(actor);
    // Metadata only: an uncommitted plan keeps its small issue; a later settled
    // fit remains with its recovery/return owner. A refused metadata save never
    // justifies another stock movement or a whole-world startup failure.
    checkpoint(nowMs);
    warn(actor, intent, `discarded exchange intent: ${reason}`);
    return { status: "abandoned", reason };
  }
  function pending(actor, intent, reason) {
    warn(actor, intent, `exchange awaiting replay: ${reason}`);
    return { status: "pending", reason };
  }
  function complete(actor, intent, nowMs) {
    d.mark(actor);
    if (!checkpoint(nowMs)) return pending(actor, intent, "projection save refused");
    delete actor.haulerMoveupIntent;
    d.mark(actor);
    if (!checkpoint(nowMs)) {
      actor.haulerMoveupIntent = intent;
      d.mark(actor);
      return pending(actor, intent, "completion save refused");
    }
    d.moved?.(actor, intent);
    return { status: "complete" };
  }
  function apply(actor, nowMs) {
    const intent = actor.haulerMoveupIntent;
    if (!intent) return { status: "complete" };
    let held;
    try { held = custody(intent); } catch (error) { return pending(actor, intent, error.message); }
    const returned = held.old?.status === "returned" && held.old.actorID === actor.actorID &&
      Number(held.old.shipTypeID) === Number(intent.oldShipTypeID) &&
      held.old.returnSettlement?.operationID === intent.id &&
      Number(held.old.returnSettlement.stationID) === Number(intent.stationID) &&
      sameItems(held.old.returnSettlement.items, intent.oldItems);
    const nextMatches = held.next && intent.next && held.next.actorID === actor.actorID &&
      Number(held.next.stationID) === Number(intent.stationID) &&
      Number(held.next.shipTypeID) === Number(intent.next.shipTypeID) && sameItems(held.next.items, intent.items);
    if (returned && nextMatches && ["lost", "returned"].includes(held.next.status)) {
      return abandon(actor, intent, "larger fit already settled by its later owner", nowMs);
    }
    // A published bigger hull may already have cargo or belong to another trip.
    // Finishing its metadata changes no ship, equipment or stock and must not
    // overwrite damage or magazines captured since that publication.
    if (returned && nextMatches && held.next.status === "issued" && actor.stockDrawn === true &&
        Number(actor.corporationID) === intent.corporationID && actor.stockReservationID === intent.newToken &&
        actor.doctrineID === intent.next.doctrineID && actor.profileID === intent.next.profileID &&
        Number(actor.shipTypeID) === Number(intent.next.shipTypeID)) return complete(actor, intent, nowMs);
    const flight = d.flight(actor);
    if (!flight || flight.phase !== "docked" || flight.materialized || Number(actor.liveEntityID) > 0 ||
        Number(d.berth(actor, flight)) !== Number(intent.stationID) || d.blocked(actor, flight) ||
        d.hasCargo(actor, flight)) return held.uncommitted
      ? abandon(actor, intent, "pilot is travelling or has another custody owner", nowMs)
      : pending(actor, intent, "pilot is travelling or has another custody owner");
    const valid = Number(actor.corporationID) === intent.corporationID &&
      [intent.oldToken, intent.newToken].includes(actor.stockReservationID) &&
      held.old?.actorID === actor.actorID && Number(held.old.shipTypeID) === Number(intent.oldShipTypeID) &&
      ["issued", "returned"].includes(held.old.status) && intent.next &&
      (!active(held.next) || nextMatches) && (held.old.status !== "returned" || returned) &&
      (held.old.status === "issued" || active(held.next));
    if (!valid) {
      if (held.uncommitted) return abandon(actor, intent, "custody changed", nowMs);
      return { status: "inconsistent", reason: "HAULER_MOVEUP_CUSTODY_MISMATCH" };
    }
    if (held.old.status === "issued" && actor.stockReservationID === intent.oldToken) {
      if (condition.damaged(actor)) {
        if (held.uncommitted) return abandon(actor, intent, "small ship needs repair", nowMs);
        let repaired = false;
        try { repaired = d.repair?.(actor, intent.stationID, nowMs) === true; } catch (_error) { /* Keep custody pending. */ }
        if (!repaired || condition.damaged(actor)) return pending(actor, intent, "small ship needs repair");
      }
      const current = d.describeReturn(actor);
      if (!current.success || current.status !== "issued") return held.uncommitted
        ? abandon(actor, intent, "small-ship custody changed", nowMs)
        : { status: "inconsistent", reason: "HAULER_MOVEUP_SMALL_FIT_MISMATCH" };
      // Another owner may have used the small ship while its next fit was held.
      // Before the first return, freeze what is aboard now; after a return, the
      // immutable settlement above remains the replay authority.
      if (!sameItems(current.survivingItems, intent.oldItems)) {
        intent.oldItems = copy(current.survivingItems);
        d.mark(actor);
      }
    }
    // Retry this fence too: an intent retained in memory after a refused save
    // must become durable before any later attempt can move stock.
    // W2 (R31 29 Nov): a bounded PENDING answer (fence still owed / tick budget spent) keeps the intent and retries next tick; only a real refusal abandons.
    if (!checkpoint(nowMs)) return held.uncommitted && !checkpointPending()
      ? abandon(actor, intent, "intent save refused", nowMs) : pending(actor, intent, "checkpoint refused");
    const ledger = d.ledger();
    try {
      const run = () => ledger.deployments.batch(() => {
        const details = { corporationID: intent.corporationID, actorID: actor.actorID,
          stationID: intent.stationID, shipTypeID: intent.next.shipTypeID,
          token: intent.newToken, items: intent.items, skillTier: actor.skillTier, nowMs };
        // Reserve the complete bigger fit before returning anything: the small
        // ship's equipment cannot fill a gap in the waiting bigger package.
        if (!ledger.deployments.reserve(details).success) throw Error("HAULER_MOVEUP_FIT_UNAVAILABLE");
        const returned = ledger.deployments.returnFit({ corporationID: intent.corporationID,
          actorID: actor.actorID, token: intent.oldToken, stationID: intent.stationID,
          remainingItems: intent.oldItems, operationID: intent.id, flightID: actor.flightID, nowMs });
        if (!returned.success) throw Error(returned.errorMsg);
        const issued = ledger.deployments.issue(details);
        if (!issued.success) {
          // b31 P3b F7-1 (R19): only a real pending is a quiet wait; any other refusal stays a reported failure.
          const persistencePending = require("./persistencePending");
          throw persistencePending.isPending(issued) ? persistencePending.namedPending("HAULER_MOVEUP_ISSUE_PENDING")
            : Error(issued.errorMsg || "HAULER_MOVEUP_ISSUE_FAILED");
        }
      });
      if (ledger.factionResources) ledger.factionResources.transaction(run); else run();
    } catch (error) {
      // A transaction can refuse before it takes anything, or stop after a
      // durable stock commit. Read its receipts before deciding what to keep.
      try { held = custody(intent); } catch (_error) { return pending(actor, intent, error.message); }
      return held.uncommitted ? abandon(actor, intent, error.message, nowMs) : pending(actor, intent, error.message);
    }
    Object.assign(actor, copy(intent.next), { stockReservationID: intent.newToken,
      stockGeneration: intent.generation, stockBaseStationID: intent.stationID,
      stockLocationStationID: intent.stationID, stockDrawn: true, awaitingStockShipTypeID: 0,
      shipCondition: null, shipEquipment: null, remainingDroneBay: null, launchedDroneTypes: {} });
    d.clearHullSnapshot?.(actor);
    loadout.notifyFit(actor);
    return complete(actor, intent, nowMs);
  }

  function recover(actor, nowMs = simNow(), { arrivalStationID = 0 } = {}) {
    const flight = d.flight(actor);
    const arriving = Boolean(flight && arrivalStationID > 0 && Number(d.berth(actor, flight)) === Number(arrivalStationID));
    if (actor.haulerMoveupIntent) {
      if (arriving && !flight.materialized && !(Number(actor.liveEntityID) > 0) &&
          !d.blocked(actor, flight) && !d.hasCargo(actor, flight)) d.dock?.(flight, nowMs);
      return apply(actor, nowMs).status === "complete";
    }
    if (!flight || flight.phase !== "docked" && !arriving || flight.materialized || Number(actor.liveEntityID) > 0 ||
        d.blocked(actor, flight) || d.hasCargo(actor, flight)) return false;
    if (!waiting(actor, flight) || condition.damaged(actor)) return false;
    const stationID = d.berth(actor, flight), held = d.describeReturn(actor);
    const next = primaryActor(actor, loadout), fit = d.resolveFit(next), ledger = d.ledger();
    if (!(stationID > 0) || !held.success || held.status !== "issued" || !fit) return false;
    const balances = ledger.factionResources ? null : ledger.deployments.get(actor.corporationID).bases?.[stationID];
    if (fit.items.some(item => (ledger.factionResources
      ? ledger.factionResources.available(Number(actor.factionID), item.typeID, stationID)
      : Number(balances?.[item.typeID] || 0)) < item.quantity)) return false;
    let generation = Number(actor.stockGeneration || 0) + 1;
    let newToken = `${actor.actorID}:${generation}:${next.doctrineID}`;
    while (ledger.deployments.getIssue(actor.corporationID, newToken)) {
      newToken = `${actor.actorID}:${++generation}:${next.doctrineID}`;
    }
    const fields = [...loadout.DOCTRINE_FIELDS, ...loadout.PRIMARY_SHADOW_FIELDS.map(([field]) => field)];
    actor.haulerMoveupIntent = { id: `hauler-moveup:${newToken}`, corporationID: Number(actor.corporationID),
      stationID, generation, newToken, oldToken: actor.stockReservationID, oldShipTypeID: actor.shipTypeID,
      oldItems: copy(held.survivingItems), items: copy(fit.items),
      next: copy(Object.fromEntries(fields.filter(field => next[field] !== undefined).map(field => [field, next[field]]))) };
    if (arriving) d.dock?.(flight, nowMs);
    d.mark(actor);
    return apply(actor, nowMs).status === "complete";
  }
  return { recover, apply };
}

module.exports = { waiting, isMixHauler, claimedElsewhere, primaryActor, createHaulerMoveup };
