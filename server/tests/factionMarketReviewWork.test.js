"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

test("the production regional review indexes unrelated trade history once for sixteen targets", async t => {
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  const goods = Array.from({ length: 16 }, (_, index) => ({ typeID: 34 + index, name: "Fixture material " + index,
    category: "low_mineral", priceAnchor: 10, volume: 0.01, targetQuantity: 10 }));
  let visited = 0, lists = 0, books = 0, writes = 0;
  const rows = Array.from({ length: 10_000 }, (_, index) => {
    const row = { kind: "buy", corporationID: owner.corporationID, typeID: 100_000 + index,
      stationID: station.stationID, price: 1, quantity: 1, settledAtMs: 1 };
    Object.defineProperty(row, "status", { get() { visited++; return "settled"; } });
    return row;
  });
  const exchange = { recover: async () => {}, list: () => { lists++; return rows; } };
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const pool = { listBalances: () => [], available: () => 0 };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: { jobs: {} }, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }),
    computePrice: good => good.priceAnchor, // explicit quote seam; existing fixture prices stay fixed
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: goods, PROCUREMENT_INPUT_GOODS: goods,
      getGood: id => goods.find(row => row.typeID === id), isMineralGood: () => true,
      getFactionIndustryStation: row => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: (_stage, _id, error) => { throw error; }, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => writes++, factionTreasuryEnabled: () => false,
    factionSurplusSalesEnabled: () => true, accountFor: () => funds,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async method => { assert.equal(method, "GetOrders"); books++; return { buys: [], sells: [] }; };
  try {
    await stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
      livingState: { actors: {} }, nowMs: 1 });
    assert.equal(books, 16, "all sixteen targets reached their purchasing decision");
    assert.equal(writes, 1);
    t.diagnostic(JSON.stringify({ targets: books, historyRows: rows.length, listCalls: lists, statusReads: visited }));
    assert.ok(lists <= 3, "history is materialized at most once by each operation index");
    assert.ok(visited <= 30_000, "unrelated history is not revisited for each target: " + visited);
  } finally { marketDaemonClient.call = original; }
});

test("a review keeps an ambiguous purchase active, then sees its recovery and late order ID", async () => {
  const { createTradeReview } = require("../src/_secondary/factionMarkets/tradeReview");
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const state = {}, funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 };
  let failed = true;
  const exchange = createStationExchange({ state, accountFor: () => funds, checkpoint: () => {},
    canUseStation: () => true, pool: { credit: () => ({ success: true }) },
    purchase: async row => { if (failed) throw Error("reply lost"); return { quantity: row.quantity, price: row.price }; } });
  const review = createTradeReview(exchange, employers.getEmployer);
  await assert.rejects(exchange.buy({ corporationID: owner.corporationID, stationID: 10, typeID: 34,
    quantity: 5, price: 2, orderID: "77" }, review.add), /reply lost/);
  assert.equal(review.owned(owner.factionID, 10, 34).length, 1, "the durable intent joins before the market await");
  assert.equal(review.active().length, 1);
  assert.deepEqual(review.samples(owner.factionID, 34), []);
  failed = false; await exchange.recover();
  assert.equal(review.active().length, 0);
  assert.equal(review.samples(owner.factionID, 34).length, 1, "settled state is read from the authoritative row");
  const sell = { kind: "sell", status: "placing", corporationID: owner.corporationID, stationID: 10, typeID: 35 };
  review.add(sell); sell.orderID = "88"; sell.status = "open";
  assert.equal(review.ownOrderIDs(owner.factionID).has("88"), true);
  sell.status = "expired";
  assert.equal(review.owned(owner.factionID, 10, 35).length, 0);
});


test("a live review updates purchase share on exchange rejection and releases its observer", async () => {
  const { createTradeReview } = require("../src/_secondary/factionMarkets/tradeReview");
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const past = stationID => ({ tradeID: "past:" + stationID, kind: "buy", status: "settled",
    corporationID: owner.corporationID, stationID, typeID: 34, quantity: 100, price: 1, settledAtMs: 1 });
  const state = { stationTrades: { a: past(10), b: past(20) } };
  const funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 };
  let mode = "lost";
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool: { credit: () => ({ success: true }) }, canUseStation: () => true, now: () => 1,
    purchase: async row => {
      if (mode === "lost") throw Error("reply lost");
      if (mode === "reject") throw Error("TRADING_PURCHASE_REJECTED");
      return { quantity: row.quantity, price: row.price };
    } });
  await assert.rejects(exchange.buy({ corporationID: owner.corporationID, stationID: 30,
    typeID: 999, quantity: 100, price: 1, orderID: "pending" }), /reply lost/);
  const review = createTradeReview(exchange, employers.getEmployer);
  assert.equal(review.purchases.quantityLimit(owner.factionID, 10, 1), 0);
  mode = "reject"; await exchange.recover();
  assert.equal(review.purchases.quantityLimit(owner.factionID, 10, 1), Infinity,
    "the refund removes the pending value without rebuilding or scanning history");
  review.dispose(); mode = "paid";
  await exchange.buy({ corporationID: owner.corporationID, stationID: 40,
    typeID: 999, quantity: 1, price: 1, orderID: "after-disposal" });
  assert.equal(review.purchases.quantityLimit(owner.factionID, 10, 1), Infinity,
    "a completed review no longer receives mutations");
});
