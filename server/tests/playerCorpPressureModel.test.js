"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const model = require("../src/_secondary/playerCorporations/market/pressureModel");

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label || "value"}: ${actual} not within ${tolerance} of ${expected}`);

test("impact follows 0.5 + 0.5 e^-p and decay halves every 12 hours", () => {
  assert.equal(model.impact(0), 1);
  near(model.impact(1), 0.5 + 0.5 * Math.exp(-1), 1e-12);
  assert.ok(model.impact(10) > 0.5 && model.impact(10) < 0.50003);
  assert.equal(model.impact(-3), 1);
  assert.equal(model.decay(1, 12 * HOUR), 0.5);
  assert.equal(model.decay(1, 24 * HOUR), 0.25);
  assert.equal(model.decay(1, 0), 1);
  assert.equal(model.decay(1, -HOUR), 1);
});

test("section 1 table: 50M, 200M, 1B into one station", () => {
  const rows = [[50e6, 0.976, 0.983], [200e6, 0.909, 0.935], [1e9, 0.684, 0.748]];
  for (const [isk, atStation, neighbour] of rows) {
    const ledger = model.recordSale(model.emptyLedger(), { typeID: 1, stationID: 10, regionID: 100, value: isk, atMs: NOW });
    near(model.impact(model.pressureAt(ledger, { typeID: 1, stationID: 10, regionID: 100 }, NOW)), atStation, 0.0005, `station ${isk}`);
    near(model.impact(model.pressureAt(ledger, { typeID: 1, stationID: 11, regionID: 100 }, NOW)), neighbour, 0.0005, `neighbour ${isk}`);
    // Another region, and another type, are untouched.
    assert.equal(model.pressureAt(ledger, { typeID: 1, stationID: 20, regionID: 200 }, NOW), 0);
    assert.equal(model.pressureAt(ledger, { typeID: 2, stationID: 10, regionID: 100 }, NOW), 0);
  }
});

test("the station feels the whole sale: 30% on it, 70% on the region", () => {
  const ledger = model.recordSale(model.emptyLedger(), { typeID: 1, stationID: 10, regionID: 100, value: 1e9, atMs: NOW });
  near(ledger.stations["1:10"].p, 0.3, 1e-12);
  near(ledger.regions["1:100"].p, 0.7, 1e-12);
  near(model.pressureAt(ledger, { typeID: 1, stationID: 10, regionID: 100 }, NOW), 1, 1e-12);
});

test("ledger pressure decays with a 12 hour half-life and sales add up", () => {
  const where = { typeID: 1, stationID: 10, regionID: 100 };
  let ledger = model.recordSale(model.emptyLedger(), { ...where, value: 400e6, atMs: NOW });
  near(model.pressureAt(ledger, where, NOW + 12 * HOUR), 0.2, 1e-12);
  near(model.pressureAt(ledger, where, NOW + 24 * HOUR), 0.1, 1e-12);
  ledger = model.recordSale(ledger, { ...where, value: 400e6, atMs: NOW + 12 * HOUR });
  near(model.pressureAt(ledger, where, NOW + 12 * HOUR), 0.6, 1e-12);
  near(model.pressureAt(ledger, where, NOW + 24 * HOUR), 0.3, 1e-12);
  // The input ledger was not changed.
  const before = JSON.stringify(ledger);
  model.recordSale(ledger, { ...where, value: 1e9, atMs: NOW + 13 * HOUR });
  assert.equal(JSON.stringify(ledger), before);
});

test("a sale logged out of order counts the same", () => {
  const where = { typeID: 1, stationID: 10, regionID: 100 };
  const early = { ...where, value: 400e6, atMs: NOW };
  const late = { ...where, value: 400e6, atMs: NOW + 12 * HOUR };
  const inOrder = model.recordSale(model.recordSale(model.emptyLedger(), early), late);
  const reversed = model.recordSale(model.recordSale(model.emptyLedger(), late), early);
  near(model.pressureAt(reversed, where, NOW + 24 * HOUR), model.pressureAt(inOrder, where, NOW + 24 * HOUR), 1e-12);
  near(model.pressureAt(reversed, where, NOW + 12 * HOUR), 0.6, 1e-12);
});

test("junk sales are ignored", () => {
  const ledger = model.emptyLedger();
  const junk = [null, {}, { typeID: 1, stationID: 10, regionID: 100, value: 0, atMs: NOW },
    { typeID: 1, stationID: 10, regionID: 100, value: 5e6 }, { stationID: 10, value: 5e6, atMs: NOW }];
  for (const sale of junk) assert.deepEqual(model.recordSale(ledger, sale), ledger);
  assert.equal(model.pressureAt(null, { typeID: 1, stationID: 1, regionID: 1 }, NOW), 0);
});

test("the ledger builds from sales log entries that name where and how much", () => {
  const entries = [
    { atMs: NOW, stationID: 10, regionID: 100, lines: [{ typeID: 1, value: 100e6 }, { typeID: 2, value: 50e6 }] },
    { atMs: NOW, lines: [{ typeID: 1, value: 900e6 }] }, // no place: not counted
    null,
  ];
  const ledger = model.ledgerFromSales(entries);
  near(model.pressureAt(ledger, { typeID: 1, stationID: 10, regionID: 100 }, NOW), 0.1, 1e-12);
  near(model.pressureAt(ledger, { typeID: 2, stationID: 10, regionID: 100 }, NOW), 0.05, 1e-12);
  assert.deepEqual(model.ledgerFromSales(undefined), model.emptyLedger());
});

test("anchor estimate is the bid over impact of own pressure", () => {
  near(model.estimateAnchor(97.6, 0.05), 97.6 / (0.5 + 0.5 * Math.exp(-0.05)), 1e-9);
  near(model.estimateAnchor(90, 0), 90, 1e-12);
  // A bid read after our own 1B sale: 68.4% of the anchor.
  near(model.estimateAnchor(68.394, 1), 100, 0.01);
  assert.equal(model.estimateAnchor(0, 0), null);
  assert.equal(model.estimateAnchor(null, 0), null);
});

test("revenue of q units in closed form", () => {
  // A = 100, so D = 1B / 100 = 10M units. 10M units from a clean curve:
  // 100 x (0.5 x 10M + 0.5 x 10M x (1 - e^-1)) = 1B x (0.5 + 0.5 x 0.6321205588)
  const clean = model.revenue({ anchor: 100, pressure: 0, quantity: 10e6 });
  near(clean.gross, 816_060_279.4, 1, "gross");
  assert.equal(clean.net, clean.gross);
  // A 5% sales tax comes off the proceeds.
  near(model.revenue({ anchor: 100, pressure: 0, quantity: 10e6, tax: 0.05 }).net, 816_060_279.4 * 0.95, 1, "net");
  // The same units from a pressured curve earn less: p = 0.2, e^-0.2 = 0.8187307531, e^-1.2 = 0.3011942119
  near(model.revenue({ anchor: 100, pressure: 0.2, quantity: 10e6 }).gross, 100 * (5e6 + 5e6 * (0.8187307531 - 0.3011942119)), 5, "pressured");
  // One unit is about the bid; a small sale is about the bid x q.
  near(model.revenue({ anchor: 100, pressure: 0, quantity: 1 }).gross, 100, 1e-4);
  // 1000 units = 100,000 ISK = 0.0001 of depth: the average price is 0.5 + 0.5 (1 - 1e-4/2) ~ 99.9975% of the bid.
  near(model.revenue({ anchor: 100, pressure: 0, quantity: 1000 }).gross, 99_997.5, 0.01);
  // Zero units, no anchor: nothing.
  assert.deepEqual(model.revenue({ anchor: 100, quantity: 0 }), { gross: 0, net: 0 });
  assert.deepEqual(model.revenue({ anchor: 0, quantity: 5 }), { gross: 0, net: 0 });
});

test("revenue matches summing the marginal price unit by unit", () => {
  let sum = 0;
  for (let unit = 0; unit < 20000; unit += 1) sum += model.marginalPrice({ anchor: 5000, pressure: 0.1, quantity: unit });
  // The sum counts each unit at its starting price: within a tiny margin of the integral.
  const exact = model.revenue({ anchor: 5000, pressure: 0.1, quantity: 20000 }).gross;
  assert.ok(Math.abs(sum - exact) / exact < 1e-3, `${sum} vs ${exact}`);
});

test("marginal price is anchor x impact(p + q/D)", () => {
  near(model.marginalPrice({ anchor: 100, pressure: 0, quantity: 0 }), 100, 1e-9);
  near(model.marginalPrice({ anchor: 100, pressure: 0, quantity: 10e6 }), 100 * (0.5 + 0.5 * Math.exp(-1)), 1e-9);
  near(model.marginalPrice({ anchor: 100, pressure: 0.2 }), 100 * (0.5 + 0.5 * Math.exp(-0.2)), 1e-9);
  assert.equal(model.marginalPrice({ anchor: 0, pressure: 0 }), 0);
});

test("max quantity until the marginal price falls to a stop price", () => {
  // A = 100, D = 10M. Stop 75: e^-(q/D) = 0.5, q = D ln 2 = 6,931,471.8
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0, stopPrice: 75 }), 6_931_472);
  // From p = 0.2 less of it: D (ln 2 - 0.2) = 4,931,471.8
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0.2, stopPrice: 75 }), 4_931_472);
  // At or under the floor price the curve never gets there; over the ceiling, no unit sells.
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0, stopPrice: 50 }), Infinity);
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0, stopPrice: 10 }), Infinity);
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0, stopPrice: 100.5 }), 0);
  // Already pressured under the stop: nothing.
  assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 1, stopPrice: 90 }), 0);
  assert.equal(model.maxQuantityToPrice({ anchor: 0, pressure: 0, stopPrice: 1 }), 0);
  // A missing or unusable stop price lets nothing sell, never everything.
  for (const stopPrice of [undefined, null, NaN, "abc"]) {
    assert.equal(model.maxQuantityToPrice({ anchor: 100, pressure: 0, stopPrice }), 0);
  }
  // A dear item: D = 2 units, one unit still sells at the anchor, above the stop.
  assert.equal(model.maxQuantityToPrice({ anchor: 500e6, pressure: 0, stopPrice: 450e6 }), 1);
  // Round trip: the last of q units sells at or above the stop; the unit after them is under it.
  for (const [anchor, pressure, stop] of [[100, 0, 75], [5000, 0.3, 3200], [12.5, 0, 9]]) {
    const q = model.maxQuantityToPrice({ anchor, pressure, stopPrice: stop });
    assert.ok(model.marginalPrice({ anchor, pressure, quantity: q - 1 }) >= stop - 1e-6, `at ${q}`);
    assert.ok(model.marginalPrice({ anchor, pressure, quantity: q }) < stop + 1e-6, `after ${q}`);
  }
});

test("a sale adds units x anchor / depth, not its proceeds", () => {
  const where = { typeID: 1, stationID: 10, regionID: 100 };
  // 1M units at anchor 500 = 500M of depth; proceeds at a bid of 400 would be 400M.
  const ledger = model.recordSale(model.emptyLedger(), { ...where, quantity: 1e6, anchor: 500, atMs: NOW });
  near(model.pressureAt(ledger, where, NOW), 0.5, 1e-9);
});

test("a partial persisted ledger does not throw", () => {
  const where = { typeID: 1, stationID: 10, regionID: 100 };
  for (const ledger of [{}, { stations: {} }, { regions: {} }]) {
    assert.equal(model.pressureAt(ledger, where, NOW), 0);
    assert.ok(model.pressureAt(model.recordSale(ledger, { ...where, value: 1e9, atMs: NOW }), where, NOW) > 0);
  }
});
