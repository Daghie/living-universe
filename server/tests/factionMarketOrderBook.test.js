"use strict";

// b23 C1 + C3: the Monitor Market tab's order book. Pure projection over the
// economy's in-memory trade rows and one daemon page of phantom bids.

const test = require("node:test");
const assert = require("node:assert/strict");
const book = require("../src/_secondary/factionMarkets/orderBook");

const employerOf = corporationID => ({ 90: { factionID: 9 }, 80: { factionID: 8 } })[corporationID] || null;
const stations = {
  60001: { stationID: 60001, solarSystemID: 30001, regionID: 10001 },
  60002: { stationID: 60002, solarSystemID: 30002, regionID: 10002 },
};
function describeStation(stationID) {
  describeStation.calls += 1;
  const row = stations[stationID];
  return row ? { systemID: row.solarSystemID, regionID: row.regionID } : null;
}
describeStation.calls = 0;

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function fixture() {
  return {
    stationTrades: {
      a: { tradeID: "a", kind: "sell", status: "open", orderID: "1005", corporationID: 90, stationID: 60001,
        typeID: 34, price: 6.5, quantity: 1000, remainingQuantity: 400, createdAtMs: 100 },
      b: { tradeID: "b", kind: "sell", status: "cancelling", orderID: "998", corporationID: 80, stationID: 60002,
        typeID: 35, price: 12, quantity: 50, remainingQuantity: 50, createdAtMs: 200 },
      closed: { tradeID: "closed", kind: "sell", status: "closed", orderID: "17", corporationID: 90,
        stationID: 60001, typeID: 34, price: 7, quantity: 10, remainingQuantity: 0, createdAtMs: 50 },
      empty: { tradeID: "empty", kind: "sell", status: "open", orderID: "2000", corporationID: 90,
        stationID: 60001, typeID: 36, price: 7, quantity: 10, remainingQuantity: 0, createdAtMs: 60 },
      fill: { tradeID: "fill", kind: "bidfill", status: "settled", orderID: "3000", corporationID: 90,
        stationID: 60001, typeID: 34, price: 5, quantity: 10, createdAtMs: 70 },
    },
    procurementOrders: {
      1010: { orderID: "1010", corporationID: 90, stationID: 60002, typeID: 34, price: 5.25,
        enteredQuantity: 900, remainingQuantity: 300, state: "open", createdAtMs: 300 },
      9: { orderID: "9", corporationID: 80, stationID: 60001, typeID: 35, price: 9,
        enteredQuantity: 10, remainingQuantity: 0, state: "filled", createdAtMs: 10 },
    },
  };
}

test("faction book lists only open faction orders with volume, buy and sell, in one pass", () => {
  describeStation.calls = 0;
  const input = freeze(fixture());
  const result = book.buildFactionOrderBook({ ...input, employerOf, describeStation });
  assert.equal(result.rows.length, 3);
  assert.deepEqual(result.rows.map(row => [row.side, row.debug.orderID]).sort(),
    [["buy", "1010"], ["sell", "1005"], ["sell", "998"]]);
  const sell = result.rows.find(row => row.debug.orderID === "1005");
  // Ruling 14 Nov: who posted an order (owner kind, faction) is debug data, never the public row.
  assert.deepEqual({ ...sell, debug: undefined }, { side: "sell", stationID: 60001,
    systemID: 30001, regionID: 10001, typeID: 34, price: 6.5, volumeLeft: 400, volumeEntered: 1000,
    createdAtMs: 100, debug: undefined });
  assert.deepEqual(sell.debug, { ownerKind: "faction", factionID: 9, orderID: "1005", tradeID: "a", corporationID: 90,
    status: "open", source: "stationTrade" });
  const buy = result.rows.find(row => row.side === "buy");
  assert.equal(buy.volumeEntered, 900);
  assert.equal(buy.debug.source, "procurement");
  // One station lookup per distinct station, not per row.
  assert.equal(describeStation.calls, 2);
  assert.equal(result.work.tradesVisited, 5);
  assert.equal(result.work.ordersVisited, 2);
  assert.equal(result.truncated, false);
});

test("C3: first and last faction order IDs compare numerically, open and retained", () => {
  const result = book.buildFactionOrderBook({ ...fixture(), employerOf, describeStation });
  assert.deepEqual(result.orderIDs.open, { first: "998", last: "1010", count: 3 });
  // Retained = every faction trade row or bid that has a daemon order ID, whatever its state.
  assert.deepEqual(result.orderIDs.retained, { first: "9", last: "3000", count: 7 });
});

test("faction book caps its rows and says so", () => {
  const result = book.buildFactionOrderBook({ ...fixture(), employerOf, describeStation, maxRows: 2 });
  assert.equal(result.rows.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.totalOpen, 3);
});

test("rows without a faction employer are left out (not faction orders)", () => {
  const input = fixture();
  input.stationTrades.a.corporationID = 12345;
  const result = book.buildFactionOrderBook({ ...input, employerOf, describeStation });
  assert.equal(result.rows.some(row => row.debug.orderID === "1005"), false);
});

test("phantom daemon rows map to buy orders; the owner kind is debug data", () => {
  const row = book.phantomRow({ station_id: 60001, solar_system_id: 30001, constellation_id: 20001,
    region_id: 10001, type_id: 34, quantity: 5000, initial_quantity: 8000, held_quantity: 0, price: 2.1,
    price_version: 3, updated_at: "2026-11-14T00:00:00Z", source: "phantom", cycle_id: "60001:4.0" });
  assert.deepEqual(row, { side: "buy", stationID: 60001, systemID: 30001, regionID: 10001,
    typeID: 34, price: 2.1, volumeLeft: 5000, volumeEntered: 8000, createdAtMs: null,
    debug: { ownerKind: "phantom", factionID: null, cycleId: "60001:4.0", heldQuantity: 0, priceVersion: 3, updatedAt: "2026-11-14T00:00:00Z" } });
});

test("query filters, sorts and pages; debug fields only when asked", () => {
  const { rows } = book.buildFactionOrderBook({ ...fixture(), employerOf, describeStation });
  const all = book.queryOrders(rows, {});
  assert.equal(all.total, 3);
  assert.equal(all.rows[0].debug, undefined, "debug stripped by default");
  assert.equal(book.queryOrders(rows, { debug: true }).rows[0].debug.orderID !== undefined, true);
  assert.equal(book.queryOrders(rows, { side: "buy" }).total, 1);
  assert.equal(book.queryOrders(rows, { regionID: 10002 }).total, 2);
  assert.equal(book.queryOrders(rows, { stationID: 60001 }).total, 1);
  assert.equal(book.queryOrders(rows, { factionID: 8, debug: true }).total, 1);
  assert.equal(book.queryOrders(rows, { factionID: 8 }).total, 3, "without debug the owner filters do nothing");
  assert.equal(book.queryOrders(rows, { ownerKind: "phantom", debug: true }).total, 0);
  assert.equal(book.queryOrders(rows, { ownerKind: "phantom" }).total, 3);
  for (const row of all.rows) assert.equal("ownerKind" in row || "factionID" in row, false, "no owner in a public row");
  assert.equal(book.queryOrders(rows, { typeIDs: [34] }).total, 2);
  const byPrice = book.queryOrders(rows, { sort: "price", dir: "desc" });
  assert.deepEqual(byPrice.rows.map(row => row.price), [12, 6.5, 5.25]);
  const paged = book.queryOrders(rows, { sort: "price", pageSize: 2, page: 1 });
  assert.deepEqual(paged.rows.map(row => row.price), [12]);
  assert.equal(paged.pages, 2);
  assert.equal(paged.page, 1);
  // A page past the end lands on the last page rather than an empty one.
  assert.equal(book.queryOrders(rows, { pageSize: 2, page: 9 }).page, 1);
  // Page size is bounded.
  assert.equal(book.queryOrders(rows, { pageSize: 10_000 }).pageSize, book.MAX_PAGE_SIZE);
});

test("C3 spot check compares the cached shop stock with the daemon's answer", () => {
  const cached = new Map([["60001:34", { quantity: 100, price: 6 }], ["60001:35", { quantity: 5, price: 10 }],
    ["60001:36", { quantity: 0, price: 3 }]]);
  const keys = book.spotCheckKeys({ stationID: 60001, typeIDs: [34, 35, 36, 37], cached: (s, t) => cached.get(`${s}:${t}`) || null, limit: 3 });
  assert.deepEqual(keys, [{ station_id: 60001, type_id: 34 }, { station_id: 60001, type_id: 35 }, { station_id: 60001, type_id: 36 }]);
  const result = book.compareSpotCheck({ keys, cached: (s, t) => cached.get(`${s}:${t}`) || null,
    live: [{ station_id: 60001, type_id: 34, quantity: 100, price: 6 }, { station_id: 60001, type_id: 35, quantity: 3, price: 10 }] });
  assert.deepEqual(result.summary, { checked: 3, matching: 1, differing: 1, missingLive: 1 });
  assert.deepEqual(result.rows.map(row => row.verdict), ["match", "differs", "missing_live"]);
  assert.deepEqual(result.rows[1], { typeID: 35, cachedQuantity: 5, liveQuantity: 3, cachedPrice: 10, livePrice: 10, verdict: "differs" });
});

test("work count at shipped scale: one visit per retained row, one station lookup per station", () => {
  // About 20,000 retained trade rows (ruling condition 3), a quarter of them open, over 400 stations.
  const stationTrades = {}, procurementOrders = {};
  for (let i = 0; i < 20_000; i += 1) {
    stationTrades[`t${i}`] = { tradeID: `t${i}`, kind: i % 2 ? "sell" : "buy", status: i % 4 === 0 ? "open" : "settled",
      orderID: String(100_000 + i), corporationID: 90, stationID: 70_000 + (i % 400), typeID: 34 + (i % 50),
      price: 10, quantity: 100, remainingQuantity: 50, createdAtMs: i };
  }
  for (let i = 0; i < 2_000; i += 1) {
    procurementOrders[i] = { orderID: String(500_000 + i), corporationID: 80, stationID: 70_000 + (i % 400), typeID: 34,
      price: 5, enteredQuantity: 10, remainingQuantity: i % 2 ? 10 : 0, state: i % 2 ? "open" : "filled" };
  }
  let lookups = 0;
  const describe = stationID => { lookups += 1; return { systemID: stationID - 40_000, regionID: 10001 }; };
  const result = book.buildFactionOrderBook({ stationTrades, procurementOrders, employerOf, describeStation: describe });
  assert.equal(result.work.tradesVisited, 20_000);
  assert.equal(result.work.ordersVisited, 2_000);
  assert.equal(lookups, 300, "only stations with an open order are looked up");
  assert.equal(result.totalOpen, 5_000 + 1_000);
  assert.deepEqual(result.orderIDs.open, { first: "100000", last: "501999", count: 6_000 });
});

test("the live build runs in slices and answers exactly what the one-go build answers", async () => {
  const stationTrades = {};
  for (let i = 0; i < 5_000; i += 1) {
    stationTrades[`t${i}`] = { tradeID: `t${i}`, kind: "sell", status: "open", orderID: String(i + 1), corporationID: 90,
      stationID: 60001, typeID: 34, price: 1 + i, quantity: 5, remainingQuantity: 5, createdAtMs: i };
  }
  let pauses = 0;
  const sliced = await book.buildFactionOrderBookSliced({ stationTrades, employerOf, describeStation, sliceRows: 1_000 },
    async () => { pauses += 1; });
  const whole = book.buildFactionOrderBook({ stationTrades, employerOf, describeStation, sliceRows: 1_000 });
  assert.equal(pauses, 5, "one pause per 1,000 rows");
  assert.equal(sliced.work.slices, 6);
  assert.deepEqual(sliced.rows, whole.rows);
  assert.deepEqual(sliced.orderIDs, whole.orderIDs);
});
