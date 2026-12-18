"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");
const { createTrader } = require("../src/_secondary/playerCorporations/market/trader");

const CORP = 98000001;
const HQ = 60003760;
const TRADER = 2129000109;
const TRIT = 34;
const TRADER_ROLE = 18014398509481984n;

// A buy row as raw's daemon answers GetOrders (gridcheck, 2026-11-09).
function bid(price, volume, extra = {}) {
  return { bid: true, order_id: String(price), price, vol_remaining: volume, min_volume: 1, range_value: 32767,
    region_id: 10000002, solar_system_id: 30000149, station_id: 60000274, type_id: TRIT, ...extra };
}

function setup({ buys = [bid(50, 1000), bid(40, 1000), bid(20, 1000)], lows = [30, 30], down = false, taxRate = 0.08, traders = [{ memberID: TRADER }] } = {}) {
  const calls = { daemon: [], sells: [], sessions: [] };
  const marketDaemon = {
    call: async (method, params) => {
      calls.daemon.push([method, params]);
      if (down) throw new Error("ECONNREFUSED");
      if (method === "GetOrders") return { buys, sells: [], region_id: params.region_id, type_id: params.type_id };
      if (method === "GetHistory") return { type_id: params.type_id, rows: lows.map((low, index) => ({ day: `2026-11-0${index + 1}`, low_price: low, avg_price: low + 10 })) };
      throw new Error(`unexpected ${method}`);
    },
  };
  const topology = {
    // raw's marketTopology.isBidOrderInRange: region range reaches the whole region.
    isBidOrderInRange: (row, stationID, systemID) => {
      calls.range = [stationID, systemID];
      return row.range_value === 32767 || row.station_id === stationID;
    },
  };
  const realMarket = createRealMarket({
    marketDaemon,
    topology,
    getStationByID: (id) => (id === HQ ? { stationID: HQ, solarSystemID: 30000142, regionID: 10000002 } : null),
    catalogPrice: () => 7,
  });
  const marketProxy = {
    Handle_PlaceMultiSellOrder: async (args, session) => {
      calls.sells.push({ args, session });
      return true;
    },
  };
  const standIn = {
    rolesFor: ({ hangarFlags, walletKey }) => BigInt(hangarFlags[0]) * 1000n + BigInt(walletKey),
    sessionFor: (characterID, options) => {
      calls.sessions.push({ characterID, ...options });
      return { success: true, data: { session: { charid: characterID, corprole: options.roles, corpAccountKey: options.accountKey } } };
    },
  };
  const trader = createTrader({
    realMarket,
    standIn,
    marketProxy: () => marketProxy,
    taxRateFor: () => taxRate,
    pickTrader: () => traders[0] || null,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ } : null),
    traderRole: TRADER_ROLE,
  });
  return { trader, realMarket, calls };
}

test("the trader sells down to the lowest bid whose net still clears the 30-day average low", async () => {
  const { trader, calls } = setup();
  // Nets at 8% tax: 46, 36.8, 18.4; hold below 30.
  const quoted = await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 5000 });
  assert.deepEqual(quoted, { ok: true, price: 40, quantity: 2000, value: 82800, taxRate: 0.08, traderID: TRADER });
  assert.deepEqual(calls.daemon[0], ["GetOrders", { region_id: 10000002, type_id: TRIT }]);
  assert.deepEqual(calls.range, [HQ, 30000142]);
});

test("below the wallet floor it takes bids down to 90% of the top one; with every bid under the low it holds", async () => {
  const { trader } = setup();
  // LU: with no stop (no hold line) the walk stops under DEFAULT_STOP_SHARE of the top bid: 50 sells, 40 and 20 do not.
  assert.equal((await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 5000, urgent: true })).quantity, 1000);
  const held = await setup({ lows: [100] }).trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 10 });
  assert.deepEqual(held, { ok: false, reason: "HELD", bestNet: 46, holdBelow: 92 });
});

test("no bids, no daemon, no trader: each says so", async () => {
  assert.equal((await setup({ buys: [] }).trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 1 })).reason, "NO_BUYER");
  assert.equal((await setup({ down: true }).trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 1 })).reason, "MARKET_DOWN");
  assert.equal((await setup({ traders: [] }).trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 1 })).reason, "NO_TRADER");
  // A bid out of reach (another station, station range) is no buyer.
  const far = await setup({ buys: [bid(50, 10, { range_value: -1, station_id: 60000001 })] }).trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 1 });
  assert.equal(far.reason, "NO_BUYER");
});

test("a sale is raw's sell window for the corp: useCorp, duration 0, Trader and take roles on the trader's session", async () => {
  const { trader, calls } = setup();
  const sold = await trader.sell({ corporationID: CORP, traderID: TRADER, itemID: 77, typeID: TRIT, quantity: 100, price: 40, flagID: 115 });
  assert.deepEqual(sold, { success: true, data: { answered: true } });
  assert.deepEqual(calls.sells[0].args, [[{ typeID: TRIT, itemID: 77, stationID: HQ, price: 40, quantity: 100 }], true, 0]);
  assert.equal(calls.sessions[0].characterID, TRADER);
  assert.equal(calls.sessions[0].accountKey, 1000);
  assert.equal(calls.sessions[0].roles, 115000n + 1000n | TRADER_ROLE);
});

test("a refusal from raw comes back as its text", async () => {
  const { trader } = setup();
  const failing = createTrader({
    realMarket: {}, standIn: { rolesFor: () => 0n, sessionFor: () => ({ success: true, data: { session: {} } }) },
    marketProxy: { Handle_PlaceMultiSellOrder: async () => { throw new Error("The Trader role is required"); } },
    taxRateFor: () => 0, pickTrader: () => ({ memberID: TRADER }),
    getCorporationRecord: () => ({ stationID: HQ }), traderRole: TRADER_ROLE,
  });
  assert.deepEqual(await failing.sell({ corporationID: CORP, traderID: TRADER, itemID: 1, typeID: TRIT, quantity: 1, price: 1, flagID: 115 }),
    { success: false, errorMsg: "The Trader role is required" });
  assert.ok(trader);
});

test("unit value: best bid, else the 30-day average, else the catalog", async () => {
  assert.deepEqual(await setup().realMarket.unitValue(TRIT, HQ), { price: 50, source: "bid" });
  assert.deepEqual(await setup({ buys: [] }).realMarket.unitValue(TRIT, HQ), { price: 40, source: "history" });
  assert.deepEqual(await setup({ down: true }).realMarket.unitValue(TRIT, HQ), { price: 7, source: "catalog" });
});

test("buyPrice: the lowest ask in the HQ region, else the 30-day average, else the catalog price", async () => {
  let sells = [{ price: 900, vol_remaining: 1 }, { price: 700, vol_remaining: 2 }, { price: 500, vol_remaining: 0 }];
  let rows = [{ day: "2026-11-01", low_price: 600, avg_price: 650 }];
  const asked = [];
  const realMarket = createRealMarket({
    marketDaemon: { call: async (method, params) => {
      asked.push(method);
      if (method === "GetOrders") return { buys: [], sells, region_id: params.region_id, type_id: params.type_id };
      return { rows };
    } },
    topology: { isBidOrderInRange: () => true },
    getStationByID: (id) => (id === HQ ? { stationID: HQ, solarSystemID: 30000142, regionID: 10000002 } : null),
    catalogPrice: () => 7,
    now: () => 0,
  });
  assert.deepEqual(await realMarket.buyPrice(1500, HQ), { price: 700, source: "market" });
  sells = [];
  assert.deepEqual(await realMarket.buyPrice(1500, HQ), { price: 700, source: "market" }, "cached for 10 minutes");
  assert.deepEqual(await realMarket.buyPrice(1600, HQ), { price: 650, source: "history" });
  rows = [];
  assert.deepEqual(await realMarket.buyPrice(1700, HQ), { price: 7, source: "catalog" });
  assert.equal(await realMarket.askFor(1500, 1), null, "no station: no region");
});

test("LU: with no stop a deep low bid is never sold into: 100 x 10 and 5 x 10,000 sell the 10 only", async () => {
  const deep = setup({ buys: [bid(100, 10), bid(5, 10_000)], lows: [] });
  const urgent = await deep.trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 5_000, urgent: true });
  assert.deepEqual([urgent.ok, urgent.quantity, urgent.price], [true, 10, 100]);
  // No 30-day history and an aggressive stance below the floor with no unit cost: no stop either.
  const aggressive = await deep.trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 5_000, stop: { hold: false, cost: 0, margin: 1 } });
  assert.deepEqual([aggressive.quantity, aggressive.price], [10, 100]);
  // Only the low bid left: the floor is a share of the top bid, so this bid is its own base and sells.
  const low = setup({ buys: [bid(5, 10_000)], lows: [] });
  const only = await low.trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 5_000, urgent: true });
  assert.equal(only.ok, true);
  assert.equal(only.price, 5);
});
