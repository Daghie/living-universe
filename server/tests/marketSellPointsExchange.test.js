"use strict";
require("./helpers/testEnv")();

// MARKETS LANE D: the sell-only station seam in the station exchange. A pirate faction may LIST (and have unsold units
// returned in custody) at its designated sell point while buys keep the ordinary station rule. Rows D19-D22.
// D32-D34 run the same exchange on the REAL faction custody pool (FINAL review F-A): the fake pool below cannot show
// that reserve (:154/:190) and the expiry ':return' credit (:322) go through livingFactionResources' authorize.
// Scope: /srv/drive1/lu/internal-docs/MARKETS-SELLPOINTS-DESIGN-20261207.md (coord FINAL DECISION).

const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { fixture: freightFixture, employer: freightEmployer } = require("./helpers/factoryFreight");

const HOME = 60000001, POINT = 60000002, OTHER = 60000003, TYPE = 34;
const FACTION = 500010;
const EMPLOYER = 98190301;

function fixture({ sellPoint = (id) => id === POINT, canUse = (id) => id === HOME } = {}) {
  const state = { stationTrades: {} };
  const funds = { factionID: FACTION, cashISK: 1_000_000, escrowISK: 0 };
  const placed = [];
  const credits = [];
  let lastPlaced = null;
  const pool = {
    available: () => 100,
    getOperation: () => null,
    reserve: () => ({ success: true, status: "reserved" }),
    consume: () => ({ success: true }),
    cancel: () => ({ success: true }),
    credit: (details) => { credits.push(details); return { success: true }; },
  };
  const exchange = createStationExchange({
    state, checkpoint: () => {}, accountFor: () => funds, pool,
    market: async (method, params) => {
      if (method === "PlaceOrder") { lastPlaced = params; placed.push(params); return { order_id: "42" }; }
      if (method === "GetOrder") return { order: { state: "cancelled", row: { vol_remaining: lastPlaced.quantity } } };
      return {};
    },
    canUseStation: (_corporationID, stationID) => canUse(Number(stationID)),
    isSellStation: (_corporationID, stationID) => sellPoint(Number(stationID)),
    isMainStation: () => true, saleLimit: () => Infinity, saleCosts: () => ({ broker: 100, tax: 0 }),
    purchase: async () => ({}),
  });
  return { exchange, funds, placed, credits, pool };
}

const sale = (stationID, overrides = {}) => ({ corporationID: EMPLOYER, stationID, typeID: TYPE,
  quantity: 30, price: 100, protectedQuantity: 0, durationDays: 30, ...overrides });

test("D19 sell: the faction lists at its sell point (canUseStation false, isSellStation true)", async () => {
  const f = fixture();
  const row = await f.exchange.sell(sale(POINT));
  assert.equal(row.status, "open");
  assert.equal(f.placed.length, 1);
  assert.equal(f.placed[0].station_id, POINT);
});

test("D20 sell: a station that is neither usable nor a sell point is still refused", async () => {
  const f = fixture();
  await assert.rejects(f.exchange.sell(sale(OTHER)), /TRADING_STATION_FORBIDDEN/);
  assert.equal(f.placed.length, 0);
});

test("D21 buy: the sell-only allowance never widens a purchase", async () => {
  const f = fixture();
  await assert.rejects(f.exchange.buy({ corporationID: EMPLOYER, stationID: POINT, typeID: TYPE, quantity: 5,
    price: 100, orderID: "7" }), /TRADING_STATION_FORBIDDEN/);
});

test("D22 cancel: unsold units at the sell point return to custody there, not lost", async () => {
  const f = fixture();
  const row = await f.exchange.sell(sale(POINT));
  await f.exchange.cancel(row.orderID);
  assert.equal(f.credits.length, 1);
  assert.equal(f.credits[0].stationID, POINT);
  assert.equal(f.credits[0].items[0].quantity, 30);
  assert.equal(row.lostQuantity, undefined, "stock really held at the sell point is never marked lost");
});

test("D23 close: unsold stock at a station that later lost its allowance is still marked lost (rule unchanged)", async () => {
  const allowed = new Set([HOME]);
  const f = fixture({ canUse: (stationID) => allowed.has(stationID), sellPoint: () => false });
  const row = await f.exchange.sell(sale(HOME));
  allowed.delete(HOME);
  await f.exchange.cancel(row.orderID);
  assert.equal(f.credits.length, 0);
  assert.equal(row.lostQuantity, 30);
});

// FINAL review F-A: the end-to-end rows on the REAL faction custody pool. The fixture access authorizes [10,20,30,40];
// POINT 50 is reachable only through the sell-only hook, exactly like a pirate's low-sec point. Stock reaches it the
// real way first (transfer -> settleTransfer delivered), as in D15, so nothing is teleported into the pool.
const SIDE_POINT = 10, SELL_POINT = 50, FOREIGN = 60;

function realPool() {
  const f = freightFixture(1);
  f.credit(SIDE_POINT, TYPE, 100);
  f.pool.setSellPointDestination((_corporationID, stationID) => Number(stationID) === SELL_POINT);
  const freight = { corporationID: freightEmployer.corporationID, stationID: SIDE_POINT, destinationStationID: SELL_POINT,
    token: "d32:freight:1", items: [{ typeID: TYPE, quantity: 100 }], authority: "outpost-logistics" };
  assert.equal(f.pool.transfer(freight).status, "in-transit");
  assert.equal(f.pool.settleTransfer({ ...freight, delivered: true }).success, true);
  assert.equal(f.pool.available(freightEmployer.factionID, TYPE, SELL_POINT), 100, "delivered custody really sits at the point");
  const funds = { factionID: freightEmployer.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const placed = [];
  let lastPlaced = null;
  const state = { stationTrades: {} };
  const exchange = createStationExchange({
    state, checkpoint: () => {}, accountFor: () => funds, pool: f.pool,
    market: async (method, params) => {
      if (method === "PlaceOrder") { lastPlaced = params; placed.push(params); return { order_id: "42" }; }
      if (method === "GetOrder") return { order: { state: "cancelled", row: { vol_remaining: lastPlaced.quantity } } };
      return {};
    },
    canUseStation: (_corporationID, stationID) => f.access.authorize(freightEmployer, Number(stationID)),
    isSellStation: (_corporationID, stationID) => Number(stationID) === SELL_POINT,
    isMainStation: () => true, saleLimit: () => Infinity, saleCosts: () => ({ broker: 100, tax: 0 }),
    purchase: async () => ({}),
  });
  return { f, funds, placed, exchange, state };
}

const realSale = (stationID, overrides = {}) => ({ corporationID: freightEmployer.corporationID, stationID,
  typeID: TYPE, quantity: 30, price: 100, protectedQuantity: 0, durationDays: 30, ...overrides });

test("D32 on (real pool): delivered stock lists at the sell point and a fill settles with real cash", async () => {
  const { f, funds, placed, exchange } = realPool();
  const row = await exchange.sell(realSale(SELL_POINT));
  assert.equal(row.status, "open");
  assert.equal(placed.length, 1);
  assert.equal(placed[0].station_id, SELL_POINT);
  assert.equal(f.pool.available(freightEmployer.factionID, TYPE, SELL_POINT), 70, "30 units are held in the custody reservation");
  const filled = await exchange.settleSale({ orderID: row.orderID, idempotencyKey: "d32-fill", quantity: 30, price: 100 });
  assert.equal(filled.success, true);
  assert.equal(row.remainingQuantity, 0);
  assert.equal(funds.cashISK, 1_002_900, "broker paid, then the real sale proceeds (1,000,000 - 100 + 3,000)");
  assert.equal(f.pool.available(freightEmployer.factionID, TYPE, SELL_POINT), 70, "a fill consumes the reservation, never delivered stock");
});

test("D33 on (real pool): an expiry at the sell point returns unsold stock to custody there", async () => {
  const { f, exchange } = realPool();
  const row = await exchange.sell(realSale(SELL_POINT));
  assert.equal(f.pool.available(freightEmployer.factionID, TYPE, SELL_POINT), 70);
  assert.equal(await exchange.cancel(row.orderID), true);
  assert.equal(row.lostQuantity, undefined, "stock really held at the sell point is never marked lost");
  assert.equal(row.status, "cancelled");
  assert.equal(f.pool.available(freightEmployer.factionID, TYPE, SELL_POINT), 100, "the ':return' credit lands at the point, no mint");
});

test("D34 on (real pool): the sell-point allowance stays sell-only - foreign station and buy receipt are refused", () => {
  const { f } = realPool();
  const corporationID = freightEmployer.corporationID, factionID = freightEmployer.factionID;
  const reserveAt = (stationID, token) => () => f.pool.reserve({ corporationID, stationID, token,
    items: [{ typeID: TYPE, quantity: 5 }], authority: "station-trading" });
  const creditAt = (stationID, token) => () => f.pool.credit({ corporationID, stationID, token,
    items: [{ typeID: TYPE, quantity: 5 }], authority: "station-trading" });
  assert.throws(reserveAt(FOREIGN, "station-sale:d34"), /FACTION_BASE_UNAUTHORIZED/, "another station class stays refused");
  assert.throws(creditAt(SELL_POINT, "station-buy:d34:receipt"), /FACTION_BASE_UNAUTHORIZED/, "a buy receipt is not a sale");
  assert.throws(creditAt(FOREIGN, "station-sale:d34:return"), /FACTION_BASE_UNAUTHORIZED/, "a return away from the point stays refused");
  assert.equal(f.pool.available(factionID, TYPE, SELL_POINT), 100, "no refused move changed the stock");
});
