"use strict";

const path = require("node:path");
const { integer } = require(path.join(__dirname, "ledger"));

// The daemon owns book quantity; this proof's ledger owns money and custody.
// An uncertain daemon reply leaves a prepared operation for replay, never a refund.
function createSettlement({ ledger, market, checkpoint = () => {} }) {
  let busy = false;
  async function serial(fn) {
    if (busy) throw new Error("Settlement review already running");
    busy = true;
    try { return await fn(); } finally { busy = false; }
  }
  function sameIntent(saved, intent) {
    if (JSON.stringify(saved.intent) !== JSON.stringify(intent)) throw new Error("Retry identity collision");
  }
  async function place(intent) {
    return serial(async () => {
      const { id, owner, station, item, typeID, price, quantity, bid, source = "living_economy" } = intent;
      if (!id || !owner || !station || !item) throw new Error("Missing order identity");
      integer(price, "price cents", true); integer(quantity, "quantity", true);
      integer(price * quantity, "commitment", true);
      let order = ledger.read(`order:${id}`);
      if (order) sameIntent(order, intent);
      else ledger.atomic(() => {
        if (bid) ledger.money(owner, -price * quantity);
        else ledger.goods(owner, station, item, -quantity);
        order = { intent, id, owner, station, item, typeID, price, bid, remaining: quantity, state: "placing" };
        ledger.save(`order:${id}`, order);
      });
      if (order.state !== "placing") return order;
      await checkpoint("placement-prepared");
      const response = await market.place({ idempotency_key: id, owner_id: Number(owner), is_corp: source !== "player",
        station_id: Number(station), type_id: typeID, price: price / 100, quantity,
        bid, source, range_value: -1, min_volume: 1, duration_days: 3 });
      if (!/^[1-9][0-9]*$/.test(String(response?.order_id))) throw new Error("Missing daemon placement receipt");
      await checkpoint("placement-daemon");
      ledger.atomic(() => {
        order.remoteID = String(response.order_id); order.state = "open";
        ledger.save(`order:${id}`, order);
      });
      await checkpoint("placement-recorded");
      return order;
    });
  }
  async function trade(intent) {
    return serial(async () => {
      const { id, orderID, taker, quantity, destination, route } = intent;
      integer(quantity, "trade quantity", true);
      let trade = ledger.read(`trade:${id}`);
      if (trade) sameIntent(trade, intent);
      if (trade?.state === "settled") return trade;
      let order = ledger.read(`order:${orderID}`);
      if (!trade) {
        if (!order || order.state !== "open" || order.remaining < quantity) throw new Error("Offer unavailable");
        if (String(order.owner) === String(taker)) throw new Error("Self trading refused");
        if (!route?.accessible || !route?.slot || quantity > route.capacity) throw new Error("No reserved legal transport");
        if (ledger.read(`slot:${route.slot}`)?.state === "reserved") throw new Error("Transport slot already reserved");
        if (ledger.all("trade:").some(t => t.orderID === orderID && t.state === "prepared")) throw new Error("Offer already reserved");
        const quote = await market.get(order.remoteID);
        if (quote.state !== "open" || quote.row.vol_remaining < quantity || Math.round(quote.row.price * 100) !== order.price) throw new Error("Quote changed");
        ledger.atomic(() => {
          if (order.bid) ledger.goods(taker, order.station, order.item, -quantity);
          else ledger.money(taker, -quantity * order.price);
          trade = { intent, id, orderID, item: order.item, station: order.station, price: order.price,
            bid: order.bid, buyer: order.bid ? order.owner : taker, seller: order.bid ? taker : order.owner,
            quantity, destination, state: "prepared" };
          ledger.save(`trade:${id}`, trade);
          ledger.save(`slot:${route.slot}`, { state: "reserved", buyer: trade.buyer, tradeID: id });
        });
      }
      await checkpoint("trade-prepared");
      const fill = await market.fill({ order_id: order.remoteID, fill_quantity: quantity, idempotency_key: id });
      if (fill.filled_quantity !== quantity || Math.round(fill.price * 100) !== trade.price) throw new Error("Unexpected daemon fill receipt");
      await checkpoint("trade-daemon");
      ledger.atomic(() => {
        order = ledger.read(`order:${orderID}`);
        order.remaining -= quantity;
        if (!order.remaining) order.state = "filled";
        ledger.money(trade.seller, trade.price * quantity);
        ledger.goods(trade.buyer, trade.station, trade.item, quantity);
        trade.state = "settled";
        ledger.save(`order:${orderID}`, order);
        ledger.save(`trade:${id}`, trade);
      });
      await checkpoint("trade-recorded");
      return trade;
    });
  }
  async function cancel(id) {
    return serial(async () => {
      let order = ledger.read(`order:${id}`);
      if (!order || ["cancelled", "filled"].includes(order.state)) return;
      if (order.state === "placing" || ledger.all("trade:").some(t => t.orderID === id && t.state === "prepared")) throw new Error("Resolve pending settlement before cancellation");
      ledger.atomic(() => { order.state = "cancelling"; ledger.save(`order:${id}`, order); });
      await checkpoint("cancel-prepared");
      await market.cancel(order.remoteID);
      const remote = await market.get(order.remoteID);
      if (remote.row.vol_remaining !== order.remaining || !["cancelled", "expired"].includes(remote.state)) {
        throw new Error("Reconcile external fills before releasing custody");
      }
      await checkpoint("cancel-daemon");
      ledger.atomic(() => {
        if (order.bid) ledger.money(order.owner, order.price * order.remaining);
        else ledger.goods(order.owner, order.station, order.item, order.remaining);
        order.remaining = 0; order.state = "cancelled"; ledger.save(`order:${id}`, order);
      });
      await checkpoint("cancel-recorded");
    });
  }
  function dispatch({ id, buyer, from, to, item, quantity, arrive, route }) {
    return ledger.atomic(() => {
      const intent = { id, buyer, from, to, item, quantity, arrive, route };
      const saved = ledger.read(`cargo:${id}`);
      if (saved) { sameIntent(saved, intent); return saved; }
      integer(quantity, "cargo", true);
      if (!route?.accessible || !route.slot || quantity > route.capacity) throw new Error("No reserved legal transport");
      if (ledger.all("cargo:").some(c => c.state === "transit" && c.route.slot === route.slot)) throw new Error("Transport slot occupied");
      const reservation = ledger.read(`slot:${route.slot}`);
      if (reservation?.state === "reserved" && reservation.buyer !== buyer) throw new Error("Transport slot belongs to another buyer");
      ledger.goods(buyer, from, item, -quantity);
      const cargo = { ...intent, intent, state: "transit" };
      ledger.save(`cargo:${id}`, cargo);
      return cargo;
    });
  }
  function arrive(id, now, lost = false) {
    return ledger.atomic(() => {
      const cargo = ledger.read(`cargo:${id}`);
      if (!cargo || cargo.state !== "transit" || now < cargo.arrive) return false;
      if (lost) ledger.event(`loss:${id}`, "cargo-loss", cargo.buyer, cargo.item, cargo.quantity);
      else ledger.goods(cargo.buyer, cargo.to, cargo.item, cargo.quantity);
      cargo.state = lost ? "lost" : "delivered";
      ledger.save(`cargo:${id}`, cargo);
      ledger.save(`slot:${cargo.route.slot}`, { state: "free" });
      return true;
    });
  }
  async function recover() {
    for (const o of ledger.all("order:")) if (o.state === "placing") await place(o.intent);
    for (const t of ledger.all("trade:")) if (t.state === "prepared") await trade(t.intent);
    for (const o of ledger.all("order:")) if (o.state === "cancelling") await cancel(o.id);
  }
  return { place, trade, cancel, dispatch, arrive, recover };
}

module.exports = { createSettlement };
