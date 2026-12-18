"use strict";

// #255 Phase 1 pricing. Pure functions; only an executable fill moves cash.
//
// Q8: a sale must beat the local buy-back price after fees: what the faction
// keeps from one unit (price less sales tax and broker fee) must be at least
// what it would pay to buy that unit back here. The ledger still reports the
// cash basis; this test only decides whether to list.
// Q5: reprice at most once per interval, and only when the after-fee gain
// beats the relist's broker fee.

const { REPRICE_INTERVAL_MS } = require("./policy");

const cents = value => Math.round(Number(value) * 100);

// The lowest ask that still clears the buy-back test, rounded up to a cent.
function minimumAsk(buyBack, rates, quantity = Infinity) {
  if (!(buyBack > 0)) throw Error("PRICING_BUYBACK_INVALID");
  const keep = 1 - rates.broker - rates.tax;
  if (!(keep > 0)) throw Error("PRICING_FEES_INVALID");
  const minimumBroker = Number.isFinite(quantity) && quantity > 0 ? 100 / quantity : 0;
  const price = Math.max(buyBack / keep, (buyBack + minimumBroker) / (1 - rates.tax));
  return Math.ceil(price * 100 - 1e-6) / 100;
}

// The local buy-back price: the cheapest ask another seller has at this
// station, else in the region, else the faction's reference (trade valuation
// or catalog anchor) when nobody offers the item at all.
function buyBackPrice({ asks = [], stationID, ownFaction = () => false, reference }) {
  const others = asks.filter(order => Number(order.price) > 0 && Number(order.vol_remaining) > 0 && !ownFaction(order));
  const cheapest = rows => rows.reduce((best, order) => Math.min(best, Number(order.price)), Infinity);
  const local = cheapest(others.filter(order => Number(order.station_id) === Number(stationID)));
  if (Number.isFinite(local)) return { price: local, basis: "station-ask" };
  const regional = cheapest(others);
  if (Number.isFinite(regional)) return { price: regional, basis: "region-ask" };
  return { price: reference, basis: "reference" };
}

// The ask to list at: the faction's reference, never below the buy-back test.
function desiredAsk({ reference, buyBack, rates, quantity }) {
  if (!(reference > 0)) throw Error("PRICING_REFERENCE_INVALID");
  return Math.max(Math.round(reference * 100) / 100, minimumAsk(buyBack, rates, quantity));
}

// Whether to relist an open ask at `desired`. The gain is the change in what
// the faction keeps on the remaining units; the cost is a new broker fee on
// the relisted value, including the market's 100 ISK minimum fee. Owner Q5
// applies to buy-back corrections too: at most daily, and only a positive gain.
function shouldReprice({ current, desired, minimum, remaining, rates, lastPricedAtMs, nowMs,
  intervalMs = REPRICE_INTERVAL_MS }) {
  if (cents(desired) === cents(current)) return { reprice: false, reason: "unchanged" };
  if (Number.isFinite(lastPricedAtMs) && nowMs - lastPricedAtMs < intervalMs) return { reprice: false, reason: "interval" };
  const gain = (desired - current) * remaining * (1 - rates.tax);
  const relistFee = Math.max(100, desired * remaining * rates.broker);
  return gain > relistFee ? { reprice: true, reason: current < minimum ? "below-buyback" : "gain", gain, relistFee }
    : { reprice: false, reason: "fee", gain, relistFee };
}

// #355 price band: a listing price may not go above twice the reference (the
// valuation band's upper edge). When the price Q8 forces (the lowest ask that
// still beats buy-back, with the market's 100 ISK minimum fee) is above it, the
// buy-back floor is an outlier and nothing is listed, so Q8 holds (never below
// buy-back) without paying a broker fee on an absurd price.
const PRICE_BAND_MULTIPLIER = 2;
const aboveBand = ({ price, reference }) => price > reference * PRICE_BAND_MULTIPLIER;

// #355 fee cap: one listing's broker fee, as a share of the faction's spendable cash.
const feeCapISK = ({ spendable, percent }) => Number(spendable) * Number(percent) / 100;

// The largest whole quantity, up to `quantity`, whose broker fee (with the
// market's 100 ISK minimum) stays within `capISK`; 0 when even the minimum fee
// is over the cap.
function maxQuantityWithinFee({ price, quantity, rates, capISK }) {
  if (!(capISK >= 100) || !(price > 0) || !(quantity > 0)) return 0;
  const fee = count => Math.max(100, price * count * rates.broker);
  let count = Math.min(Math.floor(quantity), Math.floor(capISK / (price * rates.broker)));
  while (count > 0 && fee(count) > capISK) count--;
  return Math.max(0, count);
}

// b24 hotfix: the lowest price a faction surplus ask may list or reprice at, from the region book already read:
// the best open NON-phantom bid (player, faction procurement incl. war-premium bids, the faction's own) x 1.02,
// rounded up to a cent. Below it a player could buy the ask and sell straight into that bid. Phantom bids
// (book rows with seed_source "phantom") are left out: they sit far below on purpose and must not push asks up;
// a surplus ask already stays above them (referenceFor's 0.8 x anchor floor). 0 when there is no such bid.
//
// Review (VERDICT-b24-surplus-bid-guard): a bid only counts when it is deep enough, i.e. its remaining value
// (vol_remaining x price) is at least max(BID_FLOOR_MIN_DEPTH_ISK, BID_FLOOR_MIN_DEPTH_SHARE x the ask's value).
// Otherwise one tiny bid could pump a region's ask to the 2 x band and, stepped up, force cancel+relist rounds that
// drain the daily broker budget. The exposure left: a surplus ask may sit under a smaller bid, so a player can
// resell at most that bid's own value (< 1M ISK, or 5% of the ask) into it. 1M matches phantomBidsFollowMinDepthIsk.
const BID_FLOOR_MULTIPLIER = 1.02;
const BID_FLOOR_MIN_DEPTH_ISK = 1_000_000;
const BID_FLOOR_MIN_DEPTH_SHARE = 0.05;
function bidFloor(buys, { askValueISK = 0 } = {}) {
  const minValue = Math.max(BID_FLOOR_MIN_DEPTH_ISK, BID_FLOOR_MIN_DEPTH_SHARE * Math.max(0, Number(askValueISK) || 0));
  let best = 0;
  for (const order of buys || []) {
    const price = Number(order?.price);
    if (String(order?.seed_source || "").toLowerCase() === "phantom" || String(order?.source || "").toLowerCase() === "phantom") continue;
    const volume = Number(order?.vol_remaining);
    if (price > best && volume > 0 && volume * price >= minValue) best = price;
  }
  return best > 0 ? Math.ceil(best * BID_FLOOR_MULTIPLIER * 100 - 1e-6) / 100 : 0;
}

module.exports = { minimumAsk, buyBackPrice, desiredAsk, shouldReprice, bidFloor, BID_FLOOR_MULTIPLIER,
  BID_FLOOR_MIN_DEPTH_ISK, BID_FLOOR_MIN_DEPTH_SHARE,
  PRICE_BAND_MULTIPLIER, aboveBand, feeCapISK, maxQuantityWithinFee };
