"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const pricing = require("../src/_secondary/factionMarkets/pricing");
const { skilledRates, skilledContext } = require("../src/_secondary/factionMarkets/fees");
const { REPRICE_INTERVAL_MS } = require("../src/_secondary/factionMarkets/policy");

// #255 owner Q10: a fully skilled trader's rates.
test("factions pay Broker Relations V and Accounting V rates with no standings", () => {
  const rates = skilledRates();
  assert.equal(Math.round(rates.broker * 10_000), 150, "3% less 5 x 0.3 points");
  assert.equal(Math.round(rates.tax * 10_000), 360, "8% less 5 x 11%");
  const context = skilledContext({ isStation: true, brokerCommissionRate: 0.03, limits: { acc: 0.08, cnt: 5 } });
  assert.equal(context.brokerCommissionRate, rates.broker);
  assert.equal(context.limits.acc, rates.tax);
  assert.equal(context.limits.cnt, 5);
  const structure = skilledContext({ isStation: true, structureMarketBrokerFeePercent: 1, brokerCommissionRate: 0.01, limits: {} });
  assert.equal(structure.brokerCommissionRate, 0.01, "a structure owner's broker rate stays theirs");
});

// #255 owner Q8: a sale must beat the local buy-back price after fees.
test("the minimum ask keeps at least the buy-back price after broker fee and tax", () => {
  const rates = skilledRates();
  const minimum = pricing.minimumAsk(100, rates);
  assert.ok(minimum * (1 - rates.broker - rates.tax) >= 100);
  assert.ok((minimum - 0.01) * (1 - rates.broker - rates.tax) < 100, "and is the lowest such cent");
  assert.equal(pricing.desiredAsk({ reference: 90, buyBack: 100, rates }), minimum, "a low reference never undercuts buy-back");
  assert.equal(pricing.desiredAsk({ reference: 200, buyBack: 100, rates }), 200);
});

test("buy-back is another seller's cheapest local ask, then regional, then the reference", () => {
  const own = order => order.owner_id === 1;
  const asks = [{ order_id: 1, owner_id: 1, station_id: 10, price: 5, vol_remaining: 9 },
    { order_id: 2, owner_id: 2, station_id: 20, price: 7, vol_remaining: 9 },
    { order_id: 3, source: "seed", station_id: 10, price: 9, vol_remaining: 9 },
    { order_id: 4, owner_id: 3, station_id: 10, price: 8, vol_remaining: 0 }];
  assert.deepEqual(pricing.buyBackPrice({ asks, stationID: 10, ownFaction: own, reference: 50 }), { price: 9, basis: "station-ask" },
    "the faction's own ask and an empty row never set its buy-back; seed asks count like any other (owner, seeds)");
  assert.deepEqual(pricing.buyBackPrice({ asks, stationID: 30, ownFaction: own, reference: 50 }), { price: 7, basis: "region-ask" });
  assert.deepEqual(pricing.buyBackPrice({ asks: [], stationID: 10, ownFaction: own, reference: 50 }), { price: 50, basis: "reference" });
});

// #255 owner Q5: at most daily, and only when the after-fee gain beats the relist fee.
test("repricing waits a day and needs a gain larger than the relist fee", () => {
  const rates = skilledRates();
  const base = { current: 100, minimum: 50, remaining: 1000, rates, lastPricedAtMs: 0 };
  assert.deepEqual(pricing.shouldReprice({ ...base, desired: 100, nowMs: 2 * REPRICE_INTERVAL_MS }).reprice, false);
  assert.equal(pricing.shouldReprice({ ...base, desired: 150, nowMs: REPRICE_INTERVAL_MS - 1 }).reason, "interval");
  assert.equal(pricing.shouldReprice({ ...base, desired: 101, nowMs: REPRICE_INTERVAL_MS }).reason, "fee",
    "a one-ISK move is worth less than a 1.5% relist fee");
  assert.equal(pricing.shouldReprice({ ...base, desired: 110, nowMs: REPRICE_INTERVAL_MS }).reason, "gain");
  assert.equal(pricing.shouldReprice({ ...base, current: 40, desired: 60, nowMs: REPRICE_INTERVAL_MS }).reason, "below-buyback",
    "owner Q5 also makes a buy-back correction wait a day and earn its fee");
});

test("small listings and repricing include the market's minimum broker fee", () => {
  const rates = skilledRates(), quantity = 1;
  const ask = pricing.desiredAsk({ reference: 10, buyBack: 10, rates, quantity });
  assert.ok(ask * quantity * (1 - rates.tax) - Math.max(100, ask * quantity * rates.broker) >= 10 * quantity);
  assert.ok((ask - 0.01) * (1 - rates.tax) - 100 < 10, "the next lower cent fails buy-back");
  assert.equal(pricing.shouldReprice({ current: 100, desired: 110, minimum: 50, remaining: 1,
    rates, lastPricedAtMs: 0, nowMs: REPRICE_INTERVAL_MS }).reprice, false,
  "a ten-ISK gain cannot pay a 100 ISK relist fee");
});

test("a price reduction is not an after-fee gain, and buy-back cannot bypass the daily fee gate", () => {
  const rates = skilledRates();
  const base = { current: 100, minimum: 50, remaining: 1000, rates, lastPricedAtMs: 0 };
  assert.equal(pricing.shouldReprice({ ...base, desired: 80, nowMs: REPRICE_INTERVAL_MS }).reprice, false,
    "owner Q5: taking less money is not a gain that pays for a new listing");
  assert.equal(pricing.shouldReprice({ ...base, minimum: 110, desired: 120, nowMs: 1 }).reprice, false,
    "owner Q5: the same order cannot be repriced twice within a day");
  assert.equal(pricing.shouldReprice({ ...base, minimum: 100.01, desired: 100.01, nowMs: REPRICE_INTERVAL_MS }).reprice, false,
    "a buy-back correction must still earn more than its new broker fee");
});

// #355: the pure helpers behind the price band and the broker-fee cap.
test("#355 the price band is twice the reference, and the fee cap is a share of spendable cash", () => {
  assert.equal(pricing.PRICE_BAND_MULTIPLIER, 2);
  assert.equal(pricing.aboveBand({ price: 20, reference: 10 }), false, "exactly 2x is inside");
  assert.equal(pricing.aboveBand({ price: 20.01, reference: 10 }), true);
  assert.equal(pricing.feeCapISK({ spendable: 10_000_000_000, percent: 1 }), 100_000_000);
  assert.equal(pricing.feeCapISK({ spendable: 1_000_000, percent: 0.1 }), 1_000);
});

test("#355 the largest listing within a fee cap honours the 100 ISK minimum fee", () => {
  const rates = skilledRates();
  const fee = (price, quantity) => Math.max(100, price * quantity * rates.broker);
  const quantity = pricing.maxQuantityWithinFee({ price: 10, quantity: 1e9, rates, capISK: 10_000 });
  assert.ok(fee(10, quantity) <= 10_000 && fee(10, quantity + 1) > 10_000, "the largest such whole quantity");
  assert.equal(pricing.maxQuantityWithinFee({ price: 10, quantity: 50, rates, capISK: 10_000 }), 50, "never grows a listing");
  assert.equal(pricing.maxQuantityWithinFee({ price: 10, quantity: 50, rates, capISK: 99.99 }), 0, "cap below the minimum fee");
  assert.equal(pricing.maxQuantityWithinFee({ price: 10, quantity: 50, rates, capISK: 100 }), 50);
});
