"use strict";

require("./helpers/testEnv")();

// Demand for a sale job's product (corp selling v2, V-8): each unit sells
// into the market that nets most for it now, on the pressure curve.

const test = require("node:test");
const assert = require("node:assert/strict");

const { allClear, createDemand, curveMarket, flatMarket, stationMarkets } = require("../src/_secondary/playerCorporations/market/saleDemand");
const model = require("../src/_secondary/playerCorporations/market/pressureModel");

// An anchor of 100M ISK: 1B of depth is 10 units, so the curve bends fast.
const A = 100_000_000;

test("each unit goes to the market that nets most for it after tax and the haul", () => {
  const home = curveMarket({ anchor: A });
  const away = curveMarket({ anchor: A, haul: 12_000_000 });
  const demand = createDemand({ markets: [home, away], tax: 0 });
  // Home's next units: 100M, 95.2M, 90.9M; away nets 88M on its first. Three
  // units all go home.
  const three = demand.take(3);
  assert.equal(three.units, 3);
  const expected = [0, 1, 2].reduce((sum, sold) => sum + model.marginalPrice({ anchor: A, quantity: sold }), 0);
  assert.ok(Math.abs(three.net - expected) < 1e-3);
  // The fourth: home 87.0M against away 88M: away takes it.
  assert.ok(Math.abs(demand.take(1).net - (A - 12_000_000)) < 1e-3);
});

test("a unit whose gross bid is under the stop's hold line, or past a market's volume, finds no buyer", () => {
  const demand = createDemand({ markets: [flatMarket({ price: 1000, cap: 2 }), flatMarket({ price: 900, cap: 5 })], tax: 0.1 });
  const stop = { gross: 950, net: 0 };
  // 1,000 (900 net) for two units; the 900 bid is under the 950 hold line, tax aside.
  assert.deepEqual(demand.take(5, stop), { units: 2, net: 1800, carried: 0, low: { gross: 1000, net: 900 } });
  assert.deepEqual(demand.take(1, stop), { units: 0, net: 0, carried: 0, low: { gross: Infinity, net: Infinity } });
  assert.equal(demand.take(1).units, 1, "without a stop any bid takes it");
});

test("a unit that nets under the stop's unit cost, after tax and the haul, finds no buyer; a haul that is in the unit cost already does not count", () => {
  const stop = { gross: 0, net: 800 };
  const away = (carried) => createDemand({ markets: [{ ...flatMarket({ price: 1000, haul: 150 }), carried }], tax: 0.1 });
  assert.equal(away(false).take(1, stop).units, 0, "900 net less 150 of haul is under 800");
  const hub = away(true).take(1, stop);
  assert.deepEqual(hub, { units: 1, net: 750, carried: 150, low: { gross: 1000, net: 900 } });
  assert.equal(allClear(hub.low, stop), true);
  assert.equal(allClear(away(false).take(1).low, stop), false, "taken without a stop, its lowest unit says it does not clear");
});

test("stationMarkets: a trade hub away from the HQ pays the haul there from the HQ, carried into the units' cost (V-8)", () => {
  const HQ = 60000001;
  const HUB = 60000002;
  const FAR = 60000003;
  const bid = [{ price: 1000, quantity: 50, minVolume: 1 }];
  const markets = stationMarkets({
    typeID: 500,
    hqStationID: HQ,
    stations: [HQ, HUB, FAR],
    regionOf: () => 10000001,
    bidsAt: () => bid,
    curve: null,
    // FAR has no known route: left out rather than priced without a haul.
    jumpsBetween: (from, to) => ({ [HUB]: 4 }[to] ?? (to === from ? 0 : null)),
    haulFor: (typeID, jumps) => jumps * 10,
    regionMarkets: () => [{ regionID: 10000001, anchor: 1 }, { regionID: 10000002, anchor: 900, pressure: 0, haulCost: 70 }],
  });
  assert.deepEqual(markets, [
    { anchor: 1000, pressure: 0, haulCost: 0, quantity: 50 },
    { anchor: 1000, pressure: 0, haulCost: 40, quantity: 50, carried: true },
    { regionID: 10000002, anchor: 900, pressure: 0, haulCost: 70 },
  ]);
  // Two units at the hub carry 40 each into their cost; the HQ's carry none.
  const demand = createDemand({ markets: [flatMarket({ price: 1e7, cap: 1 }), curveMarket({ anchor: 1e6, haul: 40, carried: true })] });
  assert.equal(demand.take(3).carried, 80);
});
