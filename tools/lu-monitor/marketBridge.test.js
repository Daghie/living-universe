"use strict";
// GET /market and the panel's api/market: the Economy tab's Market view.
const test = require("node:test");
const assert = require("node:assert/strict");
const { cachedMarket, cachedMarketSliced, invalidateMarketCache, MARKET_CACHE_MS } =
  require("../../server/src/_secondary/luMonitor/server").__testing;
const { Bridge } = require("./bridge");

function snapshotFor(stations) {
  return { schemaVersion: 1, asOfMs: 1, summary: { stationsConsidered: stations.length },
    items: [{ typeID: 34 }], limits: { windowDays: 30 }, completeFitDepth: { value: null },
    concentration: { windowStartMs: 0, windowEndMs: 1, coverage: { complete: false },
      overall: { tradeValueISK: 0 }, factions: [{ factionID: 500001, tradeValueISK: 5 }, { factionID: 500002, tradeValueISK: 7 }] },
    stations: stations.map(([stationID, factionID]) => ({ stationID, factionID, name: "S" + stationID,
      rowsConsidered: 3, rowsTruncated: false, rows: [{ typeID: 34 }] })) };
}

function seamsWith(calls) {
  return { livingEconomy: { getMarketSnapshot(options) {
    calls.push(options);
    const stations = options.stationID ? [[options.stationID, 500001]] : [[1, 500001], [2, 500002], [3, 500001]];
    return { running: true, nowMs: options.nowMs, sources: { publicStock: { state: "available" } }, snapshot: snapshotFor(stations) };
  } } };
}

test("the world build is asked once a minute, carries no item rows, and sends only the picked faction's stations", () => {
  invalidateMarketCache();
  const calls = [];
  const seams = seamsWith(calls);
  const first = cachedMarket(seams, { nowMs: 1_000_000, factionID: "500001" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].limits.maxRowsPerStation, 0, "the world build never asks for ~750,000 rows");
  assert.equal(calls[0].stationID, undefined);
  assert.deepEqual(first.market.stations.map(row => row.stationID), [1, 3]);
  assert.ok(first.market.stations.every(row => !("rows" in row)));
  assert.equal(first.market.concentration.faction.tradeValueISK, 5);
  assert.equal(first.cacheMs, MARKET_CACHE_MS);
  const other = cachedMarket(seams, { nowMs: 1_000_000 + MARKET_CACHE_MS - 1, factionID: 500002 });
  assert.equal(calls.length, 1, "a second faction reuses the same world build");
  assert.deepEqual(other.market.stations.map(row => row.stationID), [2]);
  assert.equal(other.ageMs, MARKET_CACHE_MS - 1);
  assert.deepEqual(cachedMarket(seams, { nowMs: 1_000_000 }).market.stations, [], "no faction, no station list");
  cachedMarket(seams, { nowMs: 1_000_000 + MARKET_CACHE_MS, factionID: 500001 });
  assert.equal(calls.length, 2, "rebuilt once the minute is up");
});

test("TickGap: the world build is kept for minutes, not seconds (a cold build is ~1 s on the game thread)", () => {
  assert.ok(MARKET_CACHE_MS >= 120_000 && MARKET_CACHE_MS <= 600_000, String(MARKET_CACHE_MS));
  invalidateMarketCache();
  const calls = [];
  const seams = seamsWith(calls);
  cachedMarket(seams, { nowMs: 1_000_000, factionID: 500001 });
  cachedMarket(seams, { nowMs: 1_000_000 + 90_000, factionID: 500001 });
  assert.equal(calls.length, 1, "a poll a minute and a half later is a hit");
});

test("one station's rows come from a one-station build kept in a small ring", () => {
  invalidateMarketCache();
  const calls = [];
  const seams = seamsWith(calls);
  const answer = cachedMarket(seams, { nowMs: 5, stationID: "60003760" });
  assert.equal(calls[0].stationID, 60003760);
  assert.equal(answer.station.stationID, 60003760);
  assert.equal(answer.station.rows.length, 1);
  cachedMarket(seams, { nowMs: 6, stationID: 60003760 });
  assert.equal(calls.length, 1);
  for (let id = 1; id <= 9; id++) cachedMarket(seams, { nowMs: 7, stationID: id });
  cachedMarket(seams, { nowMs: 8, stationID: 60003760 });
  assert.equal(calls.length, 11, "the oldest station fell out of the eight-entry ring");
});

test("no economy seam, or a failing one, is a reason rather than an empty market", () => {
  invalidateMarketCache();
  const absent = cachedMarket({}, { nowMs: 1 });
  assert.equal(absent.running, false);
  assert.equal(absent.market, null);
  assert.match(absent.reason, /no Living Universe economy runtime/);
  invalidateMarketCache();
  const failed = cachedMarket({ livingEconomy: { getMarketSnapshot() { throw new Error("boom"); } } }, { nowMs: 1 });
  assert.equal(failed.running, false);
  assert.match(failed.reason, /failed to report its market: boom/);
});

test("panel bridge forwards one GET with the faction or station and a long enough timeout", async () => {
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const calls = [];
  bridge._request = async (...args) => { calls.push(args); return { online: false, error: "offline" }; };
  assert.equal((await bridge.market({ factionID: 500001 })).online, false);
  await bridge.market({ stationID: "60003760" });
  await bridge.market();
  assert.deepEqual(calls.map(call => [call[0], call[1], call[2]]),
    [["GET", "/market?factionID=500001", null], ["GET", "/market?stationID=60003760", null], ["GET", "/market", null]]);
  assert.ok(calls.every(call => call[3] >= 10_000));
});

// #355: buying and the trade history are visible in LU Monitor.
test("#355 D: /market carries buyingGuards, the flags, the trade histogram and the top asks", () => {
  invalidateMarketCache();
  const extras = { buyingGuards: { factions: [{ factionID: 500001, purchases: { count: 2 } }] },
    stationTradeHistogram: { rows: 3 }, topAsksByBrokerFee: [{ factionID: 500001, asks: [{ brokerISK: 9 }] }],
    brokerBudgets: [{ factionID: 500001, dayKey: 20000, budgetISK: 5, spentISK: 1 }],
    datacoreSalePiles: [{ factionID: 500001, cap: 336, held: 10, byType: { 9001: 10 } }] };
  const flags = { stationTrading: true, surplusSales: true, orderExpiry: false, treasury: false, surplusBrokerFeeCapPercent: 1 };
  const seams = { livingEconomy: { getMarketSnapshot: (options) => ({ running: true, nowMs: options.nowMs, flags,
    sources: {}, snapshot: { ...snapshotFor([[1, 500001]]), ...extras } }) } };
  const answer = cachedMarket(seams, { nowMs: 10, factionID: 500001 });
  assert.deepEqual(answer.market.buyingGuards, extras.buyingGuards);
  assert.deepEqual(answer.market.stationTradeHistogram, extras.stationTradeHistogram);
  assert.deepEqual(answer.market.topAsksByBrokerFee, extras.topAsksByBrokerFee);
  assert.deepEqual(answer.market.brokerBudgets, extras.brokerBudgets, "b22 C3: the daily broker budget row reaches the panel");
  assert.deepEqual(answer.market.datacoreSalePiles, extras.datacoreSalePiles, "b22 C3 3b: the datacore sale pile row reaches the panel");
  assert.deepEqual(answer.flags, flags);
  invalidateMarketCache();
  const old = cachedMarket({ livingEconomy: { getMarketSnapshot: () => ({ running: true, sources: {}, snapshot: snapshotFor([]) }) } },
    { nowMs: 11 });
  assert.equal(old.market.buyingGuards, undefined, "an older snapshot without them still answers");
  assert.equal(old.flags, null);
});

test("phantom bids: /market carries the phantomBids block; an older snapshot without it answers undefined", () => {
  invalidateMarketCache();
  const block = { enabled: true, state: "running", activeStations: 3, rowsLive: 90, budget: { worldPaidIsk: 5, worldCapIsk: 1e10 } };
  const seams = { livingEconomy: { getMarketSnapshot: (options) => ({ running: true, nowMs: options.nowMs, sources: {},
    snapshot: { ...snapshotFor([[1, 500001]]), schemaVersion: 3, phantomBids: block } }) } };
  assert.deepEqual(cachedMarket(seams, { nowMs: 20, factionID: 500001 }).market.phantomBids, block);
  invalidateMarketCache();
  const old = cachedMarket({ livingEconomy: { getMarketSnapshot: () => ({ running: true, sources: {}, snapshot: snapshotFor([]) }) } }, { nowMs: 21 });
  assert.equal(old.market.phantomBids, undefined);
});

test("b22 R2: /market passes the npcRestock row through (top level); absent while the switch is off", () => {
  invalidateMarketCache();
  const row = { enabled: true, cursor: 12, restockedToday: 40, skipped: 3, lastPassMs: 41 };
  const seams = { livingEconomy: { getMarketSnapshot: (options) => ({ running: true, nowMs: options.nowMs, sources: {},
    flags: { npcRestock: true }, npcRestock: row, snapshot: snapshotFor([[1, 500001]]) }) } };
  const answer = cachedMarket(seams, { nowMs: 30, factionID: 500001 });
  assert.deepEqual(answer.npcRestock, row, "the restock row reaches the Monitor answer");
  // the world cache serves it to a second faction as well
  assert.deepEqual(cachedMarket(seams, { nowMs: 31, factionID: 500002 }).npcRestock, row);
  invalidateMarketCache();
  const off = cachedMarket({ livingEconomy: { getMarketSnapshot: () => ({ running: true, sources: {}, flags: { npcRestock: false }, snapshot: snapshotFor([]) }) } }, { nowMs: 32 });
  assert.equal("npcRestock" in off ? off.npcRestock : undefined, undefined, "switch off: no row");
});

// b23 C1 + C3: the Market workspace's two routes and their panel bridge calls.
const monitorTesting = require("../../server/src/_secondary/luMonitor/server").__testing;

function callRoute(seams, url) {
  return new Promise((resolve) => {
    const response = {
      writeHead(code) { this.code = code; },
      end(body) { resolve({ code: this.code, body: JSON.parse(body.toString("utf8")) }); },
    };
    monitorTesting.handleRequest(seams, { method: "GET", url, headers: { authorization: `Bearer ${"m".repeat(64)}` } }, response);
  });
}

test("b23 C1: /market/orders parses its filters, names page rows and hides debug data by default", async () => {
  monitorTesting.setBridgeTokenForTest("m".repeat(64));
  monitorTesting.resetMarketOrdersForTest();
  const asked = [];
  const row = { side: "sell", stationID: 60003760, systemID: 30000142, regionID: 10000002,
    typeID: 34, price: 5, volumeLeft: 9, volumeEntered: 9, createdAtMs: 1,
    debug: { ownerKind: "faction", factionID: 500001, orderID: "77", tradeID: "x", corporationID: 1000, status: "open", source: "stationTrade" } };
  const seams = {
    worldData: { getStationByID: () => ({ stationName: "Jita IV - Moon 4", solarSystemID: 30000142, regionID: 10000002 }),
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }) },
    itemTypes: { resolveItemByTypeID: () => ({ name: "Tritanium" }) },
    livingEconomy: {
      listFactionMarketOrders: (options) => { asked.push(["faction", options]); return { running: true, rows: [row], totalOpen: 1, truncated: false,
        orderIDs: { open: { first: "77", last: "77", count: 1 }, retained: { first: "77", last: "77", count: 1 } } }; },
      listPhantomMarketOrders: async (options) => { asked.push(["phantom", options]); return { running: true, rows: [], next: null }; },
    },
  };
  const plain = await callRoute(seams, "/market/orders?regionID=10000002&typeIDs=34,abc&side=sell");
  assert.equal(plain.code, 200);
  assert.equal(plain.body.orders.rows.length, 1);
  assert.equal(plain.body.orders.rows[0].typeName, "Tritanium");
  assert.equal(plain.body.orders.rows[0].stationName, "Jita IV - Moon 4");
  assert.equal(plain.body.orders.rows[0].debug, undefined);
  assert.equal(asked.filter(([kind]) => kind === "phantom").length, 0);
  const debug = await callRoute(seams, "/market/orders?regionID=10000002&debug=1");
  assert.equal(debug.body.faction.rows[0].debug.orderID, "77");
  assert.equal(debug.body.faction.orderIDs.open.first, "77");
  assert.equal(asked.filter(([kind]) => kind === "faction").length, 1, "the second poll reads the cached book");
  assert.deepEqual(monitorTesting.marketOrdersQuery("/market/orders?typeIDs=34,0,x,35").typeIDs, [34, 35]);
  monitorTesting.resetMarketOrdersForTest();
  // Ruling condition 2: a mount with market debug off ignores debug=1.
  const saved = process.env.EVEJS_LU_MONITOR_MARKET_DEBUG;
  process.env.EVEJS_LU_MONITOR_MARKET_DEBUG = "0";
  try {
    const refused = await callRoute(seams, "/market/orders?regionID=10000002&debug=1&owner=faction");
    assert.equal(refused.body.debug, false);
    assert.equal(refused.body.faction, undefined);
    assert.equal(JSON.stringify(refused.body).includes("orderID"), false);
    assert.equal(JSON.stringify(refused.body).includes("500001"), false);
  } finally {
    if (saved === undefined) delete process.env.EVEJS_LU_MONITOR_MARKET_DEBUG; else process.env.EVEJS_LU_MONITOR_MARKET_DEBUG = saved;
    monitorTesting.resetMarketOrdersForTest();
  }
});

test("b23 C3: /market/stock-check asks the economy for one station", async () => {
  monitorTesting.setBridgeTokenForTest("m".repeat(64));
  monitorTesting.resetMarketOrdersForTest();
  const asked = [];
  const seams = { livingEconomy: { spotCheckShopStock: async (options) => { asked.push(options);
    return { running: true, stationID: options.stationID, summary: { checked: 0, matching: 0, differing: 0, missingLive: 0 }, rows: [] }; } } };
  const answer = await callRoute(seams, "/market/stock-check?stationID=60003760");
  assert.equal(answer.body.running, true);
  assert.deepEqual(asked, [{ stationID: 60003760 }]);
  monitorTesting.resetMarketOrdersForTest();
});

test("b23 C1: the panel bridge forwards market orders and the spot check", async () => {
  const bridge = new Bridge("/unused/scratch-handshake.json");
  const calls = [];
  bridge._request = async (...args) => { calls.push(args); return { online: false, error: "offline" }; };
  await bridge.marketOrders({ owner: "faction", regionID: 10000002, typeIDs: [34, 35], page: 2, debug: true, junk: "x" });
  await bridge.marketOrders();
  await bridge.marketStockCheck(60003760);
  assert.deepEqual(calls.map(call => [call[0], call[1]]), [
    ["GET", "/market/orders?owner=faction&regionID=10000002&page=2&typeIDs=34%2C35&debug=1"],
    ["GET", "/market/orders"],
    ["GET", "/market/stock-check?stationID=60003760"]]);
  assert.ok(calls.every(call => call[3] >= 10_000));
});


// #578 (TickGap): the route's world read waits on ONE sliced build instead of holding the game thread.
test("cachedMarketSliced: simultaneous callers join one sliced build, then it is a cache hit; an invalidation drops a late build", async () => {
    invalidateMarketCache();
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const base = seamsWith(calls);
  const seams = { ...base, livingEconomy: { ...base.livingEconomy, async getMarketSnapshotSliced(options) {
    await gate;
    return base.livingEconomy.getMarketSnapshot(options);
  } } };
  const first = cachedMarketSliced(seams, { nowMs: 1_000_000, factionID: "500001" });
  const second = cachedMarketSliced(seams, { nowMs: 1_000_050, factionID: 500002 });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls.length, 1, "one build for both");
  assert.deepEqual(a.market.stations.map(row => row.stationID), [1, 3]);
  assert.deepEqual(b.market.stations.map(row => row.stationID), [2]);
  await cachedMarketSliced(seams, { nowMs: 1_000_000 + 1_000, factionID: 500001 });
  assert.equal(calls.length, 1, "inside the window it is a hit");

  invalidateMarketCache();
  let release2;
  const gate2 = new Promise((resolve) => { release2 = resolve; });
  const slow = { ...base, livingEconomy: { ...base.livingEconomy, async getMarketSnapshotSliced(options) {
    await gate2;
    return base.livingEconomy.getMarketSnapshot(options);
  } } };
  const before = calls.length;
  const late = cachedMarketSliced(slow, { nowMs: 2_000_000, factionID: 500001 });
  invalidateMarketCache();            // a settings write while the build runs
  release2();
  await late;
  assert.equal(calls.length, before + 2, "the sliced build ran, its older answer was dropped, and the caller's own read built again");
  invalidateMarketCache();
});

test("an answer built while the stock cache was not settled is kept 10 s, not minutes (boot starter-seed removal clears and rescans it)", async () => {
  invalidateMarketCache();
  const calls = [];
  const base = seamsWith(calls);
  let unsettled = true;
  const seams = { ...base, livingEconomy: { ...base.livingEconomy, async getMarketSnapshotSliced(options) {
    const answer = base.livingEconomy.getMarketSnapshot(options);
    return unsettled ? { ...answer, stockUnsettled: true } : answer;
  } } };
  await cachedMarketSliced(seams, { nowMs: 1_000_000, factionID: 500001 });
  await cachedMarketSliced(seams, { nowMs: 1_000_000 + 5_000, factionID: 500001 });
  assert.equal(calls.length, 1, "inside 10 s it is a hit");
  unsettled = false;
  await cachedMarketSliced(seams, { nowMs: 1_000_000 + 11_000, factionID: 500001 });
  assert.equal(calls.length, 2, "after 10 s it is built again, not kept for the 3-minute window");
  await cachedMarketSliced(seams, { nowMs: 1_000_000 + 11_000 + MARKET_CACHE_MS - 1_000, factionID: 500001 });
  assert.equal(calls.length, 2, "a settled answer then holds for the whole window");
  invalidateMarketCache();
  // The same for a stock cache that says it is still loading.
  const loading = { livingEconomy: { getMarketSnapshot(options) {
    calls.push(options);
    return { running: true, nowMs: options.nowMs, sources: { publicStock: { state: "unavailable", reason: "the market stock cache is still loading" } }, snapshot: snapshotFor([[1, 500001]]) };
  } } };
  const before = calls.length;
  cachedMarket(loading, { nowMs: 9_000_000, factionID: 500001 });
  cachedMarket(loading, { nowMs: 9_000_000 + 11_000, factionID: 500001 });
  assert.equal(calls.length, before + 2, "a 'still loading' answer is not held for 3 minutes either");
  invalidateMarketCache();
});

test("cachedMarketSliced: a runtime without the sliced build falls back to the one-piece read; a failure is a plain answer", async () => {
    invalidateMarketCache();
  const calls = [];
  const plain = await cachedMarketSliced(seamsWith(calls), { nowMs: 5_000_000, factionID: 500001 });
  assert.equal(calls.length, 1);
  assert.equal(plain.running, true);
  invalidateMarketCache();
  const broken = { livingEconomy: { getMarketSnapshotSliced: async () => { throw new Error("boom"); } } };
  const failed = await cachedMarketSliced(broken, { nowMs: 6_000_000 });
  assert.equal(failed.running, false);
  assert.match(failed.reason, /failed to report its market: boom/);
  invalidateMarketCache();
});

test("LU JOB M3: the economy's market snapshot is a named phase in the capture (world and station)", () => {
  const ledger = require("../../server/src/utils/mainThreadBlockLedger");
  invalidateMarketCache();
  ledger.takeTelemetryWindow();
  const seams = seamsWith([]);
  cachedMarket(seams, { nowMs: 2_000_000 });
  cachedMarket(seams, { nowMs: 2_000_000, stationID: 60003760 });
  const labels = ledger.takeTelemetryWindow().phases.map((row) => row.label);
  assert.ok(labels.includes("luMonitor.market:world"), labels.join(","));
  assert.ok(labels.includes("luMonitor.market:station"), labels.join(","));
  invalidateMarketCache();
});
