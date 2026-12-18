"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const store = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));

test("player sale recovery retains its journal until NPC stock and escrow settle", async () => {
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  state.procurement.orders[7] = { orderID: "7", corporationID: 1, stationID: 10, typeID: 34,
    state: "open", price: 10, remainingQuantity: 20, escrowISK: 200 };
  runtime._testing.setRuntimeStateForTest(state);
  const saga = { schemaVersion: 1, direction: "seller-fills-seed-buy", status: "forward",
    operationKey: "market-sale-recovery", sagaID: "sale-recovery", anchorOrderID: "90001", orderID: "7",
    // This interrupted sale has already credited the seller and tax. The missing
    // NPC handoff must remain recoverable independently of those completed legs.
    sellerCredited: true, taxDebited: true, achievementContributionsRecorded: true,
    itemLegs: [], typeID: 34, destinationStationID: 10, fillableQuantity: 6,
    availableQuantity: 20, orderPrice: 10, grossAmount: 60, salesTax: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: saga.anchorOrderID, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const original = marketDaemonClient.call;
  let stock = 0, loseReply = true, daemonFills = 0;
  const fills = new Set(), credits = new Set();
  marketDaemonClient.call = async (method, request) => {
    if (method === "FillOrder") {
      if (!fills.has(request.idempotency_key)) { fills.add(request.idempotency_key); daemonFills++; }
      return { filled_quantity: 6, vol_remaining: 14, state: "open", price: 10 };
    }
    if (method === "GetOrder") return { source: "living_economy", row: { vol_remaining: 14 }, state: "open" };
    if (method === "AdjustSeedStock") {
      const applied = !credits.has(request.adjustment_id);
      if (applied) { credits.add(request.adjustment_id); stock += request.delta_quantity; }
      if (loseReply) { loseReply = false; throw new Error("stock reply lost"); }
      return { applied, station_id: 10, type_id: 34, quantity: stock, price: 10 };
    }
    throw new Error(`Unexpected market call ${method}`);
  };
  try {
    await assert.rejects(proxy.__testHooks.recoverPendingMarketFillSagas(), /stock reply lost/);
    assert.ok(escrow.getEscrowRecord(saga.anchorOrderID)?.pendingFill);
    assert.equal(state.procurement.orders[7].remainingQuantity, 20);
    await proxy.__testHooks.recoverPendingMarketFillSagas();
    assert.equal(escrow.getEscrowRecord(saga.anchorOrderID), null);
    assert.equal(stock, 6);
    assert.equal(daemonFills, 1);
    assert.equal(state.procurement.orders[7].remainingQuantity, 14);
    assert.equal(state.procurement.corporations[1].escrowISK, 140);
    assert.equal(store.readState().procurement.orders[7].remainingQuantity, 14);
  } finally {
    marketDaemonClient.call = original;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});
