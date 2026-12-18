"use strict";
// b29 #593-B core (DESIGN-b29-593-cross-faction-surplus-20261120 option E; R6 verdict coordinator ruling: any empire pair, police exemption):
// the trade job mark, the route rule, seller hubs, caps (half an ask a day, 10% day budget), the ping-pong guard.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const trade = require("../src/_secondary/factionMarkets/crossFactionTrade");

const CALDARI = 500001, MINMATAR = 500002, AMARR = 500003, GALLENTE = 500004;
const NOW = 1_800_000_000_000;

test("mark: station-collection:trade:<seller>:<uuid>; sellerOf reads it back; other IDs are not trade jobs", () => {
  const id = trade.newJobID(AMARR);
  assert.ok(trade.isTradeJobID(id) && trade.isTradeRoute({ collectionJobID: id }));
  assert.equal(trade.sellerOf(id), AMARR);
  assert.equal(trade.isTradeJobID("station-collection:escorted:x"), false);
  assert.equal(trade.sellerOf("station-collection:x"), 0);
});

test("partners: friendly empire pairs (core); hostile pairs only with HOSTILE_PAIRS; never self or pirate", () => {
  assert.equal(trade.partners(CALDARI, AMARR), true);
  assert.equal(trade.partners(GALLENTE, MINMATAR), true);
  assert.equal(trade.partners(CALDARI, GALLENTE), trade.HOSTILE_PAIRS, "a hostile pair trades only with the hostile-pairs commit");
  assert.equal(trade.partners(AMARR, MINMATAR), trade.HOSTILE_PAIRS);
  assert.equal(trade.partners(CALDARI, CALDARI), false);
  assert.equal(trade.partners(CALDARI, 500010), false, "pirates never");
});

test("routeAllowed: every system is the buyer's or the seller's high-sec, <= 13 systems; a third empire refuses", () => {
  const owner = { 1: CALDARI, 2: CALDARI, 3: AMARR, 4: GALLENTE };
  const permits = (factionID, id) => owner[id] === factionID;
  const ok = systemIDs => trade.routeAllowed({ systemIDs, buyerFactionID: CALDARI, sellerFactionID: AMARR, permits });
  assert.equal(ok([1, 2, 3]), true);
  assert.equal(ok([1, 4, 3]), false, "through Gallente high-sec");
  assert.equal(ok([1, 9, 3]), false, "an unowned (low/null-sec) system");
  assert.equal(ok(Array.from({ length: 14 }, () => 1)), false, "more than 12 jumps");
  assert.equal(trade.routeAllowed({ systemIDs: [1, 3], buyerFactionID: CALDARI, sellerFactionID: 500010, permits: () => true }),
    false, "a pirate seller never");
});

test("hubsFor: partner bases within 12 jumps, nearest first, at most two", () => {
  const bases = [
    { stationID: 60008001, systemID: 30, regionID: 10000043, factionID: AMARR },
    { stationID: 60008002, systemID: 31, regionID: 10000043, factionID: AMARR },
    { stationID: 60008003, systemID: 32, regionID: 10000044, factionID: AMARR },
    { stationID: 60011001, systemID: 40, regionID: 10000064, factionID: GALLENTE },   // 1 jump: nearest, hostile pair
    { stationID: 60003001, systemID: 50, regionID: 10000002, factionID: CALDARI },    // own: never
  ];
  const reach = seller => (seller === AMARR ? new Map([[30, 9], [31, 4], [32, 6]]) : new Map([[40, 1], [50, 0]]));
  assert.deepEqual(trade.hubsFor({ buyerFactionID: CALDARI, bases, reach }).map(row => [row.stationID, row.jumps]),
    trade.HOSTILE_PAIRS ? [[60011001, 1], [60008002, 4]] : [[60008002, 4], [60008003, 6]]);
  assert.deepEqual(trade.hubsFor({ buyerFactionID: CALDARI, bases, reach: () => new Map([[30, 13]]) }), [], "13 jumps: out");
});

test("caps: half an ask per buyer per world day, 10% of the day's spendable cash; open count; drop", () => {
  const root = {};
  const book = trade.createTradeBook(root, NOW);
  const ask = { orderID: "a1", remainingQuantity: 100, price: 10 };
  assert.equal(book.quantityLimit(CALDARI, ask, 1_000_000), 50, "half the ask");
  assert.equal(book.quantityLimit(CALDARI, ask, 2_000), 20, "10% of 2,000 ISK = 200 ISK = 20 units");
  book.spend(CALDARI, "a1", 30, 10, 1_000_000);
  assert.equal(book.quantityLimit(CALDARI, ask, 5), 20, "same day: the base stays fixed at the first trade; 50 - 30 left of the ask");
  const tomorrow = trade.createTradeBook(root, NOW + 86_400_000);
  assert.equal(tomorrow.quantityLimit(CALDARI, ask, 1_000_000), 50, "a new world day starts over");
  const jobs = { j1: { jobID: trade.newJobID(AMARR), factionID: CALDARI, status: "in_transit" },
    j2: { jobID: trade.newJobID(AMARR), factionID: CALDARI, status: "delivered" },
    j3: { jobID: "station-collection:x", factionID: CALDARI, status: "in_transit" } };
  assert.equal(book.openCount(jobs, CALDARI), 1);
  assert.equal(trade.drop(root), true);
  assert.deepEqual(root.factionMarkets.crossFactionTrade.days, {});
});

test("ping-pong guard: a type bought cross-faction at a station is 'recently bought' for 7 world days; bounded rows", () => {
  const root = {};
  const book = trade.createTradeBook(root, NOW);
  book.noteBought(CALDARI, 60003760, 34);
  assert.equal(trade.recentlyBought(root, CALDARI, 60003760, 34, NOW + trade.GUARD_MS - 1), true);
  assert.equal(trade.recentlyBought(root, CALDARI, 60003760, 34, NOW + trade.GUARD_MS), false);
  assert.equal(trade.recentlyBought({}, CALDARI, 60003760, 34, NOW), false);
  for (let i = 0; i < trade.MAX_BOUGHT + 10; i++) trade.createTradeBook(root, NOW + i).noteBought(CALDARI, 60000000 + i, 34);
  assert.equal(Object.keys(root.factionMarkets.crossFactionTrade.bought).length, trade.MAX_BOUGHT);
});
