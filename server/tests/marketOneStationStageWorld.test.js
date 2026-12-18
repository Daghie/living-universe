"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// One station per solar system (owner order 29 Nov): the stage-level proof, world lane (real station list and pick rule).
// ONE non-main faction ask is seeded at a real non-main station of a real system; the real 21-stationTrading stage runs
// with the real exchange and stock ledger; the log line '[MarketOneStation] moved=' must appear with moved >= 1 and the
// units must end at the system's main station. Deleting the stage hook or disabling the move turns this row red.
// Skipped with a reason when the static universe is not linked, never a silent pass.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const src = path.join(__dirname, "../src");
const { BOOT_DEFER_MS } = require(path.join(src, "_secondary/factionMarkets/bootDefer"));

test("W1 stage: a seeded old faction ask at a real non-main station is cancelled and its stock moves to the main station; log 'moved=1'", { skip }, async () => {
  const stage = require(path.join(src, "space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading"));
  const employers = require(path.join(src, "space/npc/ambientTraffic/factionProductionOwners"));
  const { createStationExchange } = require(path.join(src, "space/npc/ambientTraffic/livingStationExchange"));
  const { createFactionResources } = require(path.join(src, "space/npc/ambientTraffic/livingFactionResources"));
  const mainStation = require(path.join(src, "_secondary/factionMarkets/mainStation"));
  const worldData = require(path.join(src, "space/worldData"));
  const logger = require(path.join(src, "utils/logger"));
  const { marketDaemonClient } = require(path.join(src, "services/market/marketDaemonClient"));

  // a real system with a non-main NPC station
  const side = worldData.getStations().find((station) => !mainStation.isMainStation(Number(station.stationID)));
  assert.ok(side, "the real universe has a non-main station");
  const S = Number(side.stationID), M = mainStation.mainStationIDOf(S);
  assert.notEqual(M, S);
  assert.equal(Number(worldData.getStationByID(M).solarSystemID), Number(side.solarSystemID), "same system");

  const owner = employers.EMPLOYERS.find((row) => !row.pirate && row.specialty === "industry");
  const cache = new Map();
  const copy = (v) => (v == null ? v : structuredClone(v));
  const pool = createFactionResources({ read: (id) => copy(cache.get(id)), write: (id, v) => { cache.set(id, copy(v)); return true; },
    remove: (id) => cache.delete(id), flush() {}, authorize: () => true });
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0, spentISK: 0 };
  const state = { jobs: {}, stationTrades: {} };
  const TYPE = 34, QUANTITY = 40;
  pool.credit({ corporationID: owner.corporationID, stationID: S, token: "seed-stock", items: [{ typeID: TYPE, quantity: QUANTITY }] });
  pool.reserve({ corporationID: owner.corporationID, stationID: S, token: "old-ask", items: [{ typeID: TYPE, quantity: QUANTITY }] });
  state.stationTrades["old-ask"] = { tradeID: "old-ask", kind: "sell", corporationID: owner.corporationID, stationID: S, typeID: TYPE,
    quantity: QUANTITY, remainingQuantity: QUANTITY, price: 5, status: "open", orderID: "7001", expiresAtMs: 9e15, receipts: {} };
  const order = { state: "open", vol_remaining: QUANTITY };
  const calls = [];
  const exchange = createStationExchange({ state, checkpoint() {}, pool, accountFor: () => funds, canUseStation: () => true,
    isMainStation: mainStation.isMainStation, purchase: async () => ({}), now: () => 1, log() {},
    market: async (method, request) => {
      calls.push(method);
      if (method === "CancelOrder") { order.state = "cancelled"; return {}; }
      return { state: order.state, vol_remaining: order.vol_remaining };
    } });

  const goods = [{ typeID: TYPE, name: "Fixture material", category: "low_mineral", priceAnchor: 10, volume: 0.01, targetQuantity: 10 }];
  const station = { ...owner, stationID: M, regionID: Number(worldData.getStationByID(M).regionID) || 10000002 };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: state, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: (good) => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: goods, PROCUREMENT_INPUT_GOODS: goods,
      getGood: (id) => goods.find((row) => row.typeID === id), isMineralGood: () => true,
      getFactionIndustryStation: (row) => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: (_stage, item, error) => { throw error; }, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false,
    factionSurplusSalesEnabled: () => false, factionLegacySurplusSalesEnabled: () => false, factionSurplusCategories: () => ["datacore"], accountFor: () => funds,
    createFactionSupply: () => require(path.join(src, "space/npc/ambientTraffic/livingFactionEconomy")).createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };

  const lines = [], realInfo = logger.info, realCall = marketDaemonClient.call;
  logger.info = (line) => { lines.push(String(line)); };
  marketDaemonClient.call = async () => ({ buys: [], sells: [] });
  try {
    const stageRun = (nowMs) => stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
      livingState: { actors: {} }, nowMs });
    await stageRun(1);                       // F1 (e49f79880): the first pass only arms the sweep's boot deferral
    await stageRun(1 + BOOT_DEFER_MS);       // boot+10 min: the seeded ask is cancelled and moved
  } finally { logger.info = realInfo; marketDaemonClient.call = realCall; }

  assert.equal(state.stationTrades["old-ask"].status, "cancelled");
  assert.ok(calls.includes("CancelOrder"));
  assert.equal(pool.available(owner.factionID, TYPE, S), 0, "nothing left at the non-main station");
  assert.equal(pool.available(owner.factionID, TYPE, M), QUANTITY, "all units at the main station");
  const line = lines.find((entry) => entry.startsWith("[MarketOneStation] moved="));
  assert.ok(line, "the summary line was logged: " + JSON.stringify(lines.slice(0, 5)));
  assert.match(line, /^\[MarketOneStation\] moved=1 orders_cancelled=1 quantity=40 /);
  assert.equal(JSON.stringify(funds), JSON.stringify({ factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0, spentISK: 0 }), "no ISK created or lost");
});
