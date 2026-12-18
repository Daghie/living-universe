"use strict";
// Acceptance for the owner rule of 7 Nov 2026: every faction ledger cash or stock change matches a
// daemon order, by order id, quantity and price. A recording stand-in daemon plays the market; the
// real exchange moves the faction ledger; ledgerAudit reads both and fails on any unmatched change.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { auditFactionLedgers } = require("../src/_secondary/factionMarkets/ledgerAudit");

const employer = owners.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const STATION = 60003760, TYPE = 34;

function world() {
  const orders = new Map(), funds = { factionID: employer.factionID, cashISK: 10000, escrowISK: 0, spentISK: 0 };
  treasury.ensureLedger(funds, 1);
  let next = 900;
  const add = (ownerID, bid, price, volume) => {
    const id = String(++next);
    orders.set(id, { owner_id: ownerID, state: "open", source: "player", row: { order_id: id, owner_id: ownerID, price,
      vol_entered: volume, vol_remaining: volume, bid, station_id: STATION, type_id: TYPE } });
    return id;
  };
  const fill = (id, quantity) => { const order = orders.get(id); order.row.vol_remaining -= quantity; return order; };
  const stock = new Map();
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; }, remove: id => stock.delete(id),
    authorize: () => true, flush() {} });
  pool.credit({ corporationID: employer.corporationID, stationID: STATION, token: "opening", items: [{ typeID: TYPE, quantity: 200 }] });
  const state = { stationTrades: {}, funds };
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, accountFor: () => funds, canUseStation: () => true,
    saleCosts: row => ({ broker: Math.max(100, row.price * row.quantity * 0.015), tax: row.price * row.quantity * 0.05 }),
    market: async (method, request) => {
      if (method === "PlaceOrder") return { order_id: add(request.owner_id, false, request.price, request.quantity) };
      if (method === "GetOrder") return structuredClone(orders.get(request.order_id));
      throw Error(`unexpected ${method}`);
    },
    // The market proxy sagas commit a daemon fill before the exchange books anything.
    purchase: async row => { fill(row.orderID, row.quantity); return { quantity: row.quantity, price: row.price }; },
    bidSale: async row => { fill(row.orderID, row.quantity); return { quantity: row.quantity, price: row.price }; } });
  return { orders, funds, pool, exchange, add, fill, state };
}
const audit = w => auditFactionLedgers({ accounts: [w.funds], trades: Object.values(w.state.stationTrades), procurementOrders: [],
  getOrder: async id => structuredClone(w.orders.get(id)), factionOf: id => owners.getEmployer(id)?.factionID });

async function trade(w) {
  const sellerAsk = w.add(90000001, false, 10, 50), playerBid = w.add(90000002, true, 20, 10);
  // 1. the faction lists an ask; a player buys 5 of it (the sale saga fills, then settles the faction)
  const ask = await w.exchange.sell({ corporationID: employer.corporationID, stationID: STATION, typeID: TYPE,
    quantity: 30, price: 12, protectedQuantity: 100 });
  w.fill(ask.orderID, 5);
  await w.exchange.settleSale({ orderID: ask.orderID, quantity: 5, price: 12, buyerID: 90000003, idempotencyKey: "player-buy-1" });
  // 2. the faction takes a player's listed ask
  await w.exchange.buy({ corporationID: employer.corporationID, stationID: STATION, typeID: TYPE, quantity: 4, price: 10, orderID: sellerAsk });
  // 3. the faction sells into a player's buy order
  await w.exchange.sellToBid({ corporationID: employer.corporationID, stationID: STATION, typeID: TYPE, quantity: 6, price: 20,
    orderID: playerBid, protectedQuantity: 100 });
}

test("every faction ledger change of a full trading round matches a daemon order", async () => {
  const w = world();
  await trade(w);
  const result = await audit(w);
  assert.deepEqual(result.unmatched, []);
  assert.ok(result.checked >= 4, "the ask, the purchase, the bid sale and the ledger were each checked");
  // The ledger moved by exactly the traded value: proceeds 60 + 120, payment 40, broker fee, tax sinks.
  assert.equal(w.funds.ledger.proceedsCents, 5 * 12 * 100 + 6 * 20 * 100);
  assert.equal(w.funds.ledger.paymentsCents, 4 * 10 * 100);
});

test("ISK that no daemon order explains is reported", async () => {
  const w = world();
  await trade(w);
  treasury.noteProceeds(w.funds, 50000, 2); w.funds.cashISK += 500;
  const result = await audit(w);
  assert.deepEqual(result.unmatched.map(row => row.reason), ["LEDGER_TOTAL_UNMATCHED"]);
  assert.equal(result.unmatched[0].field, "proceedsCents");
  const grant = world(); await trade(grant);
  treasury.noteSource(grant.funds, "pirateOreSale", 70000, 2); grant.funds.cashISK += 700;
  assert.deepEqual((await audit(grant)).unmatched.map(row => row.reason), ["SOURCE_NOT_A_TRADE_OR_GRANT"]);
  const cash = world(); await trade(cash); cash.funds.cashISK += 5;
  assert.deepEqual((await audit(cash)).unmatched.map(row => row.reason), ["CASH_OUTSIDE_LEDGER"]);
});

test("a trade the daemon does not show at the same side, price and quantity is reported", async () => {
  const bidless = world(); await trade(bidless);
  const bidSale = Object.values(bidless.state.stationTrades).find(row => row.kind === "bidfill");
  bidless.orders.get(bidSale.orderID).row.vol_remaining += 6;           // the daemon never filled it
  assert.deepEqual((await audit(bidless)).unmatched.map(row => row.reason).sort(), ["LEDGER_TOTAL_UNMATCHED", "QUANTITY_MISMATCH"]);
  const repriced = world(); await trade(repriced);
  const buy = Object.values(repriced.state.stationTrades).find(row => row.kind === "buy");
  repriced.orders.get(buy.orderID).row.price = 11;
  assert.ok((await audit(repriced)).unmatched.some(row => row.reason === "PRICE_MISMATCH"));
  const orphan = world(); await trade(orphan);
  const ask = Object.values(orphan.state.stationTrades).find(row => row.kind === "sell");
  orphan.orders.delete(ask.orderID);
  assert.ok((await audit(orphan)).unmatched.some(row => row.reason === "NO_DAEMON_ORDER"));
});
