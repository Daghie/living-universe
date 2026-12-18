"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const config = require("../src/config"), gates = require("../src/config/subsystemGates");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS[0];
const DAY = 86_400_000;
// b24 B2 (owner 15 Nov): an old long bid's first expiry is 30 days from the upgrade PLUS its stable 0-7 day spread.
const spread = require("../src/_secondary/factionMarkets/orderDuration").spreadMs("1");

test("faction order expiry defaults on (go1q 74) and its own switch works with station trading off", () => {
  assert.equal(gates.isEnabled("livingEconomy.factionOrderExpiry", {}), true);
  // b26: station trading ships on (owner policy 17 Nov); the expiry switch below is still tested with it off.
  assert.equal(gates.isEnabled("livingEconomy.stationTrading", {}), true);
  assert.equal(gates.isEnabled("livingEconomy.factionOrderExpiry", {
    livingEconomyFactionOrderExpiryEnabled: true, livingEconomyStationTradingEnabled: false,
  }), true);
});

test("production recovery expires legacy bids with trading and new procurement off, refunding once after restart", async () => {
  const original = { livingEconomyFactionOrderExpiryEnabled: config.livingEconomyFactionOrderExpiryEnabled,
    livingEconomyStationTradingEnabled: config.livingEconomyStationTradingEnabled,
    livingEconomyProcurementEnabled: config.livingEconomyProcurementEnabled };
  Object.assign(config, { livingEconomyFactionOrderExpiryEnabled: false,
    livingEconomyStationTradingEnabled: false, livingEconomyProcurementEnabled: false });
  let state = { procurement: { corporations: {}, orders: {} }, metrics: { procurementOrdersPlaced: 0 } }, disk;
  const account = accounts.ensureAccount(state.procurement, owner.corporationID, 1000, 1);
  account.cashISK = 800; account.escrowISK = 200;
  state.procurement.orders["1"] = { orderID: "1", corporationID: owner.corporationID,
    stationID: 10, typeID: 34, remainingQuantity: 20, escrowISK: 200, state: "open", price: 10 };
  let remote = { state: "open", row: { vol_remaining: 20, price: 10 } }, cancels = 0;
  const call = marketDaemonClient.call;
  marketDaemonClient.call = async method => {
    if (method === "CancelOrder") { remote.state = "cancelled"; cancels++; }
    else assert.equal(method, "GetOrder", "no fresh bid or station purchase is allowed");
    return structuredClone(remote);
  };
  const review = time => procurement.review(state, new Map(), () => ({ quantity: 0 }), null, time,
    { checkpoint: () => { disk = structuredClone(state); } });
  try {
    await review(10 * DAY);
    assert.equal(state.procurement.orders["1"].expiresAtMs, undefined);
    config.livingEconomyFactionOrderExpiryEnabled = true;
    await review(20 * DAY);
    // Changed assertion (b24 B2): was 50 * DAY. It still protects "the grace starts at the upgrade, not earlier, and is
    // persisted": the value is the upgrade (20 d) + 30 d + this order's owner-ordered spread, which is < 7 days.
    assert.ok(spread >= 0 && spread < 7 * DAY);
    assert.equal(state.procurement.orders["1"].expiresAtMs, 50 * DAY + spread);
    state = structuredClone(disk); await review(49 * DAY);
    assert.equal(cancels, 0);
    assert.equal(state.procurement.orders["1"].expiresAtMs, 50 * DAY + spread);
    state = structuredClone(disk); await review(50 * DAY + spread);
    state = structuredClone(disk); await review(51 * DAY + spread);
    assert.equal(cancels, 1);
    assert.equal(state.procurement.orders["1"].closeReason, "PROCUREMENT_ORDER_EXPIRED");
    const final = accounts.accountFor(state.procurement, owner.corporationID);
    assert.deepEqual([final.cashISK, final.escrowISK], [1000, 0]);
    assert.equal(gates.isEnabled("livingEconomy.stationTrading", config), false);
  } finally { marketDaemonClient.call = call; Object.assign(config, original); }
});
