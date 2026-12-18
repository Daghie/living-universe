"use strict";

// Fast simulation adapter. Qualification also runs the same settlement against
// the Rust daemon; this model alone cannot prove the daemon's contract.
function createModelMarket() {
  const orders = new Map(), receipts = new Map();
  let next = 0;
  function once(key, intent, fn) {
    const prior = receipts.get(key), fingerprint = JSON.stringify(intent);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("Market retry identity collision");
      return structuredClone(prior.result);
    }
    const result = fn(); receipts.set(key, { fingerprint, result }); return structuredClone(result);
  }
  return {
    async place(request) {
      return once(`place:${request.idempotency_key}`, request, () => {
        const id = String(++next);
        orders.set(id, { state: "open", row: { ...request, order_id: id, vol_remaining: request.quantity } });
        return { order_id: id };
      });
    },
    async get(id) { return structuredClone(orders.get(id)); },
    async fill(request) {
      return once(`fill:${request.idempotency_key}`, request, () => {
        const order = orders.get(request.order_id);
        if (order.state !== "open" || order.row.vol_remaining < request.fill_quantity) throw new Error("Offer unavailable");
        order.row.vol_remaining -= request.fill_quantity;
        if (!order.row.vol_remaining) order.state = "filled";
        return { filled_quantity: request.fill_quantity, price: order.row.price, vol_remaining: order.row.vol_remaining };
      });
    },
    async cancel(id) { const order = orders.get(id); if (order.state === "open") order.state = "cancelled"; return { state: order.state }; },
  };
}
module.exports = { createModelMarket };
