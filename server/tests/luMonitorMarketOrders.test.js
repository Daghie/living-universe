"use strict";

// b23 C1 + C3: the Monitor's /market/orders and /market/stock-check reads. The economy is a stub
// that counts its calls, so the tests prove what one poll costs, not only what it answers.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMarketOrdersReader } = require("../src/_secondary/luMonitor/marketOrders");

function orderRow(over = {}, debug = {}) {
  return { side: "sell", stationID: 60001, systemID: 30001, regionID: 10001, typeID: 34,
    price: 6, volumeLeft: 10, volumeEntered: 10, createdAtMs: 1, ...over,
    debug: { ownerKind: "faction", factionID: 9, orderID: "100", tradeID: "t", corporationID: 90, status: "open",
      source: "stationTrade", ...debug } };
}

function stubEconomy() {
  const calls = { faction: 0, phantom: [], spot: [] };
  return {
    calls,
    async listFactionMarketOrders(options) {
      calls.faction += 1;
      assert.equal(typeof options.describeStation, "function");
      return { running: true, truncated: false, totalOpen: 2, work: { tradesVisited: 1, ordersVisited: 1 },
        orderIDs: { open: { first: "100", last: "200", count: 2 }, retained: { first: "5", last: "200", count: 9 } },
        rows: [orderRow(), orderRow({ side: "buy", typeID: 35, regionID: 10002, stationID: 60002 },
          { orderID: "200", tradeID: null, factionID: 8, source: "procurement" })] };
    },
    async listPhantomMarketOrders(options) {
      calls.phantom.push(options);
      const phantom = { ownerKind: "phantom", factionID: null, cycleId: "c" };
      return { running: true, rows: [orderRow({ side: "buy", typeID: 34 }, phantom), orderRow({ side: "buy", typeID: 36 }, phantom)],
        next: { afterStationID: 60001, afterTypeID: 36 } };
    },
    async spotCheckShopStock(options) {
      calls.spot.push(options);
      return { running: true, stationID: options.stationID, summary: { checked: 1, matching: 1, differing: 0, missingLive: 0 },
        rows: [{ typeID: 34, verdict: "match" }] };
    },
  };
}

function reader(economy, clock, options = {}) {
  return createMarketOrdersReader({ economy, describeStation: () => null,
    nameRow: row => ({ ...row, typeName: `Type ${row.typeID}` }), now: () => clock.ms, ...options });
}

test("the faction book is built once per minute however many polls ask, even at once", async () => {
  const economy = stubEconomy(), clock = { ms: 1_000_000 };
  const market = reader(economy, clock);
  await Promise.all([market.orders({ debug: true }), market.orders({ debug: true }), market.orders({})]);
  assert.equal(economy.calls.faction, 1, "concurrent polls share one sliced build");
  for (let poll = 0; poll < 5; poll += 1) {
    const answer = await market.orders({ ownerKind: "faction", debug: true });
    assert.equal(answer.faction.total, 2);
    clock.ms += 10_000;
  }
  assert.equal(economy.calls.faction, 1);
  clock.ms += 60_000;
  await market.orders({ ownerKind: "faction", debug: true });
  assert.equal(economy.calls.faction, 2);
});

test("phantom bids are never read without a region or station", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const answer = await reader(economy, clock).orders({ debug: true });
  assert.equal(economy.calls.phantom.length, 0);
  assert.equal(answer.phantom.running, false);
  assert.match(answer.phantom.reason, /region or a station/);
});

test("phantom pages pass the keyset cursor through and are cached per page", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const market = reader(economy, clock);
  const first = await market.orders({ regionID: 10001, debug: true });
  assert.deepEqual(first.phantom.next, { afterStationID: 60001, afterTypeID: 36 });
  await market.orders({ regionID: 10001 });
  assert.equal(economy.calls.phantom.length, 1, "same page within a minute is a cache hit");
  await market.orders({ regionID: 10001, afterStationID: 60001, afterTypeID: 36 });
  assert.equal(economy.calls.phantom.length, 2);
  assert.deepEqual(economy.calls.phantom[1], { regionID: 10001, stationID: 0, afterStationID: 60001, afterTypeID: 36, limit: 100 });
});

test("filters apply to both halves; phantom bids are buy orders only", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const market = reader(economy, clock);
  const typed = await market.orders({ regionID: 10001, typeIDs: [34], debug: true });
  assert.equal(typed.phantom.rows.length, 1);
  assert.equal(typed.faction.total, 1);
  const sells = await market.orders({ regionID: 10001, side: "sell", debug: true });
  assert.equal(sells.phantom.running, false);
  assert.match(sells.phantom.reason, /buy orders/);
  const phantomOnly = await market.orders({ regionID: 10001, ownerKind: "phantom", debug: true });
  assert.equal(phantomOnly.faction, null);
});

test("debug: the split halves, owner fields and the C3 order-ID range", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const debug = await reader(economy, clock).orders({ regionID: 10001, debug: true });
  assert.equal(debug.faction.rows[0].debug.orderID, "100");
  assert.equal(debug.faction.rows[0].typeName, "Type 34", "page rows are named");
  assert.deepEqual(debug.faction.orderIDs.open, { first: "100", last: "200", count: 2 });
  assert.equal(debug.phantom.rows[0].debug.cycleId, "c");
});

function assertNoOwner(answer) {
  assert.equal(answer.faction, undefined);
  assert.equal(answer.phantom, undefined);
  const text = JSON.stringify(answer);
  for (const word of ["ownerKind", "factionID", "orderID", "cycleId", "phantom", "faction", "debug\":{"]) {
    assert.equal(text.includes(word), false, `"${word}" leaks into the player answer`);
  }
}

test("without debug: one neutral list, no owner fields, notes that do not name an owner kind", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const market = reader(economy, clock);
  const plain = await market.orders({ regionID: 10001 });
  assertNoOwner(plain);
  assert.equal(plain.orders.rows.length, 3, "the faction row in the region and both phantom rows");
  assert.deepEqual(plain.orders.next, { afterStationID: 60001, afterTypeID: 36 });
  const noPlace = await market.orders({});
  assertNoOwner(noPlace);
  assert.deepEqual(noPlace.orders.notes, ["pick a region or a station to load every order there"]);
  const sells = await market.orders({ regionID: 10001, side: "sell" });
  assertNoOwner(sells);
  assert.deepEqual(sells.orders.notes, []);
  // Owner filters do nothing without debug.
  assert.equal((await market.orders({ regionID: 10002, factionID: 9 })).orders.rows.length, 1);
});

test("ruling condition 2: a reader mounted without debug ignores debug=1", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const market = reader(economy, clock, { allowDebug: false });
  const answer = await market.orders({ regionID: 10001, debug: true, ownerKind: "faction", factionID: 9 });
  assertNoOwner(answer);
  assert.equal(answer.debug, false);
  assert.equal(answer.orders.rows.length, 3, "and the owner filters are ignored as well");
});

test("a failing daemon is stated, not drawn as an empty book", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  economy.listPhantomMarketOrders = async () => { throw Error("market daemon unreachable"); };
  const market = reader(economy, clock);
  const answer = await market.orders({ stationID: 60001, debug: true });
  assert.equal(answer.phantom.running, false);
  assert.match(answer.phantom.reason, /unreachable/);
  assert.equal(answer.faction.total, 1, "the faction half still answers, filtered to the station");
  const plain = await market.orders({ stationID: 60001 });
  assert.deepEqual(plain.orders.notes, ["some orders could not be read: the market daemon did not answer"]);
});

test("an economy without the reads says so", async () => {
  const answer = await createMarketOrdersReader({ economy: {}, now: () => 1 }).orders({ regionID: 1, debug: true });
  assert.equal(answer.faction.running, false);
  assert.equal(answer.phantom.running, false);
});

test("the C3 stock spot check is on request, cached per station for a minute", async () => {
  const economy = stubEconomy(), clock = { ms: 1 };
  const market = reader(economy, clock);
  assert.equal((await market.stockCheck({})).running, false);
  const first = await market.stockCheck({ stationID: 60001 });
  assert.equal(first.summary.matching, 1);
  assert.equal(first.rows[0].typeName, "Type 34");
  await market.stockCheck({ stationID: 60001 });
  assert.equal(economy.calls.spot.length, 1);
  clock.ms += 61_000;
  await market.stockCheck({ stationID: 60001 });
  assert.equal(economy.calls.spot.length, 2);
});
