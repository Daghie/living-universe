"use strict";
// b26 L6a L6-1 hook, review (f59f090a code verdict): prove placeTestBid against the REAL stock buy path
// (marketProxyService executeBuyRequest), with the session the runtime builds (testBidSession over the market's own station record
// and the character record). Only the market daemon is stubbed, as in marketMultiSellBatch.test.js. The result must be
// what a player's buy order is: a daemon order with bid=true and source "player", and a buy escrow record that
// build to order then discovers.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const MarketProxyService = require("../src/services/market/marketProxyService");
const escrow = require("../src/services/market/marketEscrowState");
const characters = require("../src/services/character/characterState");
const { getStationRecord } = require("../src/services/_shared/stationStaticData");
const buildToOrder = require("../src/_secondary/factionMarkets/buildToOrder");

const STATION = 60003760, SYSTEM = 30000142;
const OWNER = 90000811;

test("the test hook places a real player buy order through the stock buy path, once", async (t) => {
  assert.equal(characters.writeCharacterRecord(OWNER, { characterID: OWNER, name: "Build Order Buyer",
    balance: 10_000_000, corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  const placed = [], calls = [];
  const jobs = new Map();
  MarketProxyService.bindDurableScheduler({ schedule: async (job) => { jobs.set(job.jobID, job); },
    cancel: async (id) => { jobs.delete(id); }, list: async () => [...jobs.values()] });
  const originalCall = marketDaemonClient.call;
  t.after(() => { marketDaemonClient.call = originalCall; });
  marketDaemonClient.call = async (method, request) => {
    calls.push([method, request]);
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrderEvents") return [];
    if (method === "GetCharOrders" || method === "GetCorporationOrders") return [];
    if (method === "GetOrders") return { sells: [], buys: [] }; // nothing to buy at once: the order stands
    if (method === "PlaceOrder") {
      const orderID = String(990000 + placed.length);
      placed.push({ orderID, request });
      return { order_id: orderID };
    }
    throw Error(`unexpected ${method}`);
  };
  const spec = { characterID: OWNER, stationID: STATION, typeID: 16519, quantity: 2, price: 20_000 };
  const root = {};
  const logs = [];
  const run = () => buildToOrder.placeTestBid({ root, spec, log: (line) => logs.push(line),
    executeBuy: MarketProxyService.__testHooks.executeBuyRequest,
    sessionFor: (s) => buildToOrder.testBidSession(s, { station: getStationRecord(null, s.stationID) || {},
      character: characters.getCharacterRecord(s.characterID) || {} }) });
  await run();
  assert.ok(!logs.some((line) => /refused/.test(line)), logs.join("\n"));
  assert.equal(placed.length, 1, "one daemon order");
  assert.equal(placed[0].request.bid, true);
  assert.equal(placed[0].request.source, "player");
  assert.equal(placed[0].request.station_id, STATION);
  assert.equal(placed[0].request.type_id, 16519);
  assert.equal(placed[0].request.quantity, 2);
  const record = escrow.getEscrowRecord(placed[0].orderID);
  assert.equal(record.escrowType, "buy", "the escrow record build to order discovers");
  assert.equal(record.stationId, STATION);
  assert.equal(record.remainingQuantity, 2);
  assert.equal(record.price, 20_000);
  assert.equal(record.ownerId, OWNER);
  await run();
  assert.equal(placed.length, 1, "once per world");
});
