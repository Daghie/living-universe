"use strict";

require("./helpers/testEnv")();

// Owner rule 23 Dec 2026: only factions sell into a player's buy order. A corporation of LU reads the
// market without the players' bids and sells past them; every other seller's sale is unchanged.
// The run that left for a player's bid before the update: playerCorpSaleRuns.test.js, NB6.

const test = require("node:test");
const assert = require("node:assert/strict");

const addOns = require("../src/_secondary/marketProxyAddOns");
const { createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");
const { createTrader } = require("../src/_secondary/playerCorporations/market/trader");
const { START, STATION, TYPE, npcBidMarket } = require("./helpers/npcBidMarket");

const REGION = 10000002, CORP = 98000001;
const bidRow = (id, source, price, volume = 100) => ({ order_id: id, source, price, vol_remaining: volume, min_volume: 1,
  range_value: 32767, station_id: STATION, solar_system_id: 30000142 });

function reading(buys) {
  return createRealMarket({
    marketDaemon: { call: async (method) => (method === "GetOrders" ? { buys, sells: [] } : { rows: [{ day: "2026-12-01", low_price: 4, avg_price: 5 }] }) },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => ({ regionID: REGION, solarSystemID: 30000142 }),
  });
}
const boardOf = (realMarket) => createPriceBoard({ realMarket, sight: { seenRegions: () => [REGION] } });

test("NB1 a player's bid is in no bid the corporation reads: station bids, buyback value, bid book, price board", async () => {
  const mixed = reading([bidRow("1", "player", 12), bidRow("2", "seed", 10), bidRow("3", "living_economy", 9)]);
  assert.deepEqual((await mixed.bidsFor(TYPE, STATION)).map((bid) => bid.orderID), ["2", "3"]);
  assert.equal((await mixed.unitValue(TYPE, STATION, 10)).price, 10);
  assert.equal(mixed.bidValue(TYPE, [STATION]), 10);
  assert.deepEqual(mixed.bidBook(TYPE, [STATION]).bids.map((bid) => bid.price), [10, 9]);
  assert.deepEqual((await mixed.regionBids(TYPE, REGION)).map((bid) => bid.orderID), ["2", "3"]);
  const board = boardOf(mixed);
  await board.refresh(CORP, [TYPE]);
  assert.equal(board.best(CORP, TYPE)[0].price, 10);

  const only = reading([bidRow("1", "player", 12)]);
  assert.deepEqual(await only.bidsFor(TYPE, STATION), []);
  assert.equal((await only.unitValue(TYPE, STATION, 10)).source, "history", "worth the 30-day average, not the player's bid");
  assert.equal(only.bidBook(TYPE, [STATION]), null);
  const empty = boardOf(only);
  await empty.refresh(CORP, [TYPE]);
  assert.deepEqual(empty.best(CORP, TYPE), [], "no run is planned for it");
});

test("NB2 a player's bid on top, an NPC bid below: the corporation's sale goes to the NPC bid, the player's order is untouched", async (t) => {
  const m = npcBidMarket(t, { quantity: 10, bids: [{ id: "7710001", source: "player", price: 12, volume: 10 }, { id: "7710002", source: "seed", price: 10, volume: 100 }] });
  const before = m.bidRecord("7710001");
  assert.deepEqual(await m.corpPilotSale({ price: 9 }), { success: true, data: { answered: true } });
  assert.deepEqual(m.fills, [["7710002", 10]]);
  assert.equal(m.units(m.seller), 0);
  assert.equal(m.units(m.buyer), 0, "the player got none of it");
  assert.ok(m.balance() > START, "paid by the NPC bid");
  assert.deepEqual(m.bidRecord("7710001"), before);
});

test("NB3 only a player's bid: nothing is sold, the goods are still there, asked again it answers the same; an NPC bid beside it buys them", async (t) => {
  const m = npcBidMarket(t, { quantity: 10, bids: [{ id: "7710003", source: "player", price: 12, volume: 10 }] });
  const before = m.bidRecord("7710003");
  for (let ask = 0; ask < 2; ask += 1) {
    const answer = await m.corpPilotSale({ price: 9 });
    assert.deepEqual(m.fills, []);
    assert.deepEqual(answer, { success: true, data: { answered: false } });
    assert.deepEqual([m.units(m.seller), m.units(m.buyer), m.balance()], [10, 0, START]);
  }
  assert.deepEqual(m.bidRecord("7710003"), before);
  // Control: the very same sale does sell once an NPC bid is there, so "nothing sold" is the rule's doing.
  m.addBid({ id: "7710013", source: "seed", price: 10, volume: 100 });
  assert.deepEqual(await m.corpPilotSale({ price: 9 }), { success: true, data: { answered: true } });
  assert.deepEqual(m.fills, [["7710013", 10]]);
  assert.deepEqual([m.units(m.seller), m.units(m.buyer)], [0, 0]);
  assert.ok(m.balance() > START, "paid by the NPC bid");
  assert.deepEqual(m.bidRecord("7710003"), before);
});

test("NB4 a player's own sale still fills a player's bid", async (t) => {
  const m = npcBidMarket(t, { quantity: 10, bids: [{ id: "7710004", source: "player", price: 12, volume: 10 }, { id: "7710005", source: "seed", price: 10, volume: 100 }] });
  assert.equal(await m.playerSale({ price: 9 }), true);
  assert.deepEqual(m.fills, [["7710004", 10]]);
  assert.deepEqual([m.units(m.seller), m.units(m.buyer)], [0, 10]);
  assert.ok(m.balance() > START);
  assert.equal(m.bidRecord("7710004"), null, "the filled order's record is gone");
});

test("NB5 the corporation's trader sells past players' bids too, and only those", async () => {
  const seen = [];
  const market = addOns.createMarketAddOns({});
  const trader = createTrader({
    realMarket: reading([]), taxRateFor: () => 0.08, pickTrader: () => ({ memberID: 90000002 }), traderRole: 1n,
    getCorporationRecord: () => ({ corporationID: CORP, stationID: STATION }),
    standIn: { rolesFor: () => 0n, sessionFor: () => ({ success: true, data: { session: {} } }) },
    marketProxy: { Handle_PlaceMultiSellOrder: async (args, session) => {
      for (const source of ["player", "seed", "living_economy"]) seen.push([source, market.skipsBidForSeller(session, { source })]);
      return true;
    } },
  });
  assert.equal((await trader.sell({ corporationID: CORP, traderID: 90000002, itemID: 1, typeID: TYPE, quantity: 1, price: 9, flagID: 115 })).success, true);
  assert.deepEqual(seen, [["player", true], ["seed", false], ["living_economy", false]]);
  assert.equal(market.skipsBidForSeller({}, { source: "player" }), false, "a session nobody marked");
  assert.equal(market.skipsBidForSeller(null, { source: "player" }), false, "a price change has no session here");
});
