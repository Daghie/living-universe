"use strict";
// Owner rule (7 Nov 2026, 03:08): a faction sells into a player's buy order through the real
// market proxy fill saga. The buyer's escrow pays, the goods are delivered to the buyer's
// hangar, the faction ledger is paid once, and a refused or uncommitted fill never pays.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const proxy = require("../src/services/market/marketProxyService");
const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime");
require(runtimePath);
let currentExchange;
require.cache[runtimePath].exports = { getStationExchange: () => currentExchange };
const escrow = require("../src/services/market/marketEscrowState");
const items = require("../src/services/inventory/itemStore");
const characters = require("../src/services/character/characterState");
const wallets = require("../src/services/account/walletState");
const { computeSalesTaxAmount, getMarketContext } = require("../src/services/market/marketRules");
const employer = EMPLOYERS.find(row => row.specialty === "industry");
const STATION = 60003760, TYPE = 34;
let BUYER = 90000010; // one buyer per test: the throwaway store outlives each test

function setup(orderID, { quote = {}, fill }) {
  BUYER += 1;
  const state = { stationTrades: {}, funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const stock = new Map(), calls = [];
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; }, remove: id => stock.delete(id),
    authorize: () => true, flush() {} });
  pool.credit({ corporationID: employer.corporationID, stationID: STATION, token: "opening", items: [{ typeID: TYPE, quantity: 100 }] });
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, accountFor: () => state.funds,
    canUseStation: () => true, market: async () => { throw Error("no ask is placed"); },
    purchase: async () => { throw Error("no purchase"); }, bidSale: row => proxy.executeFactionBidSale(row),
    saleCosts: row => proxy.factionSaleCosts(row) });
  currentExchange = exchange;
  assert.equal(characters.writeCharacterRecord(BUYER, { characterID: BUYER, name: "Bidder", balance: 100,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30000142 }).success, true);
  assert.equal(escrow.putEscrowRecordDurable({ orderId: orderID, ownerId: BUYER, escrowType: "buy", stationId: STATION,
    typeId: TYPE, remainingQuantity: 10, escrowAmount: 200 }).success, true);
  const original = marketDaemonClient.call, receipts = new Set();
  marketDaemonClient.call = async (method, request) => {
    calls.push([method, request]);
    if (method === "GetOrder") return { order_id: orderID, owner_id: BUYER, source: "player", state: "open",
      row: { order_id: orderID, station_id: STATION, type_id: TYPE, price: 20, vol_remaining: 10, min_volume: 1, bid: true, ...quote } };
    if (method === "RecordTrade") return {};
    if (method === "FillOrder") { receipts.add(request.idempotency_key); return fill; }
    throw Error(`unexpected ${method}`);
  };
  return { state, pool, exchange, calls, fills: () => receipts.size,
    done() { marketDaemonClient.call = original; proxy.__testHooks.stopMarketExpiryPollerForTests(); } };
}
const hangar = () => items.listContainerItems(BUYER, STATION, items.ITEM_FLAGS.HANGAR)
  .filter(item => item.typeID === TYPE).reduce((sum, item) => sum + item.stacksize, 0);
const input = { corporationID: employer.corporationID, stationID: STATION, typeID: TYPE, quantity: 5, price: 20,
  protectedQuantity: 10 };

test("a faction sale into a player bid fills once, delivers to the buyer and pays the faction net of tax", async () => {
  const f = setup("301", { fill: { filled_quantity: 5, vol_remaining: 5, price: 20, state: "open" } });
  try {
    const row = await f.exchange.sellToBid({ ...input, orderID: "301" });
    assert.equal(row.status, "filled");
    const fills = f.calls.filter(([method]) => method === "FillOrder");
    assert.equal(fills.length, 1);
    assert.equal(fills[0][1].order_id, "301"); assert.equal(fills[0][1].fill_quantity, 5);
    assert.equal(fills[0][1].expected_price, 20);
    assert.equal(hangar(), 5, "the buyer received the goods");
    assert.equal(wallets.getCharacterWallet(BUYER).balance, 100, "the buyer's ISK was escrowed at placement; no second charge");
    assert.equal(escrow.getEscrowRecord("301").remainingQuantity, 5);
    assert.equal(escrow.getEscrowRecord("301").pendingFill, null);
    const tax = proxy.factionSaleCosts({ ...input, price: 20, quantity: 5 }).tax;
    assert.equal(f.state.funds.cashISK, 1000 + 100 - tax);
    assert.equal(f.pool.available(employer.factionID, TYPE, STATION), 95);
    await f.exchange.recover();
    assert.equal(f.fills(), 1, "a replay does not fill again"); assert.equal(hangar(), 5);
    assert.equal(f.state.funds.cashISK, 1000 + 100 - tax);
  } finally { f.done(); }
});

test("a bid repriced or filled by someone else refuses the sale: goods return, no cash, no delivery", async () => {
  const f = setup("302", { quote: { price: 19 }, fill: { filled_quantity: 5, vol_remaining: 5, price: 20, state: "open" } });
  try {
    const row = await f.exchange.sellToBid({ ...input, orderID: "302" });
    assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
    assert.equal(f.calls.filter(([method]) => method === "FillOrder").length, 0);
    assert.equal(hangar(), 0); assert.equal(f.state.funds.cashISK, 1000);
    assert.equal(f.pool.available(employer.factionID, TYPE, STATION), 100);
  } finally { f.done(); }
});

test("an uncommitted daemon fill holds the goods and pays nothing", async () => {
  const f = setup("303", { fill: { filled_quantity: 0, vol_remaining: 10, price: 20, state: "open" } });
  try {
    await assert.rejects(f.exchange.sellToBid({ ...input, orderID: "303" }), /TRADING_FILL_UNCOMMITTED/);
    const row = Object.values(f.state.stationTrades)[0];
    assert.equal(row.status, "placing");
    assert.equal(hangar(), 0); assert.equal(f.state.funds.cashISK, 1000);
    assert.equal(f.pool.available(employer.factionID, TYPE, STATION), 95, "still reserved, not returned or consumed");
  } finally { f.done(); }
});

// Retry safety: a reply lost after the daemon fill, or between the fill and the delivery, must
// leave the player with exactly one fill, one delivery of the goods and one set of faction
// proceeds once the exchange retries. The player's escrow is charged once (the remaining
// quantity drops by the fill only), and no wallet is charged a second time.
const custodyModule = require("../src/services/inventory/marketItemCustody");
const walletBalance = () => wallets.getCharacterWallet(BUYER).balance;

test("a lost stock reply after the fill retries without a second fill, delivery or payment", async () => {
  const f = setup("304", { fill: { filled_quantity: 5, vol_remaining: 5, price: 20, state: "open" } });
  const consume = f.pool.consume; let lost = true;
  f.pool.consume = details => { const result = consume(details); if (lost) { lost = false; throw Error("stock reply lost"); } return result; };
  try {
    await assert.rejects(f.exchange.sellToBid({ ...input, orderID: "304" }), /stock reply lost/);
    assert.equal(f.fills(), 1); assert.equal(hangar(), 5);
    assert.equal(f.state.funds.cashISK, 1000, "no proceeds before the exchange settles");
    await f.exchange.recover(); await f.exchange.recover();
    const tax = proxy.factionSaleCosts({ ...input, price: 20, quantity: 5 }).tax;
    assert.equal(f.fills(), 1, "one daemon fill key in total");
    assert.equal(f.calls.filter(([method]) => method === "FillOrder").length, 1, "the retry did not call FillOrder again");
    assert.equal(hangar(), 5, "the goods were delivered exactly once");
    assert.equal(f.state.funds.cashISK, 1000 + 100 - tax, "the faction was paid exactly once");
    assert.equal(escrow.getEscrowRecord("304").remainingQuantity, 5, "the bid's escrow dropped by the fill once");
    assert.equal(walletBalance(), 100);
    assert.equal(Object.values(f.state.stationTrades)[0].status, "filled");
  } finally { f.done(); }
});

test("a failure between the daemon fill and the delivery retries to one fill key and one delivery", async () => {
  const f = setup("305", { fill: { filled_quantity: 5, vol_remaining: 5, price: 20, state: "open" } });
  const grant = custodyModule.grantSeedItem; let failed = true;
  custodyModule.grantSeedItem = (...args) => { if (failed) { failed = false; throw Error("delivery reply lost"); } return grant(...args); };
  try {
    await assert.rejects(f.exchange.sellToBid({ ...input, orderID: "305" }), /delivery reply lost/);
    assert.equal(hangar(), 0); assert.equal(f.state.funds.cashISK, 1000);
    await f.exchange.recover(); await f.exchange.recover();
    assert.equal(f.fills(), 1, "the retry reuses the same daemon idempotency key");
    assert.equal(hangar(), 5, "delivered once");
    const tax = proxy.factionSaleCosts({ ...input, price: 20, quantity: 5 }).tax;
    assert.equal(f.state.funds.cashISK, 1000 + 100 - tax);
    assert.equal(escrow.getEscrowRecord("305").remainingQuantity, 5);
    assert.equal(walletBalance(), 100);
  } finally { custodyModule.grantSeedItem = grant; f.done(); }
});
