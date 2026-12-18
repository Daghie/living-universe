"use strict";
require("./helpers/testEnv")();
// b22 C3 3b (#253): the sale pile through the real station exchange: a fill lowers saleHeld once per receipt, a cancel
// keeps it, open asks are "listed" pile (not bill stock, not clamped away), and the cash side stays consistent.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const salePile = require("../src/_secondary/exoticMaterials/datacoreSalePile");
const owner = EMPLOYERS.find(row => row.specialty === "industry");
const CORE = 9001, STATION = 10;

function fixture({ pile = 30, stock = 100 } = {}) {
  const state = { stationTrades: {}, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const store = new Map(), remote = new Map(), ids = new Map();
  let placements = 0;
  const pool = createFactionResources({ read: id => structuredClone(store.get(id)), write: (id, v) => { store.set(id, structuredClone(v)); return true; },
    remove: id => store.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: owner.corporationID, stationID: STATION, token: "opening", items: [{ typeID: CORE, quantity: stock }] });
  pool.writeExoticSource(`${owner.factionID}:datacore`, { factionID: owner.factionID, lane: "datacore", stationID: STATION,
    saleHeld: pile ? { [CORE]: pile } : {} });
  const market = async (method, request) => {
    if (method === "PlaceOrder") {
      if (!ids.has(request.idempotency_key)) { const id = String(++placements); ids.set(request.idempotency_key, id);
        remote.set(id, { state: "open", vol_remaining: request.quantity }); }
      return { order_id: ids.get(request.idempotency_key) };
    }
    const row = remote.get(request.order_id);
    if (method === "CancelOrder") row.state = "cancelled";
    return structuredClone(row);
  };
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market, purchase: async row => ({ quantity: row.quantity, price: row.price }),
    bidSale: async row => ({ quantity: row.quantity, price: row.price }),
    accountFor: () => state.funds, canUseStation: () => true, now: () => 123 });
  const row = () => pool.readExoticSource(`${owner.factionID}:datacore`);
  return { state, pool, exchange, remote, row, held: () => row().saleHeld[CORE] || 0 };
}
const ask = { corporationID: owner.corporationID, stationID: STATION, typeID: CORE, quantity: 30, protectedQuantity: 70, price: 2 };
const fillOf = (order, quantity, key) => ({ orderID: order.orderID, quantity, price: 2, buyerID: 99, idempotencyKey: key });

test("P9 a filled sale lowers saleHeld by the sold quantity ONCE; a replayed receipt changes nothing; a second fill lowers again", async () => {
  const f = fixture();
  const order = await f.exchange.sell(ask);
  assert.equal(f.held(), 30, "listing does not lower the pile");
  f.remote.get(order.orderID).vol_remaining -= 7;
  await f.exchange.settleSale(fillOf(order, 7, "fill-1"));
  assert.equal(f.held(), 23);
  await f.exchange.settleSale(fillOf(order, 7, "fill-1"));
  await Promise.all([f.exchange.settleSale(fillOf(order, 7, "fill-1")), f.exchange.settleSale(fillOf(order, 7, "fill-1"))]);
  assert.equal(f.held(), 23, "replayed receipts: no second decrease");
  f.remote.get(order.orderID).vol_remaining -= 3;
  await f.exchange.settleSale(fillOf(order, 3, "fill-2"));
  assert.equal(f.held(), 20);
});
test("P9 a crash replay of the same fill after the pile row was already lowered does not double (key kept in the row)", async () => {
  const f = fixture();
  const order = await f.exchange.sell(ask);
  f.remote.get(order.orderID).vol_remaining -= 5;
  await f.exchange.settleSale(fillOf(order, 5, "fill-x"));
  assert.ok(f.row().saleFillKeys.includes(`${order.tradeID}:fill-x`));
  // the economy checkpoint was lost: the receipt is gone from the trade row but the pile row kept the key
  delete order.receipts["fill-x"]; order.remainingQuantity += 5;
  await f.exchange.settleSale(fillOf(order, 5, "fill-x"));
  assert.equal(f.held(), 25, "lowered once in total");
});
test("P10 cancel returns the goods and leaves saleHeld unchanged (still for sale)", async () => {
  const f = fixture();
  const order = await f.exchange.sell(ask);
  assert.equal(f.pool.available(owner.factionID, CORE, STATION), 70);
  await f.exchange.cancel(order.orderID);
  assert.equal(f.pool.available(owner.factionID, CORE, STATION), 100);
  assert.equal(f.held(), 30);
});
test("P10 partial fill then cancel: only the sold units leave the pile", async () => {
  const f = fixture();
  const order = await f.exchange.sell(ask);
  f.remote.get(order.orderID).vol_remaining -= 12;
  await f.exchange.settleSale(fillOf(order, 12, "f"));
  await f.exchange.cancel(order.orderID);
  assert.equal(f.held(), 18);
  assert.equal(f.pool.available(owner.factionID, CORE, STATION), 88);
});
test("P6 an open ask is pile: reserved units leave `available` but bill stock is unchanged (70 before listing, 70 while listed)", async () => {
  const f = fixture();
  assert.equal(salePile.billAvailable(f.pool, owner.factionID, CORE, STATION), 70);
  await f.exchange.sell(ask);
  assert.equal(f.pool.available(owner.factionID, CORE, STATION), 70);
  assert.equal(salePile.billAvailable(f.pool, owner.factionID, CORE, STATION), 70, "the listed pile is not subtracted twice");
  assert.equal(salePile.unlistedPile(f.pool, owner.factionID, CORE, STATION), 0);
});
test("P11 listed units are not clamped away: stock = available + open asks", async () => {
  const f = fixture();
  await f.exchange.sell(ask);
  assert.equal(salePile.listedOf(f.pool, owner.factionID, CORE, STATION), 30);
});
test("3b a sale to a player's bid (fillBid) lowers the pile once, keyed by the trade", async () => {
  const f = fixture();
  await f.exchange.sellToBid({ ...ask, quantity: 10, orderID: "77" });
  assert.equal(f.held(), 20);
  assert.equal(f.pool.available(owner.factionID, CORE, STATION), 90);
});
test("P8 ledger: cash after a pile sale is exactly proceeds (no fee in this fixture); goods and pile fall by the same units", async () => {
  const f = fixture();
  const order = await f.exchange.sell(ask);
  f.remote.get(order.orderID).vol_remaining -= 30;
  await f.exchange.settleSale(fillOf(order, 30, "all"));
  assert.equal(f.state.funds.cashISK, 1060);
  assert.equal(f.held(), 0);
});
test("3b a faction without a source row, or a sale at another station, leaves everything alone", async () => {
  const f = fixture({ pile: 0 });
  const order = await f.exchange.sell(ask);
  f.remote.get(order.orderID).vol_remaining -= 4;
  await f.exchange.settleSale(fillOf(order, 4, "n"));
  assert.equal(f.held(), 0);
  assert.equal(salePile.noteSold(f.pool, { factionID: owner.factionID, typeID: CORE, stationID: 999, quantity: 3, key: "other" }), false, "not pile here: nothing saved");
  assert.equal(f.held(), 0);
});
