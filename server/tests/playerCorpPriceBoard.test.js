"use strict";

require("./helpers/testEnv")();

// The price board (regional sales, S-2): the best bid per seen region, read
// only for seen regions, kept for the sight window, at most 100 calls a pass.

const test = require("node:test");
const assert = require("node:assert/strict");

const { SIGHT_MS, createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
const { BOARD_MAX_CALLS, createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");

const CORP = 90000001;
const TYPE = 90000101;
const REGIONS = [10000001, 10000002, 10000003];
const T0 = 1_000_000_000;

function world(options = {}) {
  const clock = { t: T0 };
  const sight = createMarketSight({ now: () => clock.t });
  const reads = []; // [regionID, typeID] the daemon was asked
  const books = options.books || {}; // `${regionID}:${typeID}` -> [bid]
  const realMarket = {
    regionBids: async (typeID, regionID) => {
      reads.push([regionID, typeID]);
      if (options.down) return null;
      return (books[`${regionID}:${typeID}`] || []).map((bid) => ({ solarSystemID: 30000001, ...bid }));
    },
  };
  const board = createPriceBoard({ realMarket, sight, now: () => clock.t, ...(options.maxCalls ? { maxCalls: options.maxCalls } : {}) });
  return { clock, sight, board, reads };
}

test("best bid per seen region, best first; unseen regions are never read", async () => {
  const w = world({
    books: {
      [`${REGIONS[0]}:${TYPE}`]: [{ price: 120, quantity: 5, stationID: 60000001 }, { price: 100, quantity: 9, stationID: 60000002 }],
      [`${REGIONS[1]}:${TYPE}`]: [{ price: 150, quantity: 2, stationID: 60000011 }],
      [`${REGIONS[2]}:${TYPE}`]: [{ price: 999, quantity: 1, stationID: 60000021 }],
    },
  });
  w.sight.see(CORP, REGIONS[0]);
  w.sight.see(CORP, REGIONS[1]);
  const calls = await w.board.refresh(CORP, [TYPE]);
  assert.equal(calls, 2);
  assert.deepEqual(w.reads.map(([region]) => region).sort(), [REGIONS[0], REGIONS[1]], "the third region was never asked");
  assert.deepEqual(w.board.best(CORP, TYPE), [
    { regionID: REGIONS[1], stationID: 60000011, solarSystemID: 30000001, price: 150, quantity: 2, atMs: T0 },
    { regionID: REGIONS[0], stationID: 60000001, solarSystemID: 30000001, price: 120, quantity: 5, atMs: T0 },
  ]);
  assert.equal(w.board.checked(CORP, TYPE), true);
});

test("a region with no bid is read once and leaves the type unbought there", async () => {
  const w = world();
  w.sight.see(CORP, REGIONS[0]);
  await w.board.refresh(CORP, [TYPE]);
  assert.deepEqual(w.board.best(CORP, TYPE), []);
  assert.equal(w.board.checked(CORP, TYPE), true);
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.reads.length, 1, "kept: no second read");
});

test("nothing is checked while no region is seen, or one seen region is unread", async () => {
  const w = world();
  assert.equal(w.board.checked(CORP, TYPE), false);
  assert.equal(await w.board.refresh(CORP, [TYPE]), 0);
  assert.equal(w.reads.length, 0);
  w.sight.see(CORP, REGIONS[0]);
  await w.board.refresh(CORP, [TYPE]);
  w.sight.see(CORP, REGIONS[1]);
  assert.equal(w.board.checked(CORP, TYPE), false, "the new region is not read yet");
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.reads.length, 2, "only the new region was read");
  assert.equal(w.board.checked(CORP, TYPE), true);
});

test("a read is kept for the sight window, then read again; an expired region drops off the board", async () => {
  const w = world({ books: { [`${REGIONS[0]}:${TYPE}`]: [{ price: 50, quantity: 1, stationID: 60000001 }] } });
  w.sight.see(CORP, REGIONS[0]);
  await w.board.refresh(CORP, [TYPE]);
  w.clock.t = T0 + SIGHT_MS - 1000;
  assert.equal(w.board.best(CORP, TYPE).length, 1);
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.reads.length, 1, "still fresh");
  w.clock.t = T0 + SIGHT_MS + 1;
  assert.deepEqual(w.board.best(CORP, TYPE), [], "the region is no longer seen: its bid is not shown");
  w.sight.see(CORP, REGIONS[0]);
  assert.deepEqual(w.board.best(CORP, TYPE), [], "the read is a day old");
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.reads.length, 2);
  assert.equal(w.board.best(CORP, TYPE).length, 1);
});

test("at most 100 daemon calls in a pass; the next pass goes on", async () => {
  assert.equal(BOARD_MAX_CALLS, 100);
  const w = world();
  for (const region of REGIONS) w.sight.see(CORP, region);
  const types = Array.from({ length: 60 }, (_, index) => TYPE + index); // 180 reads wanted
  assert.equal(await w.board.refresh(CORP, types), 100);
  assert.equal(w.reads.length, 100);
  assert.equal(await w.board.refresh(CORP, types), 80, "the rest, nothing twice");
  assert.equal(w.reads.length, 180);
  assert.equal(await w.board.refresh(CORP, types), 0);
});

test("a daemon that does not answer is not remembered as no bid", async () => {
  const w = world({ down: true });
  w.sight.see(CORP, REGIONS[0]);
  w.sight.see(CORP, REGIONS[1]);
  assert.equal(await w.board.refresh(CORP, [TYPE, TYPE + 1]), 1, "the first call with no answer ends the refresh");
  assert.equal(w.board.checked(CORP, TYPE), false);
  assert.equal(w.reads.length, 1);
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.reads.length, 2, "asked again the next pass");
});

test("one refresh runs at a time per corp; a second call's types are read after it", async () => {
  const w = world();
  w.sight.see(CORP, REGIONS[0]);
  const first = w.board.refresh(CORP, [TYPE]);
  const second = w.board.refresh(CORP, [TYPE + 1]);
  assert.equal(first, second);
  assert.equal(await first, 2);
  assert.equal(w.reads.length, 2);
  assert.equal(w.board.checked(CORP, TYPE + 1), true, "the second call's type was not dropped");
});

test("a second call's types share the first one's call cap", async () => {
  const w = world({ maxCalls: 3 });
  w.sight.see(CORP, REGIONS[0]);
  w.sight.see(CORP, REGIONS[1]);
  const first = w.board.refresh(CORP, [TYPE]);
  w.board.refresh(CORP, [TYPE + 1, TYPE + 2]);
  assert.equal(await first, 3);
  assert.equal(w.reads.length, 3);
});

test("forget drops one region's read of a type: left out of best and read again", async () => {
  const w = world({
    books: {
      [`${REGIONS[0]}:${TYPE}`]: [{ price: 120, quantity: 5, stationID: 60000001 }],
      [`${REGIONS[1]}:${TYPE}`]: [{ price: 150, quantity: 2, stationID: 60000011 }],
    },
  });
  w.sight.see(CORP, REGIONS[0]);
  w.sight.see(CORP, REGIONS[1]);
  await w.board.refresh(CORP, [TYPE]);
  assert.equal(w.board.best(CORP, TYPE).length, 2);
  w.board.forget(REGIONS[1], TYPE);
  assert.deepEqual(w.board.best(CORP, TYPE).map((bid) => bid.regionID), [REGIONS[0]]);
  assert.equal(w.board.checked(CORP, TYPE), false);
  const before = w.reads.length;
  assert.equal(await w.board.refresh(CORP, [TYPE]), 1);
  assert.equal(w.reads.length, before + 1);
  assert.equal(w.board.best(CORP, TYPE).length, 2);
});

test("realMarket.regionBids reads the region's region-range bids, best first, wherever they are", async () => {
  const asked = [];
  const market = createRealMarket({
    marketDaemon: {
      call: async (method, params) => {
        asked.push([method, params]);
        return { buys: [
          { order_id: 1, price: 10, vol_remaining: 5, station_id: 60000001, solar_system_id: 30000001, range_value: 32767 },
          { order_id: 2, price: 12, vol_remaining: 3, station_id: 60000002, solar_system_id: 30000002, range_value: 32767 },
          { order_id: 3, price: 99, vol_remaining: 0, station_id: 60000003, solar_system_id: 30000003, range_value: 32767 },
        ] };
      },
    },
    topology: { isBidOrderInRange: () => false },
    getStationByID: () => null,
  });
  const bids = await market.regionBids(TYPE, REGIONS[0]);
  assert.deepEqual(asked, [["GetOrders", { region_id: REGIONS[0], type_id: TYPE }]]);
  assert.deepEqual(bids.map((bid) => [bid.price, bid.quantity, bid.stationID]), [[12, 3, 60000002], [10, 5, 60000001]]);
  assert.equal(await market.regionBids(TYPE, 0), null);
});

// A player's station-range bid at one station made its region "pay": no scout
// went, and a sale run flew to the region's closest station, where that bid
// cannot be reached, sold nothing, dropped the read and was sent again.
test("realMarket.regionBids leaves out station, system and jump range bids: a sale run could not reach them", async () => {
  const market = createRealMarket({
    marketDaemon: {
      call: async () => ({ buys: [
        { order_id: 1, price: 500, vol_remaining: 9, station_id: 60000001, solar_system_id: 30000001, range_value: -1 },
        { order_id: 2, price: 400, vol_remaining: 9, station_id: 60000002, solar_system_id: 30000002, range_value: 0 },
        { order_id: 3, price: 300, vol_remaining: 9, station_id: 60000003, solar_system_id: 30000003, range_value: 5 },
        { order_id: 4, price: 20, vol_remaining: 9, station_id: 60000004, solar_system_id: 30000004, range_value: 32767 },
        { order_id: 5, price: 600, vol_remaining: 9, station_id: 60000005, solar_system_id: 30000005 },
      ] }),
    },
    topology: { isBidOrderInRange: () => true, RANGE_REGION: 32767 },
    getStationByID: () => null,
  });
  assert.deepEqual((await market.regionBids(TYPE, REGIONS[0])).map((bid) => bid.orderID), ["4"], "only the region-range bid");
  // The board built on it: the region pays only what the region-range bid pays.
  const sight = createMarketSight({});
  sight.see(CORP, REGIONS[0]);
  const board = createPriceBoard({ realMarket: market, sight });
  await board.refresh(CORP, [TYPE]);
  assert.deepEqual(board.best(CORP, TYPE).map((bid) => bid.price), [20]);
});
