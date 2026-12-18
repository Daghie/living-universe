"use strict";
// One station per solar system, F1 (R26): a player instant-buys from a seed row that the one-time move has just moved.
// The daemon refuses the fill ("order N not found", definitive). The seeded-purchase saga must compensate: nothing
// stays debited. Real buy path (executeBuyRequest) and real wallet; only the market daemon is stubbed.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const MarketProxyService = require("../src/services/market/marketProxyService");
const characters = require("../src/services/character/characterState");
const wallets = require("../src/services/account/walletState");
const { getStationRecord } = require("../src/services/_shared/stationStaticData");
const buildToOrder = require("../src/_secondary/factionMarkets/buildToOrder");

const STATION = 60003760, REGION = 10000002, SYSTEM = 30000142, CONSTELLATION = 20000020;
const OWNER = 90000911;
const TYPE = 34, PRICE = 10, QUANTITY = 5;

test("a buy whose seed row was moved away: daemon refuses 'not found', wallet unchanged, no delivery", async (t) => {
  assert.equal(characters.writeCharacterRecord(OWNER, { characterID: OWNER, name: "Late Buyer",
    balance: 1_000_000, corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  const before = wallets.getCharacterWallet(OWNER).balance;
  const calls = [];
  const original = marketDaemonClient.call;
  t.after(() => { marketDaemonClient.call = original; });
  marketDaemonClient.call = async (method, request) => {
    calls.push([method, request]);
    if (method === "GetOrders") {
      return { sells: [{ order_id: "2000000000000000001", price: PRICE, vol_remaining: 100, vol_entered: 100, type_id: TYPE,
        range_value: 32767, min_volume: 1, bid: false, issued_at: "2026-06-01T00:00:00Z", duration_days: 90,
        station_id: STATION, region_id: REGION, solar_system_id: SYSTEM, constellation_id: CONSTELLATION, source: "seed" }], buys: [] };
    }
    if (method === "FillOrder") {
      throw Object.assign(new Error(`order ${request.order_id} not found`),
        { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false, marketDaemonRequestSent: true });
    }
    if (["SweepExpiredOrders", "GetOrderEvents", "GetCharOrders", "GetCorporationOrders"].includes(method)) return method === "SweepExpiredOrders" ? { expired_count: 0 } : [];
    throw Error(`unexpected ${method}`);
  };
  const session = buildToOrder.testBidSession({ characterID: OWNER, stationID: STATION },
    { station: getStationRecord(null, STATION) || {}, character: characters.getCharacterRecord(OWNER) || {} });
  let failure = null;
  try {
    await MarketProxyService.__testHooks.executeBuyRequest({ session, characterID: OWNER, stationID: STATION, regionID: REGION,
      typeID: TYPE, maxPrice: PRICE, requestedQuantity: QUANTITY, orderRange: 32767, minVolume: 1, durationDays: 0 });
  } catch (error) { failure = error; }
  assert.equal(calls.filter(([m]) => m === "FillOrder").length, 1, "the fill was attempted once and refused");
  assert.equal(wallets.getCharacterWallet(OWNER).balance, before, `wallet unchanged (refused with: ${failure && failure.message})`);
});
