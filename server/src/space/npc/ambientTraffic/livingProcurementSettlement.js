"use strict";

const locks = new WeakMap();

// The market fill saga supplies its durable identity. The receipt stays with the
// original order so a restart repeats custody, never the debit or stock grant.
// b27 L7: `afterSettle(order, receiptID, receipt)` (trade-war premium spend) runs for a settled fill and again on
// every replay of it; the callee counts each receipt id once, so a restart that lost its record recounts nothing twice.
function createProcurementSettlement({ state, procurement, checkpoint, creditStock, afterSettle = null }) {
  async function settle(details) {
    const id = String(details.idempotencyKey || "");
    if (!id) throw new Error("PROCUREMENT_FILL_IDENTITY_REQUIRED");
    const order = state.procurement.orders[String(details.orderID)];
    if (!order) throw new Error("PROCUREMENT_ORDER_NOT_TRACKED");
    const intent = { orderID: String(details.orderID), quantity: details.quantity,
      price: details.price, sellerKind: String(details.sellerKind || "player") };
    if (!Number.isSafeInteger(intent.quantity) || intent.quantity <= 0 ||
        !Number.isFinite(intent.price) || intent.price <= 0) throw new Error("PROCUREMENT_FILL_INVALID");
    const fingerprint = JSON.stringify(intent);
    order.fillReceipts ||= {};
    let receipt = order.fillReceipts[id];
    if (receipt && receipt.fingerprint !== fingerprint) throw new Error("PROCUREMENT_FILL_IDENTITY_COLLISION");
    if (receipt?.state === "settled") {
      afterSettle?.(order, id, receipt);
      checkpoint(order);
      return { success: true, replayed: true, quantity: receipt.quantity, spent: receipt.spent };
    }
    if (!receipt) {
      const preview = procurement.previewFill(state, intent);
      if (!preview.success || preview.quantity !== intent.quantity || preview.price !== order.price) {
        throw new Error(preview.errorMsg || "PROCUREMENT_FILL_CHANGED");
      }
      receipt = { fingerprint, ...intent, state: "prepared", spent: preview.spent };
      order.fillReceipts[id] = receipt;
    }
    checkpoint(order);
    await creditStock(order, receipt, id);
    const result = procurement.settleFill(state, intent, details.nowMs);
    if (!result.success || result.quantity !== intent.quantity) throw new Error(result.errorMsg || "PROCUREMENT_FILL_CHANGED");
    receipt.state = "settled";
    order.settlementInFlightAtMs = 0;
    afterSettle?.(order, id, receipt);
    checkpoint(order);
    return { ...result, success: true };
  }
  return {
    async settle(details) {
      let active = locks.get(state);
      if (!active) { active = new Map(); locks.set(state, active); }
      const orderID = String(details.orderID);
      const previous = active.get(orderID) || Promise.resolve();
      const current = previous.catch(() => {}).then(() => settle(details));
      active.set(orderID, current);
      try { return await current; }
      finally { if (active.get(orderID) === current) active.delete(orderID); }
    },
  };
}

module.exports = { createProcurementSettlement };
