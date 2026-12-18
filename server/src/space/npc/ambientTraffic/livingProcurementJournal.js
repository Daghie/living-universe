"use strict";

const { failItem } = require("../../../_secondary/economyFailureIsolation");
const bidIndex = require("../../../_secondary/factionMarkets/factionBidIndex");

const { randomUUID } = require("node:crypto");
const { simNow } = require("./livingSimClock");
const log = require("../../../utils/logger");
const orderDuration = require("../../../_secondary/factionMarkets/orderDuration");

const money = value => Math.round(Number(value) * 100) / 100;
// An older daemon never sweeps faction orders; cancel one this long past due.
const EXPIRY_FALLBACK_MS = 6 * 3_600_000;
const EXPIRIES_PER_RECOVERY = 8;

// The economy owns cash and the daemon owns order quantity. Persist the intent
// before crossing that boundary; an uncertain response never releases escrow.
function createProcurementJournal({ state, checkpoint, call, accountFor, reportFailure, orderExpiry = () => false }) {
  if (typeof checkpoint !== "function") throw new Error("PROCUREMENT_CHECKPOINT_REQUIRED");
  const procurement = state.procurement;
  procurement.pendingPlacements ||= {};
  // C1c: a checkpoint that reports `false` (persistState's fail-closed answer) is a failed durable
  // fence exactly like one that throws. place() must never reach PlaceOrder after it.
  const save = (...orders) => {
    if (checkpoint(orders.map(order => order.orderID)) === false) throw new Error("PROCUREMENT_CHECKPOINT_FAILED");
    // b24: keep the in-memory faction bid index (seed-price floor) current; O(1) per saved bid.
    bidIndex.noteSaved(procurement, orders);
  };
  // b21 market reset: bids released because their market order is gone, per
  // faction, until flushMissingLog() reports them. Log only; nothing reads it.
  const missing = new Map();
  function noteMissing(factionID, refundISK) {
    const tally = missing.get(factionID) || { count: 0, escrowISK: 0 };
    tally.count += 1;
    tally.escrowISK = money(tally.escrowISK + refundISK);
    missing.set(factionID, tally);
  }
  // INFO only when something was released: one line per faction, then one total with the
  // bids still open after the pass. Then the tally starts over.
  function flushMissingLog() {
    if (!missing.size) return;
    let bids = 0, escrowISK = 0;
    for (const [factionID, tally] of [...missing].sort((a, b) => a[0] - b[0])) {
      bids += tally.count;
      escrowISK = money(escrowISK + tally.escrowISK);
      log.info(`[Procurement] reset release faction=${factionID} bids=${tally.count} escrowISK=${tally.escrowISK.toFixed(2)}`);
    }
    const open = Object.values(procurement.orders).filter(order => order.state === "open").length;
    log.info(`[Procurement] reset release total bids=${bids} escrowISK=${escrowISK.toFixed(2)} openBidsNow=${open}`);
    missing.clear();
  }
  function account(order) {
    const result = accountFor(procurement, order.corporationID);
    if (!result) throw new Error("PROCUREMENT_ACCOUNT_MISSING");
    return result;
  }
  async function finishPlacement(intent) {
    // Also fences a prior local write whose flush failed in this process.
    save();
    const placed = await call("PlaceOrder", intent.request);
    const orderID = String(placed && placed.order_id || "");
    if (!/^[1-9][0-9]*$/.test(orderID)) throw new Error("PROCUREMENT_RECEIPT_INVALID");
    const order = { ...intent.order, orderID, state: "open" };
    // b21 market reset: the daemon just gave this id to a new order, so an
    // older bid recorded under it is gone. Return its escrow before the record
    // is replaced, or that ISK stays locked with nothing naming it.
    const prior = procurement.orders[orderID];
    if (prior && prior.escrowISK > 0) {
      prior.closeReason = "PROCUREMENT_MARKET_ORDER_MISSING";
      // World time (sim clock), like every other stamp in this journal.
      releaseMissing(prior, Number(intent.order.createdAtMs) || simNow());
    }
    procurement.orders[orderID] = order;
    delete procurement.pendingPlacements[intent.id];
    state.metrics.procurementOrdersPlaced += 1;
    save(order);
    return order;
  }
  // go1q 74 F1: adopt an open market row the state never tracked (an orphan legacy bid). The caller
  // clamps order.escrowISK to the account's unattributed escrow. save() is the same durable fence as
  // place(), and cancel() below withdraws it exactly once; a restart finds the record.
  function adopt(order) {
    const key = String(order.orderID);
    if (procurement.orders[key]) return procurement.orders[key];
    procurement.orders[key] = order;
    save(order);
    return order;
  }
  async function place(request, order) {
    const owner = account(order);
    if (order.escrowISK > owner.cashISK) return null;
    const id = `npc-procurement:${randomUUID()}`;
    const intent = { id, request: { ...request, idempotency_key: id }, order };
    owner.cashISK = money(owner.cashISK - order.escrowISK);
    owner.escrowISK = money(owner.escrowISK + order.escrowISK);
    procurement.pendingPlacements[id] = intent;
    save();
    return finishPlacement(intent);
  }
  // The daemon never deletes an order, so one it answers "not found" for went
  // with a rebuilt market database. Nothing can fill it any more; only this
  // exact answer releases escrow, never an outage or another order's error.
  function isMissingFromMarket(error, order) {
    return Boolean(error) && error.code === "MARKET_DAEMON_RPC_REJECTED" &&
      error.message === `order ${order.orderID} not found`;
  }
  // b21 market reset: a reset daemon numbers orders from 1 again, so the id can
  // name somebody else's order. Owner, type, station and side never change on
  // an order; any known one that differs means this bid is gone.
  function isForeign(remote, order) {
    const row = remote && remote.row || {};
    const differs = (a, b) => Number(a) > 0 && Number(b) > 0 && Number(a) !== Number(b);
    return (row.bid !== undefined && row.bid !== true) || differs(remote && remote.owner_id, order.corporationID) ||
      differs(row.type_id, order.typeID) || differs(row.station_id, order.stationID);
  }
  // Release a bid whose market order is gone, and count it for the log line.
  function releaseMissing(order, nowMs) {
    const factionID = account(order).factionID || order.corporationID;
    const refund = money(order.escrowISK);
    const released = release(order, "cancelled", nowMs);
    if (refund > 0) noteMissing(factionID, refund);
    return released;
  }
  function release(order, state, nowMs) {
    const owner = account(order);
    const refund = money(order.escrowISK);
    if (refund > owner.escrowISK) throw new Error("PROCUREMENT_ESCROW_MISMATCH");
    owner.cashISK = money(owner.cashISK + refund);
    owner.escrowISK = money(owner.escrowISK - refund);
    owner.updatedAtMs = nowMs;
    order.escrowISK = 0;
    order.state = state;
    order.updatedAtMs = nowMs;
    delete order.reconciliationError;
    save(order);
    return true;
  }
  async function reconcile(order, nowMs) {
    let remote;
    try {
      remote = await call("GetOrder", { order_id: String(order.orderID) });
    } catch (error) {
      if (!isMissingFromMarket(error, order)) throw error;
      order.closeReason = "PROCUREMENT_MARKET_ORDER_MISSING";
      return releaseMissing(order, nowMs);
    }
    if (isForeign(remote, order)) {
      order.closeReason = "PROCUREMENT_MARKET_ORDER_MISSING";
      return releaseMissing(order, nowMs);
    }
    const row = remote && remote.row;
    if (!row || !Number.isSafeInteger(row.vol_remaining) || row.vol_remaining < 0) {
      throw new Error("PROCUREMENT_ORDER_RESPONSE_INVALID");
    }
    // A lower daemon quantity is not a receipt for goods. The fill saga must
    // finish custody and payment before these commitments can be released.
    if (row.vol_remaining !== order.remainingQuantity) {
      order.reconciliationError = "PROCUREMENT_FILL_SETTLEMENT_PENDING";
      save(order);
      return false;
    }
    if (!["open", "filled", "cancelled", "expired"].includes(remote.state)) {
      throw new Error("PROCUREMENT_ORDER_STATE_INVALID");
    }
    if (remote.state === "open") {
      if (order.reconciliationError) {
        delete order.reconciliationError;
        save(order);
      }
      return true;
    }
    return release(order, remote.state, nowMs);
  }
  async function cancel(order, nowMs) {
    if (["cancelled", "expired", "filled"].includes(order.state)) return true;
    order.state = "cancelling";
    save(order);
    try {
      // CancelOrder does not check the owner: look first, so a bid whose id a
      // reset market reissued never cancels the stranger's order.
      const remote = await call("GetOrder", { order_id: String(order.orderID) });
      if (!isForeign(remote, order)) await call("CancelOrder", { order_id: String(order.orderID) });
    } catch (error) {
      if (!isMissingFromMarket(error, order)) throw error;
    }
    return reconcile(order, nowMs);
  }
  // #255 Phase 0 / Q6: faction bids last 30 days. An order placed before this
  // rule (a 3,650-day daemon order) gets 30 days from the first recovery that
  // sees it, so nothing expires at once, and is then cancelled by the economy.
  // b24 B2 (owner 15 Nov): plus a 0-7 day spread by order ID, so the old bids run
  // out over a week (days 30-37), not in one pulse. Stable across restarts.
  // A 30-day order is expired by the daemon sweep, like a player's; a test-duration
  // order (orderDuration.js) is due long before its daemon order, so the economy cancels it.
  async function expire(order, nowMs, pass) {
    if (!order.expiresAtMs) {
      order.expiresAtMs = nowMs + orderDuration.graceMs() + orderDuration.spreadMs(order.orderID);
      order.expiryMigratedAtMs = nowMs;
      order.legacyDuration = true;
      save(order);
      pass.migrated += 1;
      return;
    }
    if (nowMs < order.expiresAtMs || pass.expired >= EXPIRIES_PER_RECOVERY) return;
    pass.expired += 1;
    if (!order.legacyDuration && !pass.swept) { pass.swept = true; await call("SweepExpiredOrders", {}); }
    await reconcile(order, nowMs);
    if (order.state === "open" && !order.reconciliationError &&
        (order.legacyDuration || order.testDuration || nowMs >= order.expiresAtMs + EXPIRY_FALLBACK_MS)) {
      order.closeReason = "PROCUREMENT_ORDER_EXPIRED";
      await cancel(order, nowMs);
    }
    // b24 B2 proof counters: a bid this expiry pass ended (daemon expiry or the economy's cancel), escrow released.
    if (["expired", "cancelled"].includes(order.state)) {
      pass.ended += 1;
      if (state.metrics) state.metrics.procurementOrdersExpired = Number(state.metrics.procurementOrdersExpired || 0) + 1;
    }
  }
  async function recover(nowMs) {
    for (const intent of Object.values(procurement.pendingPlacements)) {
      try { await finishPlacement(intent); }
      catch (error) { failItem(state, "procurement", intent, error, nowMs, reportFailure); }
    }
    const pass = { expired: 0, ended: 0, migrated: 0, swept: false }, expiring = orderExpiry();
    for (const order of Object.values(procurement.orders)) {
      try {
        if (order.state === "cancelling") {
          await cancel(order, nowMs);
          // An expiry cancel a restart interrupted still counts once, when it finishes here.
          if (order.closeReason === "PROCUREMENT_ORDER_EXPIRED" && ["expired", "cancelled"].includes(order.state)) {
            pass.ended += 1;
            if (state.metrics) state.metrics.procurementOrdersExpired = Number(state.metrics.procurementOrdersExpired || 0) + 1;
          }
        }
        else if (expiring && order.state === "open") await expire(order, nowMs, pass);
      }
      catch (error) { failItem(state, "procurement", order, error, nowMs, reportFailure); }
    }
    // b24 B2: one INFO line per recovery that ended or migrated a bid (proof run E1/E5; silent otherwise).
    if (pass.ended || pass.migrated) {
      if (state.metrics && pass.migrated) state.metrics.procurementOrderExpiryMigrated = Number(state.metrics.procurementOrderExpiryMigrated || 0) + pass.migrated;
      log.info(`[Procurement] expiry pass ended=${pass.ended} migrated=${pass.migrated} totalEnded=${Number(state.metrics?.procurementOrdersExpired || 0)}`);
    }
  }
  return { adopt, place, cancel, reconcile, recover, flushMissingLog };
}

module.exports = { createProcurementJournal };
