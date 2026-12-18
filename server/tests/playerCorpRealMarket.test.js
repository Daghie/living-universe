"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { BID_SEEN_MS, BID_STALE_MS, createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");

const REGION = 10900001;

function market(answer) {
  const asked = [];
  const realMarket = createRealMarket({
    marketDaemon: { call: async (method, params) => { asked.push([method, params]); if (answer instanceof Error) throw answer; return answer; } },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => null,
  });
  return { realMarket, asked };
}

test("lowestSell: the cheapest live sell order in the region", async () => {
  const { realMarket, asked } = market({
    sells: [
      { price: 95000, vol_remaining: 3 },
      { price: 80000, vol_remaining: 0 },
      { price: 0, vol_remaining: 10 },
      { price: 87000.5, vol_remaining: 1 },
    ],
    buys: [{ price: 99999, vol_remaining: 5 }],
  });
  assert.equal(await realMarket.lowestSell(2524, REGION), 87000.5);
  assert.deepEqual(asked, [["GetOrders", { region_id: REGION, type_id: 2524 }]]);
});

test("lowestSell: null with no sell order, no region or no answer", async () => {
  assert.equal(await market({ sells: [], buys: [] }).realMarket.lowestSell(2524, REGION), null);
  assert.equal(await market({ sells: [{ price: 1, vol_remaining: 1 }] }).realMarket.lowestSell(2524, 0), null);
  assert.equal(await market(new Error("daemon down")).realMarket.lowestSell(2524, REGION), null);
  assert.equal(await market(null).realMarket.lowestSell(2524, REGION), null);
});

// The buyback's price (#485 review H3): one bid of any volume used to price a
// whole window, so a 1-unit bid at 1,500 ISK made a 20,000-unit window worth
// 30M. The book is walked over the quantity and capped near the 30-day average.
function bookMarket({ buys, history = [], catalog = 0 }) {
  return createRealMarket({
    catalogPrice: () => catalog,
    marketDaemon: {
      call: async (method) => (method === "GetOrders" ? { buys, sells: [] } : { rows: history }),
    },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => ({ regionID: REGION, solarSystemID: 30000142 }),
  });
}
const STATION = 60003760;

test("unitValue: a thin high bid prices only the units it takes, not the whole window", async () => {
  const realMarket = bookMarket({
    buys: [
      { order_id: 1, price: 1500, vol_remaining: 1 },
      { order_id: 2, price: 10, vol_remaining: 50000 },
    ],
  });
  const value = await realMarket.unitValue(1230, STATION, 20000);
  assert.equal(value.source, "bid");
  assert.equal(Math.round(value.price * 20000), 1500 + 19999 * 10);
  // One unit still sells at the best bid.
  assert.equal((await realMarket.unitValue(1230, STATION, 1)).price, 1500);
});

test("unitValue: what the book does not cover is valued at the 30-day average, and no bid beats twice it", async () => {
  const history = [{ day: "2026-11-01", avg_price: 12, low_price: 10 }, { day: "2026-11-02", avg_price: 12, low_price: 10 }];
  const shallow = bookMarket({ buys: [{ order_id: 1, price: 14, vol_remaining: 100 }], history });
  assert.equal(Math.round((await shallow.unitValue(1230, STATION, 1000)).price * 1000), 100 * 14 + 900 * 12);
  // A deep bid far above the market is capped at twice the average.
  const inflated = bookMarket({ buys: [{ order_id: 1, price: 1500, vol_remaining: 1000000 }], history });
  assert.equal((await inflated.unitValue(1230, STATION, 20000)).price, 24);
  // A bid whose minimum volume the window does not reach is skipped.
  const minimum = bookMarket({ buys: [{ order_id: 1, price: 20, vol_remaining: 500, min_volume: 500 }, { order_id: 2, price: 11, vol_remaining: 500 }], history });
  assert.equal((await minimum.unitValue(1230, STATION, 100)).price, 11);
});

test("unitValue: with no 30-day history a lone high bid is held to the catalog price, else to the units it takes", async () => {
  const buys = [{ order_id: 1, price: 1500, vol_remaining: 1 }];
  const catalog = bookMarket({ buys, catalog: 10 });
  assert.equal(Math.round((await catalog.unitValue(1230, STATION, 20000)).price * 20000), 1500 + 19999 * 10);
  // A deep bid with no history is capped at twice the catalog price.
  const deep = bookMarket({ buys: [{ order_id: 1, price: 1500, vol_remaining: 1000000 }], catalog: 10 });
  assert.equal((await deep.unitValue(1230, STATION, 20000)).price, 20);
  // No history and no catalog price: only the unit the bid takes is worth anything.
  const bare = bookMarket({ buys });
  assert.equal((await bare.unitValue(1230, STATION, 20000)).price * 20000, 1500);
});

const SALE_STATION = 60000001;
const UNPLACED = 60000099;

function bidMarket(books, catalog = 0) {
  const clock = { ms: 1000 };
  const asked = [];
  const history = [];
  const realMarket = createRealMarket({
    marketDaemon: { call: async (method, params) => { if (method === "GetOrders") asked.push(params.type_id); else history.push(params.type_id); return books[params.type_id] || { buys: [], sells: [] }; } },
    topology: { isBidOrderInRange: () => true },
    getStationByID: (id) => (id === UNPLACED ? null : { regionID: REGION, solarSystemID: 30000001 }),
    catalogPrice: () => catalog,
    now: () => clock.ms,
  });
  return { realMarket, asked, history, clock };
}

const BUY = { price: 50, vol_remaining: 5, order_id: 1, min_volume: 1, station_id: 60000001, solar_system_id: 30000001 };

test("bidValue: null before any read, set once bidsFor sees a bid, null again after 24 h", async () => {
  const { realMarket, clock } = bidMarket({ 500: { buys: [BUY], sells: [] } });
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), null);
  await realMarket.bidsFor(500, SALE_STATION);
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), 50);
  clock.ms += BID_SEEN_MS - 1;
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), 50);
  clock.ms += 1;
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), null);
});

test("bidValue: no catalog fallback and no value when the book has no bid", async () => {
  const { realMarket } = bidMarket({}, 999);
  await realMarket.bidsFor(500, SALE_STATION);
  assert.equal(realMarket.estimate(500), 999);
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), null);
});

test("bidValue: a bid seen from one station is not a buyer for another", async () => {
  const { realMarket } = bidMarket({ 500: { buys: [BUY], sells: [] } });
  await realMarket.bidsFor(500, SALE_STATION);
  assert.equal(realMarket.bidValue(500, [60000002]), null);
  assert.equal(realMarket.bidValue(500, [60000002, SALE_STATION]), 50);
});

const BUY_B = { price: 40, vol_remaining: 3, order_id: 2, min_volume: 2, station_id: 60000001, solar_system_id: 30000001 };

test("bidBook: the seen bids best first with quantity and minVolume, null once stale or unseen", async () => {
  const { realMarket, clock } = bidMarket({ 500: { buys: [BUY_B, BUY], sells: [] } });
  assert.equal(realMarket.bidBook(500, [SALE_STATION]), null);
  await realMarket.bidsFor(500, SALE_STATION);
  assert.deepEqual(realMarket.bidBook(500, [SALE_STATION]).bids, [
    { price: 50, quantity: 5, minVolume: 1 },
    { price: 40, quantity: 3, minVolume: 2 },
  ]);
  clock.ms += BID_SEEN_MS;
  assert.equal(realMarket.bidBook(500, [SALE_STATION]), null);
});

test("bidBook: the same order seen from two stations counts once", async () => {
  const { realMarket } = bidMarket({ 500: { buys: [BUY], sells: [] } });
  await realMarket.bidsFor(500, SALE_STATION);
  await realMarket.bidsFor(500, 60000002);
  assert.equal(realMarket.bidBook(500, [SALE_STATION, 60000002]).bids.length, 1);
});

test("bidBook: learnBids remembers the 30-day low as the hold line", async () => {
  const { realMarket } = bidMarket({
    500: { buys: [BUY], sells: [], rows: [{ day: "2026-01-01", low_price: 30 }, { day: "2026-01-02", low_price: 50 }] },
  });
  await realMarket.learnBids([500], [SALE_STATION], 5);
  assert.equal(realMarket.bidBook(500, [SALE_STATION]).holdBelow, 40);
});

test("learnBids: a station it cannot place costs no call", async () => {
  const { realMarket, asked } = bidMarket({});
  assert.equal(await realMarket.learnBids([500, 501], [UNPLACED, SALE_STATION], 2), 2);
  assert.deepEqual(asked, [500, 501]);
});

const ROWS = [{ day: "2026-01-01", low_price: 30 }, { day: "2026-01-02", low_price: 50 }];

test("learnBids: reads only unknown or stale types; reads and history reads both count against the cap", async () => {
  const { realMarket, asked, history, clock } = bidMarket({ 500: { buys: [BUY], sells: [], rows: ROWS } });
  // 500: bid read (1), hold line read (2), 501: bid read (3), then the cap.
  assert.equal(await realMarket.learnBids([500, 501, 502, 503], [60000001], 3), 3);
  assert.deepEqual(asked, [500, 501]);
  assert.deepEqual(history, [500]);
  // 500 is fresh with its hold line known, 501 was tried: 502 and 503 are read.
  asked.length = 0;
  history.length = 0;
  assert.equal(await realMarket.learnBids([500, 501, 502, 503], [60000001], 3), 2);
  assert.deepEqual(asked, [502, 503]);
  assert.deepEqual(history, []);
  clock.ms += BID_STALE_MS;
  asked.length = 0;
  assert.equal(await realMarket.learnBids([500, 501], [60000001, 60000002], 20), 5);
  assert.deepEqual(asked, [500, 500, 501, 501]);
});

test("learnBids: a cap spent on the bid read leaves the hold line for the next pass", async () => {
  const { realMarket, history } = bidMarket({ 500: { buys: [BUY], sells: [], rows: ROWS } });
  assert.equal(await realMarket.learnBids([500], [SALE_STATION], 1), 1);
  assert.equal(realMarket.bidBook(500, [SALE_STATION]).holdBelow, null);
  assert.deepEqual(history, []);
  // The bid is fresh now, yet the missing hold line is still warmed.
  assert.equal(await realMarket.learnBids([500], [SALE_STATION], 1), 1);
  assert.deepEqual(history, [500]);
  assert.equal(realMarket.bidBook(500, [SALE_STATION]).holdBelow, 40);
});

test("bidBook: the book is the latest read, a lower book replaces a higher one", async () => {
  const books = { 500: { buys: [BUY], sells: [] } };
  const { realMarket } = bidMarket(books);
  await realMarket.bidsFor(500, SALE_STATION);
  books[500] = { buys: [{ ...BUY, order_id: 9, price: 20, vol_remaining: 2 }], sells: [] };
  await realMarket.bidsFor(500, SALE_STATION);
  assert.deepEqual(realMarket.bidBook(500, [SALE_STATION]).bids, [{ price: 20, quantity: 2, minVolume: 1 }]);
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), 50, "bidValue keeps the best price until it is stale");
});

test("bidBook: a read that answers with no bid clears the book", async () => {
  const books = { 500: { buys: [BUY], sells: [] } };
  const { realMarket } = bidMarket(books);
  await realMarket.bidsFor(500, SALE_STATION);
  assert.notEqual(realMarket.bidBook(500, [SALE_STATION]), null);
  books[500] = { buys: [], sells: [] };
  await realMarket.bidsFor(500, SALE_STATION);
  assert.equal(realMarket.bidBook(500, [SALE_STATION]), null);
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), null);
});

test("learnBids: the daemon not answering ends the pass's reads at once", async () => {
  const asked = [];
  const realMarket = createRealMarket({
    marketDaemon: { call: async (method, params) => { asked.push(params.type_id); throw new Error("daemon down"); } },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => ({ regionID: REGION, solarSystemID: 30000001 }),
  });
  assert.equal(await realMarket.learnBids([500, 501, 502], [SALE_STATION, 60000002], 20), 1, "one call, not twenty");
  assert.deepEqual(asked, [500]);
  // Nothing was tried: the next pass reads again.
  asked.length = 0;
  assert.equal(await realMarket.learnBids([500], [SALE_STATION], 20), 1);
});

test("learnBids drops reads older than any lookup uses, and the reads kept are capped, oldest out", async () => {
  const clock = { ms: 1000 };
  const asked = [];
  const realMarket = createRealMarket({
    marketDaemon: { call: async (method, params) => { if (method === "GetOrders") asked.push(params.type_id); return { buys: [BUY], sells: [] }; } },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => ({ regionID: REGION, solarSystemID: 30000001 }),
    now: () => clock.ms,
    maxBidReads: 3,
  });
  await realMarket.learnBids([500, 501, 502, 503], [SALE_STATION], 20);
  // The cap: four types read, the oldest (500) dropped from both maps.
  assert.equal(realMarket.bidValue(500, [SALE_STATION]), null, "past the cap: forgotten");
  assert.equal(realMarket.bidValue(503, [SALE_STATION]), 50);
  asked.length = 0;
  await realMarket.learnBids([500], [SALE_STATION], 20);
  assert.deepEqual(asked, [500], "a forgotten try is read again");
  // A day later every read is past its use: pruned, then read afresh.
  clock.ms += BID_SEEN_MS;
  asked.length = 0;
  await realMarket.learnBids([], [SALE_STATION], 20);
  for (const typeID of [500, 501, 502, 503]) assert.equal(realMarket.bidValue(typeID, [SALE_STATION]), null);
  assert.equal(realMarket.bidBook(503, [SALE_STATION]), null);
});

test("learnBids: a type bid for in another seen region warms its hold line with no bid at the station (V-8)", async () => {
  const { realMarket, history } = bidMarket({ 500: { buys: [], sells: [], rows: ROWS } });
  await realMarket.learnBids([500], [STATION], 5);
  assert.equal(realMarket.holdLine(500), null, "no bid anywhere: no hold line read");
  assert.deepEqual(history, []);
  await realMarket.learnBids([500], [STATION], 5, { holdFor: [500] });
  assert.equal(realMarket.holdLine(500), 40);
});

test("bidsAt: one station's bids as read, null when none was seen there or once stale (V-8)", async () => {
  const { realMarket, clock } = bidMarket({ 500: { buys: [BUY, BUY_B], sells: [] } });
  assert.equal(realMarket.bidsAt(500, STATION), null);
  await realMarket.bidsFor(500, STATION);
  assert.deepEqual(realMarket.bidsAt(500, STATION).map((bid) => [bid.price, bid.quantity, bid.minVolume]), [[50, 5, 1], [40, 3, 2]]);
  assert.equal(realMarket.bidsAt(500, 60000002), null);
  clock.ms += BID_SEEN_MS;
  assert.equal(realMarket.bidsAt(500, STATION), null);
});
