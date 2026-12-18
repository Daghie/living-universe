"use strict";

const copy = value => JSON.parse(JSON.stringify(value));
const fail = errorMsg => ({ success: false, errorMsg });

// Provisional reviewer reading of #275: existing Manufacturers receive one
// fitted frigate, too. Return the surviving Badger package at the actual berth.
// A frozen intent fences stock before actor publication, like mining refits.
function createShipExchange(d) {
  function apply(actor, nowMs) {
    const intent = actor.manufacturerExchangeIntent;
    if (!intent) return { success: true, changed: false };
    if (Number(actor.corporationID) !== intent.corporationID ||
        ![intent.oldToken, intent.newToken].includes(actor.stockReservationID)) {
      return fail("MANUFACTURER_EXCHANGE_CUSTODY_CHANGED");
    }
    const ledger = d.ledger();
    try {
      ledger.factionResources.transaction(() => ledger.deployments.batch(() => {
        const old = ledger.deployments.returnFit({ corporationID: intent.corporationID,
          actorID: actor.actorID, token: intent.oldToken, stationID: intent.stationID,
          remainingItems: intent.oldItems, operationID: intent.id, flightID: actor.flightID, nowMs });
        if (!old.success) throw Error(old.errorMsg);
        const details = { corporationID: intent.corporationID, actorID: actor.actorID,
          stationID: intent.stationID, shipTypeID: intent.shipTypeID, items: intent.items, nowMs };
        const credit = ledger.deployments.credit({ ...details, token: intent.id, kind: "manufacturer-transport-upgrade",
          authority: "living-universe-manufacturer-transport", reason: "Owner #275: one cargo frigate replaces the held Badger" });
        if (!credit.success) throw Error(credit.errorMsg);
        const draw = { ...details, token: intent.newToken, skillTier: actor.skillTier };
        const reserved = ledger.deployments.reserve(draw);
        if (!reserved.success) throw Error(reserved.errorMsg);
        const issued = ledger.deployments.issue(draw);
        if (!issued.success) throw Error(issued.errorMsg);
      }));
    } catch (error) { return fail(error.message); }
    d.assign(actor, intent.doctrineID);
    Object.assign(actor, { stockReservationID: intent.newToken, stockGeneration: intent.generation,
      stockDrawn: true, stockBaseStationID: intent.stationID, stockLocationStationID: intent.stationID,
      awaitingStockShipTypeID: 0, shipCondition: null, shipEquipment: null, remainingDroneBay: null,
      manufacturerTransportUpgrade: { revision: 1, token: intent.id, oldToken: intent.oldToken,
        newToken: intent.newToken, stationID: intent.stationID, atMs: nowMs } });
    d.clearHullSnapshot?.(actor);
    d.mark(actor);
    if (!d.checkpoint(nowMs)) return fail("MANUFACTURER_EXCHANGE_PROJECTION_PENDING");
    delete actor.manufacturerExchangeIntent;
    d.mark(actor);
    if (!d.checkpoint(nowMs)) {
      actor.manufacturerExchangeIntent = intent; d.mark(actor);
      return fail("MANUFACTURER_EXCHANGE_COMPLETION_PENDING");
    }
    return { success: true, changed: true };
  }
  function exchange(actor, nowMs) {
    if (actor.manufacturerExchangeIntent) return apply(actor, nowMs);
    if (actor.role !== "manufacturer" || actor.manufacturerTransportUpgrade) return { success: true, changed: false };
    const selected = d.selected(actor);
    if (!selected || selected.next.doctrineID === actor.doctrineID) return { success: true, changed: false };
    if (actor.fetch || actor.capsuleerRecovery || actor.retirementOperationID ||
        actor.pendingIceDestruction || Number(actor.liveEntityID) > 0 || d.busy?.(actor)) return fail("MANUFACTURER_EXCHANGE_BUSY");
    // No replacement grant for a destroyed ship: keep today's finite-stock
    // replacement rule. Its intended frigate is used by the normal stock draw.
    if (actor.stockDrawn === false && !actor.stockReservationID) {
      d.assign(actor, selected.next.doctrineID);
      actor.awaitingStockShipTypeID = actor.shipTypeID;
      d.mark(actor);
      return { success: d.checkpoint(nowMs), changed: true, grounded: true };
    }
    const stationID = d.berth(actor);
    const held = d.describeReturn(actor);
    const fit = d.resolveFit(selected.next);
    if (!(stationID > 0) || !held.success || held.status !== "issued" || !fit) return fail("MANUFACTURER_EXCHANGE_BERTH_OR_ISSUE_REQUIRED");
    const generation = (Number(actor.stockGeneration) || 0) + 1;
    actor.manufacturerExchangeIntent = { revision: 1, id: `pilot-manufacturer-transport:v1:${actor.actorID}`,
      corporationID: Number(actor.corporationID), stationID, oldToken: actor.stockReservationID,
      oldItems: copy(held.survivingItems), items: copy(fit.items), generation,
      newToken: `${actor.actorID}:${generation}:${selected.next.doctrineID}`,
      doctrineID: selected.next.doctrineID, shipTypeID: selected.next.shipTypeID };
    d.mark(actor);
    if (!d.checkpoint(nowMs)) return fail("MANUFACTURER_EXCHANGE_INTENT_PENDING");
    return apply(actor, nowMs);
  }
  return { exchange, apply };
}

module.exports = { createShipExchange };
