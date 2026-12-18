"use strict";
// Owner rule (7 Nov 2026, 03:08): every faction trade is a real market order. A faction may
// sell surplus INTO a player's standing buy order through the daemon fill saga: the player's
// own escrow pays, the faction is paid net of sales tax, and it never sells below the minimum a
// listing would ask (same allowlist, floors and reserve as surplus listing).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const pricing = require("../src/_secondary/factionMarkets/pricing");
const { skilledRates } = require("../src/_secondary/factionMarkets/fees");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");

const STATION = 60003760;
const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 } };
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id],
  isMineralGood: good => good?.category === "low_mineral" };
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const mineral = { typeID: 34, sellFloor: 30 };

function reviewFixture(buys) {
  const calls = [], rows = [], account = { factionID: empire.factionID, cashISK: 1e9, escrowISK: 0 };
  const exchange = { list: () => rows, cancel: async () => true,
    sell: async input => { calls.push(["sell", input]); const row = { ...input, kind: "sell", status: "open" }; rows.push(row); return row; },
    sellToBid: async input => { calls.push(["sellToBid", input]); const row = { ...input, kind: "bidfill", status: "filled" }; rows.push(row); return row; } };
  const station = { stationID: STATION, regionID: 10000002, factionID: empire.factionID };
  const markets = createFactionMarkets({ state: {}, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [station],
    readBook: async () => ({ sells: [], buys }) });
  const review = () => markets.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: STATION, typeID: 34, quantity: 10 }, station, good: goods[34], valuation: 10, available: 100,
    mineral, ready: 100, localFloor: 10 });
  return { calls, rows, review };
}
const floorFor = quantity => pricing.desiredAsk({ reference: 10, buyBack: 10, rates: skilledRates(), quantity });
const bid = (extra = {}) => ({ order_id: "9001", source: "player", owner_id: 90000001, station_id: STATION,
  type_id: 34, price: 20, vol_remaining: 20, min_volume: 1, bid: true, ...extra });

test("a faction fills the best player bid at or above its listing minimum instead of listing", async () => {
  const f = reviewFixture([bid({ order_id: "9002", price: 15 }), bid(), bid({ order_id: "9003", price: 20 })]);
  const outcome = await f.review();
  assert.equal(outcome.handled, true);
  assert.deepEqual(f.calls.map(([kind]) => kind), ["sellToBid"], "no ask is listed beside the fill");
  const input = f.calls[0][1];
  assert.equal(input.orderID, "9001", "best price first, then the lower order id");
  assert.equal(input.price, 20); assert.equal(input.quantity, 20);
  assert.equal(input.protectedQuantity, 17, "the same 5/3 keep as a listing");
  assert.ok(input.price >= floorFor(20));
});

test("a faction never sells into a bid below what its own listing rule would ask", async () => {
  const floor = floorFor(20);
  const f = reviewFixture([bid({ price: floor - 0.01 })]);
  await f.review();
  assert.deepEqual(f.calls.map(([kind]) => kind), ["sell"]);
});

test("only a player's bid at this station is a buyer for a faction", async () => {
  const f = reviewFixture([bid({ source: "seed" }), bid({ source: "living_economy" }), bid({ source: "living_station" }),
    bid({ station_id: STATION + 1 }), bid({ owner_id: empire.corporationID }), bid({ vol_remaining: 0 }),
    bid({ min_volume: 80, vol_remaining: 100 })]);
  await f.review();
  assert.deepEqual(f.calls.map(([kind]) => kind), ["sell"]);
});

test("a refused fill leaves the faction listing its ask as before", async () => {
  const f = reviewFixture([bid()]);
  const original = f.calls;
  const rows = [];
  const markets = createFactionMarkets({ state: {}, catalog, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true },
    accountFor: () => ({ factionID: empire.factionID, cashISK: 1e9, escrowISK: 0 }), treasuryEnabled: false, surplusEnabled: true,
    balances: [], stations: [], readBook: async () => ({ sells: [], buys: [bid()] }),
    exchange: { list: () => rows, cancel: async () => true,
      sellToBid: async input => { original.push(["sellToBid", input]); return { ...input, kind: "bidfill", status: "rejected" }; },
      sell: async input => { original.push(["sell", input]); return { ...input, kind: "sell", status: "open" }; } } });
  await markets.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID: STATION,
    typeID: 34, quantity: 10 }, station: { stationID: STATION, regionID: 10000002 }, good: goods[34], valuation: 10,
    available: 100, mineral, ready: 100, localFloor: 10 });
  assert.deepEqual(original.map(([kind]) => kind), ["sellToBid", "sell"]);
});

// A fill opens no order, so a faction at its open-ask cap may still fill a bid but cannot list.
test("a faction at the open-ask cap fills a qualifying bid and still refuses to list another ask", async () => {
  const capped = Array.from({ length: policy.SELL_ORDER_CAP }, (_, index) => ({ kind: "sell", status: "open",
    corporationID: empire.corporationID, orderID: String(index + 1), typeID: 99, stationID: STATION }));
  const make = buys => {
    const f = reviewFixture(buys);
    f.rows.push(...capped);
    return f;
  };
  const filled = make([bid()]);
  const outcome = await filled.review();
  assert.equal(outcome.bid, true);
  assert.deepEqual(filled.calls.map(([kind]) => kind), ["sellToBid"]);
  const listed = make([bid({ price: floorFor(20) - 0.01 })]);
  assert.equal((await listed.review()).blocker, "SELL_ORDER_CAP");
  assert.deepEqual(listed.calls, [], "no ask beyond the cap");
});

// The exchange side: stock reserved, proceeds booked only after a committed daemon fill.
function exchangeFixture({ bidSale }) {
  const state = { stationTrades: {}, funds: { factionID: empire.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const stock = new Map();
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush() {} });
  pool.credit({ corporationID: empire.corporationID, stationID: STATION, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market: async () => { throw Error("no ask is placed"); },
    purchase: async () => { throw Error("no purchase"); }, bidSale, accountFor: () => state.funds,
    canUseStation: () => true, saleCosts: row => ({ broker: 0, tax: row.price * row.quantity * 0.05 }), now: () => 1234 });
  return { state, pool, exchange };
}
const input = { corporationID: empire.corporationID, stationID: STATION, typeID: 34, quantity: 20, price: 20,
  orderID: "9001", protectedQuantity: 17 };

test("a committed bid fill pays the faction net of tax and consumes the stock exactly once", async () => {
  let fills = 0;
  const f = exchangeFixture({ bidSale: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  const row = await f.exchange.sellToBid(input);
  assert.equal(row.status, "filled"); assert.equal(row.kind, "bidfill"); assert.equal(fills, 1);
  assert.equal(f.pool.available(empire.factionID, 34, STATION), 80, "20 units left custody");
  assert.equal(f.state.funds.cashISK, 1000 + 400 - 20, "400 gross less 20 sales tax");
  const ledger = f.state.funds.ledger;
  assert.equal(ledger.proceedsCents, 40000); assert.equal(ledger.sinks.tax, 2000);
  assert.equal(ledger.contributions.rows.filter(entry => entry.kind === "sale").length, 1);
  await f.exchange.recover();
  assert.equal(f.state.funds.cashISK, 1380, "a replay pays nothing twice");
  assert.equal(fills, 1);
});

test("a refused bid fill returns the stock and changes no cash", async () => {
  const f = exchangeFixture({ bidSale: async () => { throw Error("TRADING_QUOTE_CHANGED"); } });
  const row = await f.exchange.sellToBid(input);
  assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
  assert.equal(f.pool.available(empire.factionID, 34, STATION), 100);
  assert.equal(f.state.funds.cashISK, 1000);
  assert.equal(f.state.funds.ledger?.proceedsCents || 0, 0);
});

test("a bid fill cannot dip into the protected reserve", async () => {
  const f = exchangeFixture({ bidSale: async row => ({ quantity: row.quantity, price: row.price }) });
  await assert.rejects(f.exchange.sellToBid({ ...input, quantity: 90 }), /TRADING_RESERVE_PROTECTED/);
  assert.equal(f.pool.available(empire.factionID, 34, STATION), 100);
  assert.equal(treasury.balance(f.state.funds)?.balanced ?? true, true);
});
