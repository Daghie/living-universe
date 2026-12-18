"use strict";

// Demand for a product the corp could build for sale (corp selling v2, V-8,
// plan 3.4): the units it can sell, one at a time, each into whichever market
// nets most for that unit now. A market is a sale station's bids (no haul) or
// a seen region (its sale station, less the haul there and back). Pure: no
// game, no clock.
//
//   createDemand({ markets, tax }) -> { take(units, stop?) -> { units, net, carried, low } }
//     markets: [{ price(sold) -> gross bid for the next unit once `sold` more
//       went there, cap: units the market takes at most (Infinity), haul: ISK
//       per unit, carried: the haul is the corp's own carrying of the goods
//       to a trade hub, so it belongs in their unit cost }]
//     tax: sales tax (0.05 = 5%)
//   take(units, stop) sells `units` more, best market first for each unit, and
//   returns how many found a buyer, what they net together, the haul of the
//   units sold at `carried` markets (carried), and the unit that sold lowest
//   as the stop sees it (low: { gross: its bid, net: what it nets after tax
//   and the haul, a carried market's haul left out, since the units' cost has
//   it }; Infinity each when none sold). It stops early (units under the count
//   asked) when no market takes another unit, or none at or above `stop`
//   (lib/market/stance stopParts; none given: any bid). Units already on
//   hand, claimed by other sale jobs or under way are taken first, so the
//   curve starts at their pressure.
//   allClear(low, stop) -> every unit of a take cleared the stop
//   curveMarket({ anchor, pressure, haul, cap, carried }) -> market on the pressure curve
//   flatMarket({ price, cap, haul }) -> market whose bid does not move (a bid
//     as read, with its volume)

const model = require("./pressureModel");
const { clears } = require("./stance");

// A unit count past this is taken in equal chunks priced by their first
// unit: thousands of units on hand stay cheap to walk.
const MAX_STEPS = 20_000;

function curveMarket({ anchor, pressure = 0, haul = 0, cap = Infinity, carried = false } = {}) {
  const a = Number(anchor) || 0;
  const p = Math.max(0, Number(pressure) || 0);
  return {
    price: (sold) => model.marginalPrice({ anchor: a, pressure: p, quantity: sold }),
    cap: Number(cap) > 0 ? Number(cap) : Infinity,
    haul: Math.max(0, Number(haul) || 0),
    carried: Boolean(carried),
  };
}

function flatMarket({ price, cap = Infinity, haul = 0 } = {}) {
  const value = Number(price) || 0;
  return { price: () => value, cap: Number(cap) > 0 ? Number(cap) : Infinity, haul: Math.max(0, Number(haul) || 0) };
}

const allClear = (low, stop) => low.gross >= stop.gross && low.net >= stop.net;

function createDemand({ markets = [], tax = 0 } = {}) {
  const rate = Math.min(1, Math.max(0, Number(tax) || 0));
  const keep = 1 - rate;
  const list = (markets || []).filter((market) => market && typeof market.price === "function");
  const sold = list.map(() => 0);

  // What the trader (or a run's pilot) pays on top of the goods' cost to sell there.
  const haulOf = (market) => (market.carried ? 0 : market.haul);

  // The market the next unit nets most in, and that net; null when none takes it.
  function next(stop) {
    let best = null;
    list.forEach((market, index) => {
      if (sold[index] >= market.cap) return;
      const bid = Number(market.price(sold[index])) || 0;
      if (!(bid > 0) || !clears(stop, { bid, tax: rate, haul: haulOf(market) })) return;
      const net = bid * keep - market.haul;
      if (!best || net > best.net) best = { index, net, bid };
    });
    return best;
  }

  function take(units, stop = null) {
    const count = Math.max(0, Math.trunc(Number(units) || 0));
    const step = Math.max(1, Math.ceil(count / MAX_STEPS));
    let net = 0;
    let carried = 0;
    let left = count;
    const low = { gross: Infinity, net: Infinity };
    while (left > 0) {
      const best = next(stop);
      if (!best) break;
      const market = list[best.index];
      const chunk = Math.min(left, step, market.cap - sold[best.index]);
      sold[best.index] += chunk;
      left -= chunk;
      net += chunk * best.net;
      low.gross = Math.min(low.gross, best.bid);
      low.net = Math.min(low.net, best.bid * keep - haulOf(market));
      if (market.carried) carried += chunk * market.haul;
    }
    return { units: count - left, net, carried, low };
  }

  return Object.freeze({ take });
}

// The markets a sale job's product meets (V-8), for saleJobs.markets:
//   stationMarkets({ typeID, hqStationID, stations, regionOf, bidsAt, curve,
//     jumpsBetween, haulFor, regionMarkets }) -> [{ anchor, pressure,
//     haulCost, quantity, carried? }]
// Each sale station's bids (bidsAt(typeID, stationID), best first; a bid with
// a minimum volume over 1 left out), anchored by curve(where, top bid) ->
// { anchor, pressure } | null (the bid itself, no pressure, without one; a
// top bid with a minimum volume over 1 scales the anchor down to the best one
// that sells). The products are built at the HQ: a sale station away from it
// pays the haul there and back (haulFor(typeID, jumpsBetween(hq, station)),
// carried: it joins the units' cost); one whose route or haul is not known is
// left out. Then regionMarkets(): the other seen regions, those of the sale
// stations left out.
function stationMarkets({ typeID, hqStationID, stations = [], regionOf, bidsAt, curve, jumpsBetween, haulFor, regionMarkets } = {}) {
  const markets = [];
  const homeRegions = new Set();
  for (const stationID of stations) {
    const regionID = regionOf(stationID);
    homeRegions.add(regionID);
    const book = bidsAt(typeID, stationID) || [];
    const bids = book.filter((bid) => (Number(bid.minVolume) || 1) <= 1);
    if (!bids.length) continue;
    let haulCost = 0;
    if (stationID !== hqStationID) {
      const jumps = jumpsBetween(hqStationID, stationID);
      const haul = jumps === null || jumps === undefined ? null : haulFor(typeID, jumps);
      if (haul === null || haul === undefined || !Number.isFinite(Number(haul))) continue;
      haulCost = Math.max(0, Number(haul));
    }
    const known = curve ? curve({ typeID, stationID, regionID }, book[0].price) : null;
    markets.push({
      anchor: known ? known.anchor * (bids[0].price / book[0].price) : bids[0].price,
      pressure: known ? known.pressure : 0,
      haulCost,
      quantity: bids.reduce((sum, bid) => sum + (Number(bid.quantity) || 0), 0),
      ...(haulCost > 0 ? { carried: true } : {}),
    });
  }
  for (const region of (regionMarkets ? regionMarkets() : []) || []) {
    if (!homeRegions.has(region.regionID)) markets.push(region);
  }
  return markets;
}

module.exports = { MAX_STEPS, allClear, createDemand, curveMarket, flatMarket, stationMarkets };
