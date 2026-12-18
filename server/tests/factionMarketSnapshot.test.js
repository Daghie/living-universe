"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildMarketSnapshot } = require("../src/_secondary/factionMarkets/snapshot");

const DAY = 86_400_000;
const nowMs = 40 * DAY;
const good = { typeID: 34, name: "Tritanium", priceAnchor: 10, targetQuantity: 100 };
const station = id => ({ stationID: id, name: `Dock ${id}`, regionID: 1,
  regionName: "Test region", hubTier: "local", security: 0.7, factionID: 9 });
function fixture(count = 1) {
  return {
    catalog: { STATIONS: Array.from({ length: count }, (_, i) => station(i + 1)),
      TRADE_GOODS: [good], getTargetQuantity: (_station, item) => item.targetQuantity },
    stockMap: new Map(), factionBalances: [], stationTrades: {}, procurementOrders: {},
    factionAccounts: { 9: { factionID: 9 } }, employerOf: id => id === 90 ? { factionID: 9 } : null,
    nowMs,
  };
}
function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (value instanceof Map) {
    for (const row of value.values()) freeze(row);
    for (const method of ["set", "delete", "clear"]) Object.defineProperty(value, method, {
      value() { throw Error("input Map mutated"); },
    });
  } else for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}
function buy(id, quantity, price = 10, atMs = nowMs) {
  return { kind: "buy", status: "settled", corporationID: 90, stationID: id,
    destinationStationID: 1, typeID: 34, quantity, price, settledAtMs: atMs };
}

test("empty world is deterministic JSON with no invented fits or trades", () => {
  const result = buildMarketSnapshot({ nowMs });
  assert.deepEqual(result.summary, { stationsConsidered: 0, itemsConsidered: 0,
    stationsWithStock: 0, stationsWithFactionAsk: 0, stationsWithFactionBuyOrder: 0,
    stockOutCount: 0, rowsConsidered: 0, rowsReturned: 0, rowsTruncated: false,
    stationsTruncated: false });
  assert.equal(result.concentration.overall.busiestShare, null);
  assert.equal(result.concentration.overall.reason, "no trades");
  assert.equal(result.completeFitDepth.value, null);
  assert.match(result.completeFitDepth.reason, /requirements/);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(buildMarketSnapshot({ nowMs }), result);
});

test("one station keeps public stock, faction custody and offered stock separate", () => {
  const input = fixture();
  input.stockMap.set("1:34", { station_id: 1, type_id: 34, quantity: 20, price: 12 });
  input.factionBalances.push({ stationID: 1, typeID: 34, factionID: 9, available: 10 },
    { stationID: 0, typeID: 34, factionID: 9, available: 10_000 });
  input.stationTrades.sale = { kind: "sell", status: "open", corporationID: 90,
    stationID: 1, typeID: 34, price: 11, remainingQuantity: 5 };
  input.procurementOrders.bid = { corporationID: 90, stationID: 1, typeID: 34,
    state: "open", price: 8, remainingQuantity: 30 };
  const result = buildMarketSnapshot(freeze(input));
  const row = result.stations[0].rows[0];
  assert.equal(row.quantity, 35);
  assert.equal(row.publicQuantity, 20);
  assert.equal(row.factionQuantity, 10);
  assert.equal(row.target, 100);
  assert.equal(row.stockRatio, 0.35);
  assert.equal(row.listedPrice, 12);
  assert.equal(row.priceVsAnchor, 1.2);
  assert.deepEqual(row.asks, { count: 1, lowestPrice: 11, volumeLeft: 5 });
  assert.deepEqual(row.bids, { count: 1, highestPrice: 8, volumeLeft: 30 });
  assert.equal(result.summary.stationsWithStock, 1);
  assert.equal(result.summary.stationsWithFactionAsk, 1);
  assert.equal(result.summary.stationsWithFactionBuyOrder, 1);
  assert.equal(result.stations[0].region.name, "Test region");
});

test("listed prices use stocked public rows or real faction asks; spreads exclude empty shelves", () => {
  const input = fixture(5);
  for (const [id, price] of [[1, 10], [2, 12], [3, 20], [4, 14]]) {
    input.stockMap.set(`${id}:34`, { quantity: 1, price });
  }
  input.stockMap.set("5:34", { quantity: 0, price: 1_000 });
  const result = buildMarketSnapshot(input);
  const item = result.items[0];
  assert.equal(item.stationsHolding, 4);
  assert.equal(item.stationsWithListedPrice, 4);
  assert.deepEqual(item.listedPrice, { min: 10, median: 13, max: 20 });
  assert.equal(item.spreadRatio, 2);
  assert.equal(item.lowestPricedStation.stationID, 1);
  assert.equal(item.highestPricedStation.stationID, 3);
  assert.equal(result.stations[4].rows[0].stockOut, true);
  assert.equal(result.stations[4].rows[0].listedPrice, null);
  assert.equal(result.summary.stockOutCount, 1);
});

test("two-station trade concentration uses gross fill value at the market station", () => {
  const input = fixture(2);
  input.stationTrades = { a: buy(1, 3), b: buy(2, 1) };
  const result = buildMarketSnapshot(input);
  assert.equal(result.concentration.overall.tradeValueISK, 40);
  assert.equal(result.concentration.overall.busiestShare, 0.75);
  assert.equal(result.concentration.overall.topThreeShare, 1);
  assert.equal(result.concentration.overall.busiestStation.name, "Dock 1");
  assert.deepEqual(result.concentration.factions[0].busiestStation,
    result.concentration.overall.busiestStation);
});

test("five-station concentration, timestamped sales and procurement receipts share one window", () => {
  const input = fixture(5);
  input.stationTrades = { a: buy(1, 5), b: buy(2, 4), c: buy(3, 3),
    old: buy(1, 1_000, 10, nowMs - 31 * DAY), future: buy(1, 1_000, 10, nowMs + 1),
    pending: { ...buy(1, 1_000), status: "purchasing" } };
  input.factionAccounts[9].ledger = { contributions: { rows: [
    { kind: "sale", stationID: 4, typeID: 34, quantity: 2, proceedsCents: 2_000, atMs: nowMs },
    { kind: "listing", stationID: 1, proceedsCents: 9_000, atMs: nowMs },
  ] } };
  input.procurementOrders.p = { corporationID: 90, stationID: 5, typeID: 34,
    state: "filled", fillReceipts: { p: { state: "settled", quantity: 1, price: 10,
      spent: 10, atMs: nowMs }, prepared: { state: "prepared", quantity: 999, price: 10 } } };
  const result = buildMarketSnapshot(freeze(input));
  assert.equal(result.concentration.overall.tradeValueISK, 150);
  assert.equal(result.concentration.overall.busiestShare, 1 / 3);
  assert.equal(result.concentration.overall.topThreeShare, 0.8);
  assert.deepEqual(result.concentration.overall.topStations.map(row => row.stationID), [1, 2, 3]);
  assert.equal(result.items[0].tradedValueISK, 150);
});

test("undated procurement fills count only when the whole order lifetime is inside the window", () => {
  const input = fixture(2);
  const receipt = { state: "settled", quantity: 2, price: 10, spent: 20 };
  input.procurementOrders = {
    recent: { corporationID: 90, stationID: 1, typeID: 34, createdAtMs: nowMs - DAY,
      updatedAtMs: nowMs, fillReceipts: { a: receipt } },
    old: { corporationID: 90, stationID: 2, typeID: 34, createdAtMs: 1,
      updatedAtMs: nowMs, fillReceipts: { b: receipt } },
  };
  const result = buildMarketSnapshot(input);
  assert.equal(result.concentration.overall.tradeValueISK, 20);
  assert.equal(result.concentration.coverage.undatedProcurementFillsExcluded, 1);
  assert.equal(result.concentration.coverage.orderLifetimeFillsIncluded, 1);
  assert.equal(result.concentration.coverage.complete, false);
});

test("bounds do not truncate summary counters, price statistics or concentration", () => {
  const input = fixture(5);
  input.catalog.TRADE_GOODS = Array.from({ length: 10 }, (_, i) => ({ ...good, typeID: i + 1 }));
  input.stationTrades = { a: { ...buy(5, 5), typeID: 10 } };
  const result = buildMarketSnapshot(input, { maxRowsPerStation: 2, maxTotalRows: 3,
    maxStations: 2, topItems: 2, rankItemsBy: "tradedValue" });
  assert.equal(result.summary.rowsReturned, 3);
  assert.equal(result.summary.rowsConsidered, 50);
  assert.equal(result.summary.stockOutCount, 50);
  assert.equal(result.summary.rowsTruncated, true);
  assert.equal(result.summary.stationsTruncated, true);
  assert.equal(result.stations.length, 2);
  assert.equal(result.stations[0].rowsTruncated, true);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].typeID, 10);
  assert.equal(result.concentration.overall.busiestStation.stationID, 5);
  assert.equal(result.work.targetLookups, 50);
  assert.equal(result.work.stationTradesVisited, 1);
});

test("orders outside the target basket still count in station summaries without becoming stock rows", () => {
  const input = fixture();
  input.catalog.getTargetQuantity = () => 0;
  input.stationTrades.ask = { kind: "sell", status: "open", corporationID: 90,
    stationID: 1, typeID: 999, remainingQuantity: 2, price: 10 };
  input.procurementOrders.bid = { state: "open", corporationID: 90,
    stationID: 1, typeID: 999, remainingQuantity: 2, price: 8 };
  const result = buildMarketSnapshot(input);
  assert.equal(result.summary.stationsWithFactionAsk, 1);
  assert.equal(result.summary.stationsWithFactionBuyOrder, 1);
  assert.equal(result.stations[0].rows.length, 0);
});

test("inputs stay frozen and ties and reordered input collections produce identical JSON", () => {
  const input = fixture(2);
  input.stockMap.set("1:34", { quantity: 3, price: 10 });
  input.stockMap.set("2:34", { quantity: 3, price: 10 });
  input.stationTrades = { b: buy(2, 1), a: buy(1, 1) };
  const first = buildMarketSnapshot(freeze(input));
  const reordered = { ...input, catalog: { ...input.catalog,
    STATIONS: [...input.catalog.STATIONS].reverse() },
    stationTrades: { a: input.stationTrades.a, b: input.stationTrades.b } };
  assert.deepEqual(buildMarketSnapshot(freeze(reordered)), first);
  assert.equal(first.items[0].lowestPricedStation.stationID, 1);
  assert.equal(first.items[0].highestPricedStation.stationID, 1);
  assert.equal(first.concentration.overall.busiestStation.stationID, 1);
  assert.equal(input.stockMap.get("1:34").quantity, 3);
});

test("unlisted custody is holding stock but has no public price; open escrow is a real offer", () => {
  const input = fixture(2);
  input.factionBalances = [{ factionID: 9, stationID: 1, typeID: 34, available: 20 }];
  input.stationTrades = { ask: { kind: "sell", status: "open", corporationID: 90,
    stationID: 2, typeID: 34, remainingQuantity: 5, price: 15 },
  placing: { kind: "sell", status: "placing", corporationID: 90,
    stationID: 1, typeID: 34, remainingQuantity: 900, price: 1 } };
  const result = buildMarketSnapshot(freeze(input));
  assert.equal(result.items[0].stationsHolding, 2);
  assert.equal(result.items[0].stationsWithListedPrice, 1);
  assert.equal(result.stations[0].rows[0].listedPrice, null);
  assert.equal(result.stations[1].rows[0].listedPrice, 15);
  assert.equal(result.stations[1].rows[0].quantity, 5);
  assert.equal(result.summary.stockOutCount, 0);
});

test("sale receipts are not counted twice and window boundaries and factions remain distinct", () => {
  const input = fixture(2);
  input.factionAccounts[8] = { factionID: 8 };
  input.stationTrades = { sale: { kind: "sell", corporationID: 90, stationID: 1,
    typeID: 34, receipts: { a: "[2,1000,999]" }, quantity: 2, remainingQuantity: 0 },
  buy: { ...buy(2, 1, 10, nowMs - 30 * DAY), factionID: 8 },
  noTimestamp: { ...buy(1, 1_000), settledAtMs: null } };
  input.factionAccounts[9].ledger = { contributions: { rows: [
    { kind: "sale", stationID: 1, typeID: 34, quantity: 2, proceedsCents: 2_000, atMs: nowMs },
  ] } };
  const result = buildMarketSnapshot(input);
  assert.equal(result.concentration.overall.tradeValueISK, 30);
  assert.deepEqual(result.concentration.factions.map(row => [row.factionID, row.tradeValueISK]), [[8, 10], [9, 20]]);
  assert.equal(buildMarketSnapshot(input, { windowDays: 1 }).concentration.overall.tradeValueISK, 20);
});

test("hard caps and zero bounds limit detail without changing source visits", () => {
  const input = fixture(60);
  input.catalog.TRADE_GOODS = Array.from({ length: 600 }, (_, i) => ({ ...good, typeID: i + 1 }));
  const result = buildMarketSnapshot(input, { maxRowsPerStation: 1e9, maxTotalRows: 1e9, topItems: 1e9 });
  assert.equal(result.summary.rowsReturned, 20_000);
  assert.equal(result.stations[0].rows.length, 500);
  assert.equal(result.items.length, 200);
  assert.equal(result.work.targetLookups, 36_000);
  assert.equal(result.work.goodsVisited, 600);
  assert.equal(result.work.stationsVisited, 60);
  const noDetails = buildMarketSnapshot(input, { maxStations: 0, topItems: 0 });
  assert.equal(noDetails.stations.length, 0);
  assert.equal(noDetails.items.length, 0);
  assert.equal(noDetails.summary.stockOutCount, 36_000);
  assert.equal(noDetails.summary.rowsTruncated, true);
});


test("schema 2 buying counters use kept faction purchases, source stations and runtime skips", () => {
  const input = fixture(2);
  input.stationTrades = { a: buy(1, 2, 10, 1), b: { ...buy(2, 1, 10), status: "lost" },
    pending: { ...buy(2, 999, 10), status: "purchasing" }, rejected: { ...buy(2, 999), status: "rejected" } };
  input.buyingSkips = { 9: { shopReserve: 2, seedReserve: 5, buyLimit: 3, busyStationCap: 4 } };
  const result = buildMarketSnapshot(freeze(input), { maxStations: 0, maxTotalRows: 0 });
  assert.equal(result.schemaVersion, 3);
  assert.deepEqual(result.buyingGuards.factions, [{ factionID: 9, purchases: { count: 2, valueISK: 30 },
    busiestSourceStation: { stationID: 1, name: "Dock 1" }, busiestSourceShare: 2 / 3,
    skipped: { shopReserve: 2, seedReserve: 5, buyLimit: 3, busyStationCap: 4 } }]);
  assert.match(result.buyingGuards.retention, /kept/);
  assert.deepEqual(buildMarketSnapshot({ nowMs }).buyingGuards.factions, []);
});

// b22 C3: the shared daily broker budget is a read-only Monitor row per faction.
test("b22 C3 brokerBudgets: one row per faction with today's budget and spend, sorted, bounded, read-only", () => {
  const input = fixture(2);
  const days = Object.freeze({ 500003: Object.freeze({ day: 20000, budgetISK: 25e6, spentISK: 1e6 }),
    500001: Object.freeze({ day: 20000, budgetISK: 5e6, spentISK: 5e6 }), junk: null });
  const result = buildMarketSnapshot(freeze({ ...input, brokerBudgetDays: days }), { maxStations: 0, maxTotalRows: 0 });
  assert.deepEqual(result.brokerBudgets, [{ factionID: 500001, dayKey: 20000, budgetISK: 5e6, spentISK: 5e6 },
    { factionID: 500003, dayKey: 20000, budgetISK: 25e6, spentISK: 1e6 }]);
  assert.deepEqual(buildMarketSnapshot({ nowMs }).brokerBudgets, [], "no budget state is an empty list");
});

// b22 C3 3b (P12): the datacore sale pile is a read-only Monitor row per faction.
test("b22 C3 3b datacoreSalePiles: per faction {cap, held, byType} from the datacore source rows, sorted, read-only", () => {
  const input = fixture(2);
  const sources = Object.freeze([
    Object.freeze({ lane: "datacore", factionID: 500003, lastSalePileCap: 261, saleHeld: Object.freeze({ 9001: 6, 9002: 2 }),
      saleHeldOld: Object.freeze({ 77: Object.freeze({ 9001: 1 }) }) }),
    Object.freeze({ lane: "datacore", factionID: 500001, lastSalePileCap: 336, saleHeld: Object.freeze({}) }),
    Object.freeze({ lane: "decryptor", factionID: 500001 }), null ]);
  const result = buildMarketSnapshot(freeze({ ...input, datacoreSources: sources }), { maxStations: 0, maxTotalRows: 0 });
  assert.deepEqual(result.datacoreSalePiles, [{ factionID: 500001, cap: 336, held: 0, byType: {} },
    { factionID: 500003, cap: 261, held: 9, byType: { 9001: 7, 9002: 2 } }]);
  assert.deepEqual(buildMarketSnapshot({ nowMs }).datacoreSalePiles, [], "no source rows is an empty list");
});

// #355 observability: bounded views of the trade history for LU Monitor.
const STATUSES = ["reserving", "placing", "open", "cancelling", "purchasing", "awaiting_collection",
  "settled", "lost", "rejected", "filled", "expired", "cancelled", "other"];
const REASONS = ["TRADING_PURCHASE_REJECTED", "TRADING_QUOTE_CHANGED", "TRADING_SELF_TRADE", "TRADING_SELLER_BUSY",
  "TRADING_SOURCE_UNSUPPORTED", "collection-lost-before-purchase", "expiry-fallback", "unsettled-fill", "none", "other"];
const ask = (n, extra) => ({ kind: "sell", status: "open", corporationID: 90, stationID: 1, typeID: 34,
  remainingQuantity: 10, quantity: 10, price: 12, brokerFeeISK: 100, tradeID: `t${n}`, ...extra });

test("#355 C: the trade history is counted by kind, status and reason over fixed key sets", () => {
  const input = fixture(2);
  input.stationTrades = { a: buy(1, 2, 10, 1), b: buy(2, 1), c: { ...buy(2, 1), status: "rejected", reason: "TRADING_SELLER_BUSY" },
    d: { ...buy(2, 1), status: "rejected", reason: "TRADING_SELLER_BUSY" }, e: { ...buy(2, 1), status: "rejected", reason: "TRADING_QUOTE_CHANGED" },
    f: { ...buy(2, 1), status: "rejected", reason: "some new error text that is not in the set" },
    g: ask(1), h: ask(2, { status: "cancelling", closeReason: "expiry-fallback" }), i: ask(3, { status: "expired" }),
    j: { kind: "weird", status: "mystery" } };
  const histogram = buildMarketSnapshot(freeze(input), { maxStations: 0, maxTotalRows: 0 }).stationTradeHistogram;
  assert.equal(histogram.rows, 10);
  assert.deepEqual(Object.keys(histogram.byKind).sort(), ["buy", "other", "sell"]);
  for (const kind of Object.values(histogram.byKind)) assert.deepEqual(Object.keys(kind), STATUSES);
  assert.deepEqual(Object.keys(histogram.byReason), REASONS);
  assert.equal(histogram.byKind.buy.settled, 2);
  assert.equal(histogram.byKind.buy.rejected, 4);
  assert.equal(histogram.byKind.sell.open, 1);
  assert.equal(histogram.byKind.sell.cancelling, 1);
  assert.equal(histogram.byKind.sell.expired, 1);
  assert.equal(histogram.byKind.other.other, 1, "an unknown kind and status land in other, not in a new key");
  assert.equal(histogram.byReason.TRADING_SELLER_BUSY, 2);
  assert.equal(histogram.byReason.TRADING_QUOTE_CHANGED, 1);
  assert.equal(histogram.byReason["expiry-fallback"], 1);
  assert.equal(histogram.byReason.other, 1, "free text never becomes a key");
  assert.equal(histogram.byReason.none, 5, "rows with no reason");
  assert.deepEqual(Object.keys(buildMarketSnapshot({ nowMs }).stationTradeHistogram.byKind.buy), STATUSES, "empty input keeps the shape");
});

test("#355 C: the five open asks with the largest broker fee are listed for each faction, bounded", () => {
  const input = fixture(2);
  input.employerOf = id => id === 90 ? { factionID: 9 } : id === 91 ? { factionID: 8 } : null;
  const rows = {};
  for (let n = 1; n <= 8; n++) rows[`a${n}`] = ask(n, { brokerFeeISK: n * 1000, typeID: 30 + n, price: n, remainingQuantity: n,
    priceBasis: n === 8 ? "station-ask" : "reference" });
  rows.closed = ask(99, { status: "expired", brokerFeeISK: 9e9 });
  rows.buyRow = { ...buy(1, 1), brokerFeeISK: 9e9 };
  rows.other = ask(50, { corporationID: 91, brokerFeeISK: 5 });
  rows.noOwner = ask(51, { corporationID: 12345, brokerFeeISK: 9e9 });
  rows.cancelling = ask(60, { status: "cancelling", brokerFeeISK: 500 });
  input.stationTrades = rows;
  const top = buildMarketSnapshot(freeze(input), { maxStations: 0, maxTotalRows: 0 }).topAsksByBrokerFee;
  assert.deepEqual(top.map(row => row.factionID), [8, 9], "ordered by faction, factions without open asks absent");
  const nine = top.find(row => row.factionID === 9).asks;
  assert.deepEqual(nine.map(row => row.brokerISK), [8000, 7000, 6000, 5000, 4000], "five, largest fee first");
  assert.deepEqual(nine[0], { typeID: 38, stationID: 1, quantity: 8, price: 8, brokerISK: 8000, basis: "station-ask" });
  assert.equal(nine[1].basis, "reference");
  assert.equal(ask(1).priceBasis, undefined);
  assert.deepEqual(top.find(row => row.factionID === 8).asks.map(row => row.brokerISK), [5]);
  assert.equal(buildMarketSnapshot({ nowMs }).topAsksByBrokerFee.length, 0);
  const noBasis = buildMarketSnapshot(freeze({ ...fixture(2), stationTrades: { a: ask(1) } })).topAsksByBrokerFee[0].asks[0];
  assert.equal(noBasis.basis, null, "an older row has no recorded basis");
});


// #578 (TickGap): the world build pauses every few stations (4 since LU JOB M4b, 20 Nov 2026; it was 15); pausing changes nothing.
test("the sliced build equals the sync build byte for byte, and it pauses every SLICE_STATIONS stations", async () => {
  const { buildMarketSnapshotSteps, SLICE_STATIONS } = require("../src/_secondary/factionMarkets/snapshot");
  assert.equal(SLICE_STATIONS, 1, "the slice size this row was measured for (LU JOB M4b: 4; M5d, R14 10k read: 1)");
  const { runSliced } = require("../src/_secondary/slicedRun");
  const input = fixture(130);
  for (let i = 1; i <= 130; i += 3) input.stockMap.set(`${i}:34`, { station_id: i, type_id: 34, quantity: i, price: 11 });
  for (let i = 1; i <= 130; i += 5) input.factionBalances.push({ stationID: i, typeID: 34, factionID: 9, available: i });
  input.stationTrades.sale = { kind: "sell", status: "open", corporationID: 90, stationID: 4, typeID: 34, price: 11, remainingQuantity: 5 };
  const options = { maxStations: 5_000, maxRowsPerStation: 0, topItems: 30 };
  const sync = buildMarketSnapshot(input, options);
  const names = [];
  const steps = buildMarketSnapshotSteps(input, options);
  for (let next = steps.next(); !next.done; next = steps.next()) names.push(next.value);
  assert.equal(names.filter(name => name === "stations").length, Math.floor(130 / SLICE_STATIONS), `130 stations = ${Math.floor(130 / SLICE_STATIONS)} pauses inside the loop (every ${SLICE_STATIONS})`);
  assert.equal(names[0], "before-stations");
  let clock = 0;
  const sliced = await runSliced(buildMarketSnapshotSteps(input, options), { budgetMs: 5, now: () => (clock += 3) });
  assert.ok(sliced.turns > 1, `it really paused: ${sliced.turns} turns`);
  assert.deepEqual(JSON.parse(JSON.stringify(sliced.value)), JSON.parse(JSON.stringify(sync)));
});
