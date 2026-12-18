"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const proxy = require("../src/services/market/marketProxyService");
const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime");
require(runtimePath);
let currentExchange;
require.cache[runtimePath].exports = { getStationExchange: () => currentExchange };
const escrow = require("../src/services/market/marketEscrowState");
const items = require("../src/services/inventory/itemStore");
const custody = require("../src/services/inventory/marketItemCustody");
const characters = require("../src/services/character/characterState");
const wallets = require("../src/services/account/walletState");
const { computeSalesTaxAmount, getMarketContext } = require("../src/services/market/marketRules");
const employer = EMPLOYERS.find(row => row.specialty === "industry");

for (const source of ["seed", "player"]) test(`NPC buys ${source} stock through the real market proxy and retries custody`, async () => {
  const sellerID = 90000001, stationID = 60003760, typeID = 34, orderID = source === "seed" ? "101" : "102";
  const state = { funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  let disk, quantity = 0, failCredit = true, fills = 0;
  const receipts = new Set(), daemonReceipts = new Set();
  const originalCall = marketDaemonClient.call;
  const exchange = createStationExchange({ state, checkpoint: () => { disk = structuredClone(state); },
    accountFor: () => state.funds, canUseStation: () => true,
    pool: { credit(request) {
      if (!receipts.has(request.token)) { receipts.add(request.token); quantity += request.items[0].quantity; }
      if (failCredit) { failCredit = false; throw Error("stock reply lost"); }
      return { success: true };
    } }, market: (method, request) => marketDaemonClient.call(method, request),
    purchase: row => proxy.executeFactionPurchase(row) });
  currentExchange = exchange;
  marketDaemonClient.call = async (method, request) => {
    if (method === "GetOrder") return { order_id: orderID, owner_id: source === "player" ? sellerID : 0,
      source, state: "open", row: { order_id: orderID, station_id: stationID, type_id: typeID,
        price: 10, vol_remaining: 10, bid: false } };
    if (method === "FillOrder") {
      if (!daemonReceipts.has(request.idempotency_key)) { daemonReceipts.add(request.idempotency_key); fills++; }
      return { filled_quantity: 3, vol_remaining: 7, price: 10, state: "open" };
    }
    throw Error(`unexpected ${method}`);
  };
  try {
    if (source === "player") {
      assert.equal(characters.writeCharacterRecord(sellerID, { characterID: sellerID, name: "Trader", balance: 100,
        corporationID: 1000001, stationID, solarSystemID: 30000142 }).success, true);
      const location = custody.getEscrowLocationID(orderID);
      const grant = items.grantItemToOwnerLocation(sellerID, location, items.ITEM_FLAGS.HANGAR,
        { typeID, name: "Tritanium", categoryID: 4, groupID: 18, volume: 0.01 }, 10);
      assert.equal(grant.success, true);
      assert.equal(escrow.putEscrowRecordDurable({ orderId: orderID, ownerId: sellerID, escrowType: "sell",
        escrowLocationID: location, stationId: stationID, typeId: typeID, remainingQuantity: 10 }).success, true);
    }
    await assert.rejects(exchange.buy({ corporationID: employer.corporationID, stationID,
      typeID, quantity: 3, price: 10, orderID }), /stock reply lost/);
    assert.equal(Object.values(disk.stationTrades)[0].marketSaga.factionCompleted, true);
    await exchange.recover(); await exchange.recover();
    assert.equal(quantity, 3); assert.equal(fills, 1);
    assert.equal(state.funds.cashISK, 970); assert.equal(state.funds.escrowISK, 0);
    assert.equal(state.funds.spentISK, 30);
    if (source === "player") {
      const tax = computeSalesTaxAmount(getMarketContext({ characterID: sellerID, stationID }), 30);
      assert.equal(wallets.getCharacterWallet(sellerID).balance, 130 - tax);
      const history = wallets.getCharacterMarketTransactions(sellerID);
      assert.equal(history.length, 1); assert.equal(history[0].quantity, 3);
      assert.equal(history[0].buyerID, employer.corporationID);
      assert.equal(items.listContainerItems(sellerID, custody.getEscrowLocationID(orderID), items.ITEM_FLAGS.HANGAR)
        .reduce((sum, item) => sum + item.stacksize, 0), 7);
      assert.equal(items.listContainerItems(employer.corporationID, stationID, items.ITEM_FLAGS.HANGAR).length, 0);
    }
  } finally {
    marketDaemonClient.call = originalCall;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});

// #255 Phase 0: a faction purchase commits only at its quote. The daemon is
// asked for the quoted price; a refused quote refunds, an uncommitted fill holds.
for (const daemon of ["priced", "legacy"]) test(`a ${daemon} daemon never settles a faction purchase at requested numbers`, async () => {
  const stationID = 60003760, typeID = 34, orderID = daemon === "priced" ? "201" : "202";
  const state = { funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  let credited = 0;
  const fillRequests = [];
  const originalCall = marketDaemonClient.call;
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => state.funds,
    canUseStation: () => true, pool: { credit(request) { credited += request.items[0].quantity; return { success: true }; } },
    market: (method, request) => marketDaemonClient.call(method, request),
    purchase: row => proxy.executeFactionPurchase(row) });
  currentExchange = exchange;
  marketDaemonClient.call = async (method, request) => {
    if (method === "GetOrder") return { order_id: orderID, owner_id: 0, source: "seed", state: "open",
      row: { order_id: orderID, station_id: stationID, type_id: typeID, price: 10, vol_remaining: 10, bid: false } };
    if (method === "FillOrder") {
      fillRequests.push(request);
      // Another buyer repriced the shelf between the quote and the commit.
      if (daemon === "priced") throw Object.assign(Error(`order ${orderID} fill price changed`),
        { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false });
      // An older daemon ignores expected_price and answers with what it did.
      return { filled_quantity: 0, vol_remaining: 0, price: 12, state: "filled" };
    }
    throw Error(`unexpected ${method}`);
  };
  try {
    const attempt = exchange.buy({ corporationID: employer.corporationID, stationID, typeID, quantity: 3, price: 10, orderID });
    await assert.rejects(attempt, daemon === "priced" ? /TRADING_PURCHASE_REJECTED/ : /TRADING_FILL_UNCOMMITTED/);
    assert.equal(fillRequests[0].expected_price, 10);
    assert.equal(credited, 0, "no goods without a committed fill");
    const row = Object.values(state.stationTrades)[0];
    if (daemon === "priced") {
      assert.equal(row.status, "rejected");
      assert.deepEqual([state.funds.cashISK, state.funds.escrowISK, state.funds.spentISK], [1000, 0, 0]);
    } else {
      // Ambiguous: the cash stays held for reconciliation, never refunded or spent.
      assert.equal(row.status, "purchasing");
      assert.deepEqual([state.funds.cashISK, state.funds.escrowISK, state.funds.spentISK], [970, 30, 0]);
    }
  } finally {
    marketDaemonClient.call = originalCall;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});
