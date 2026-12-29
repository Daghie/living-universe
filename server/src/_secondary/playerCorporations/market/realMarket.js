"use strict";

// The real market, read the way a player reads it ("Corp on the real
// market", phase A). The order book and price history come from eve.js's market
// daemon (GetOrders, GetHistory); which bids a seller can reach comes from
// eve.js's marketTopology.isBidOrderInRange. Player buy orders are left out of
// every bid read: a corp does not sell into them (owner rule 23 Dec 2026,
// ../../marketProxyAddOns). Sell orders are read alike, whoever placed them.
//
// createRealMarket(deps) -> {
//   bidsFor(typeID, stationID) -> Promise<[{ orderID, price, quantity, stationID, solarSystemID }] | null>
//       reachable bids, best first; null when the daemon did not answer
//   historyLow(typeID) -> Promise<number | null>   30-day average of the daily low
//   averageSeen(typeID) -> number | null
//       the last 30-day average price read (sync); unknown or stale ones are
//       read in the background for a later call. No catalog fallback.
//   averageRead(typeID) -> boolean
//       whether the daemon has answered for the type's history: after true, a
//       null averageSeen means it has none, not that it is not read yet (the
//       member wallet cap waits for it, playerCorpWalletCap)
//   unitValue(typeID, stationID, quantity = 1) -> Promise<{ price, source } | null>
//       the average unit price of selling `quantity` into the reachable bids,
//       best first (what the book does not cover at the 30-day average, else the
//       catalog price, never above the lowest bid taken), and
//       never above BID_CAP_MULTIPLE times that price; with no bid, the
//       30-day average, else the catalog price
//   lowestSell(typeID, regionID) -> Promise<number | null>   cheapest sell order in the region
//   estimate(typeID) -> number                     last value seen (sync, for planning)
//   bidValue(typeID, stationIDs) -> number | null
//       the best bid seen for the type from any of those stations within the
//       last 24 h (BID_SEEN_MS), else null; no history or catalog fallback:
//       null means no buyer was seen within reach of those stations
//   bidBook(typeID, stationIDs) -> { bids: [{ price, quantity, minVolume }], holdBelow: number | null } | null
//       the bids seen from any of those stations within the last 24 h, merged
//       (an order reachable from two stations once), best first, with the
//       30-day hold line learnBids remembered (null when not yet known: the
//       trader reads it on every quote, so a caller must not guess it); null
//       when no bid was seen. A read with no bid clears the station's book
//       V-6: with the corp's pressure book (deps.pressure) each station's
//       bids are moved down by the corp's own sales since they were read
//       (the model's bid now), so a sale updates the cached bid at once
//   learnBids(typeIDs, stationIDs, maxCalls, { active }?) -> Promise<number>
//       reads bids (bidsFor) at each station for types whose bid there is
//       unknown or older than BID_STALE_MS (the `active` types, those the
//       corp holds for sale or is building: read first, in the order given,
//       when older than BID_ACTIVE_MS), at most maxCalls daemon calls,
//       and warms the type's 30-day hold line when it is missing or the bids
//       were just read; every daemon call, a history read included, counts
//       against maxCalls; returns the calls made. V-8: `holdFor` types (bid
//       for in another seen region) warm their hold line even with no bid at
//       those stations
//   bidsAt(typeID, stationID) -> [{ orderID, price, quantity, minVolume }] | null
//       one station's bids as last read (not moved), within BID_SEEN_MS (V-8)
//   holdLine(typeID) -> number | null   the hold line learnBids remembered (V-8)
//   regionBids(typeID, regionID) -> Promise<[{ orderID, price, quantity, stationID, solarSystemID }] | null>
//       the region-range bids in the region, best first; null when the daemon did not answer.
//       A station, system or jump range bid is left out: a sale run sells at the
//       region's closest station, which such a bid may not reach (bidsFor there
//       would not see it), so it must not make the region "pay".
//   askFor(typeID, stationID) -> Promise<number | null>
//       the lowest sell order in the station's region; null when none or no answer
//   buyPrice(typeID, stationID) -> Promise<{ price, source: "market"|"history"|"catalog" } | null>
//       what buying one costs: the lowest ask, else the 30-day average, else the catalog price
// }

const HISTORY_DAYS = 30;
const CACHE_MS = 10 * 60 * 1000;
// A bid prices the buyback at most this many times the 30-day average: one
// player's bid far above the market (any volume) cannot set what the corp
// pays out (#485 review H3).
const BID_CAP_MULTIPLE = 2;
// A bid counts as a buyer for a day; bids are read again after 6 h.
const BID_SEEN_MS = 24 * 60 * 60 * 1000;
const BID_STALE_MS = 6 * 60 * 60 * 1000;
// At most this many station-and-type reads are remembered in each of bidsSeen
// and bidsTried, the oldest dropped first (a day's TTL alone does not bound
// them: a corp with many sale stations and products would keep them all).
const MAX_BID_READS = 10_000;
// The range value of a region-range order (eve.js marketTopology RANGE_REGION).
const RANGE_REGION = 32767;
// A type the corp holds for sale or is building is read again after an hour (V-6).
const BID_ACTIVE_MS = 60 * 60 * 1000;

const { isPlayerBid } = require("../../marketProxyAddOns");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createRealMarket(deps = {}) {
  const { marketDaemon, topology, getStationByID } = deps;
  for (const [name, value] of Object.entries({ marketDaemon, topology, getStationByID })) {
    if (!value) throw new TypeError(`createRealMarket requires ${name}`);
  }
  const catalogPrice = typeof deps.catalogPrice === "function" ? deps.catalogPrice : () => 0;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // V-6, optional: the corp's own pressure (lib/market/pressureBook).
  const pressure = deps.pressure && typeof deps.pressure.observe === "function" ? deps.pressure : null;
  const history = new Map();
  const estimates = new Map();
  // Bids are per station (which bids a seller reaches depends on where it sells).
  const bidsSeen = new Map(); // `${stationID}:${typeID}` -> { atMs, price, priceAtMs, bids }: the bids of the last read (atMs), best first; price: the best bid seen (priceAtMs)
  const holdLines = new Map(); // typeID -> the 30-day low learnBids last read (0 when none)
  const bidsTried = new Map(); // `${stationID}:${typeID}` -> atMs of the last read that got an answer
  const bidKey = (stationID, typeID) => `${toPositiveInt(stationID, 0)}:${toPositiveInt(typeID, 0)}`;
  const asks = new Map(); // `${regionID}:${typeID}` -> { atMs, price }
  const maxBidReads = toPositiveInt(deps.maxBidReads, MAX_BID_READS);
  const regionRange = Number.isFinite(Number(topology.RANGE_REGION)) ? Number(topology.RANGE_REGION) : RANGE_REGION;
  const averagesSeen = new Map(); // typeID -> { atMs, price | null }: the last 30-day average read
  const averagesAsked = new Set(); // typeIDs whose history is being read for averageSeen

  function daemon() {
    return typeof marketDaemon === "function" ? marketDaemon() : marketDaemon;
  }

  async function call(method, params) {
    try {
      return await daemon().call(method, params);
    } catch (error) {
      if (log) log.warn(`[market] ${method} failed: ${error.message}`);
      return null;
    }
  }

  async function bidsFor(typeID, stationID) {
    const station = getStationByID(toPositiveInt(stationID, 0));
    const regionID = toPositiveInt(station && station.regionID, 0);
    const systemID = toPositiveInt(station && station.solarSystemID, 0);
    if (!regionID || !systemID) return null;
    const book = await call("GetOrders", { region_id: regionID, type_id: toPositiveInt(typeID, 0) });
    if (!book || !Array.isArray(book.buys)) return null;
    const bids = book.buys
      .filter((row) => !isPlayerBid(row) && Number(row.price) > 0 && toPositiveInt(row.vol_remaining, 0) > 0 &&
        topology.isBidOrderInRange(row, toPositiveInt(stationID, 0), systemID))
      .map((row) => ({
        orderID: String(row.order_id),
        price: Number(row.price),
        quantity: toPositiveInt(row.vol_remaining, 0),
        minVolume: toPositiveInt(row.min_volume, 1),
        stationID: toPositiveInt(row.station_id, 0),
        solarSystemID: toPositiveInt(row.solar_system_id, 0),
      }))
      .sort((a, b) => b.price - a.price);
    const key = bidKey(stationID, typeID);
    remember(bidsTried, key, now());
    if (bids.length) {
      estimates.set(toPositiveInt(typeID, 0), bids[0].price);
      // V-6: the anchor behind the top bid, from the corp's own pressure now (the time it is seen).
      if (pressure) pressure.observe({ typeID: toPositiveInt(typeID, 0), stationID: toPositiveInt(stationID, 0), regionID }, bids[0].price);
      const seen = bidsSeen.get(key);
      // The book is always the latest read. The best price seen (bidValue): a
      // lower one replaces it only once the old one is stale.
      const keep = seen && bids[0].price < seen.price && now() - seen.priceAtMs < BID_STALE_MS;
      remember(bidsSeen, key, {
        atMs: now(),
        price: keep ? seen.price : bids[0].price,
        priceAtMs: keep ? seen.priceAtMs : now(),
        bids: bids.map((bid) => ({ orderID: bid.orderID, price: bid.price, quantity: bid.quantity, minVolume: bid.minVolume })),
      });
    } else {
      // An answered read with no bid: nothing is seen there now.
      bidsSeen.delete(key);
    }
    return bids;
  }

  // Insertion order is age: a read set again moves to the end, and the
  // oldest go first past MAX_BID_READS.
  function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxBidReads) map.delete(map.keys().next().value);
  }

  // Reads older than any lookup uses: a seen bid past BID_SEEN_MS, a try past
  // BID_STALE_MS (the oldest are first, so the walk stops at the first fresh one).
  function prune() {
    for (const [key, seen] of bidsSeen) {
      if (now() - seen.atMs < BID_SEEN_MS) break;
      bidsSeen.delete(key);
    }
    for (const [key, atMs] of bidsTried) {
      if (now() - atMs < BID_STALE_MS) break;
      bidsTried.delete(key);
    }
  }

  // The region-range bids of a type in a region, best first, whatever
  // station they are at (the price board reads seen regions). null: no answer.
  async function regionBids(typeID, regionID) {
    const region = toPositiveInt(regionID, 0);
    if (!region) return null;
    const book = await call("GetOrders", { region_id: region, type_id: toPositiveInt(typeID, 0) });
    if (!book || !Array.isArray(book.buys)) return null;
    return book.buys
      .filter((row) => !isPlayerBid(row) && Number(row.price) > 0 && toPositiveInt(row.vol_remaining, 0) > 0 &&
        Number(row.range_value ?? row.range ?? 0) === regionRange)
      .map((row) => ({
        orderID: String(row.order_id),
        price: Number(row.price),
        quantity: toPositiveInt(row.vol_remaining, 0),
        stationID: toPositiveInt(row.station_id, 0),
        solarSystemID: toPositiveInt(row.solar_system_id, 0),
      }))
      .sort((a, b) => b.price - a.price);
  }

  function bidValue(typeID, stationIDs = []) {
    let best = null;
    for (const stationID of stationIDs || []) {
      const seen = bidsSeen.get(bidKey(stationID, typeID));
      if (seen && now() - seen.priceAtMs < BID_SEEN_MS && (best === null || seen.price > best)) best = seen.price;
    }
    return best;
  }

  // V-6: a station's cached book as the corp's own sales since the read have
  // moved it (every bid by the same share as the top one); as read without a book.
  function movedBids(typeID, stationID, bids) {
    if (!pressure || !bids.length) return bids;
    const station = getStationByID(toPositiveInt(stationID, 0));
    const where = { typeID: toPositiveInt(typeID, 0), stationID: toPositiveInt(stationID, 0), regionID: toPositiveInt(station && station.regionID, 0) };
    const top = bids[0].price;
    const share = top > 0 ? pressure.current(where, top) / top : 1;
    return share > 0 && share < 1 ? bids.map((bid) => ({ ...bid, price: bid.price * share })) : bids;
  }

  function bidBook(typeID, stationIDs = []) {
    const byOrder = new Map();
    for (const stationID of stationIDs || []) {
      const seen = bidsSeen.get(bidKey(stationID, typeID));
      if (!seen || now() - seen.atMs >= BID_SEEN_MS) continue;
      for (const bid of movedBids(typeID, stationID, seen.bids)) if (!byOrder.has(bid.orderID)) byOrder.set(bid.orderID, bid);
    }
    if (!byOrder.size) return null;
    const bids = [...byOrder.values()].sort((a, b) => b.price - a.price)
      .map((bid) => ({ price: bid.price, quantity: bid.quantity, minVolume: bid.minVolume }));
    const hold = holdLines.get(toPositiveInt(typeID, 0));
    return { bids, holdBelow: hold === undefined ? null : hold };
  }

  // V-8: one station's bids as last read (not moved by the corp's sales
  // since: the pressure book does that from the top bid), best first, or null
  // when none was seen there within BID_SEEN_MS.
  function bidsAt(typeID, stationID) {
    const seen = bidsSeen.get(bidKey(stationID, typeID));
    if (!seen || now() - seen.atMs >= BID_SEEN_MS || !seen.bids.length) return null;
    return seen.bids.map((bid) => ({ ...bid }));
  }

  // V-8: the 30-day hold line learnBids remembered, or null when not known yet.
  function holdLine(typeID) {
    const hold = holdLines.get(toPositiveInt(typeID, 0));
    return hold === undefined ? null : hold;
  }

  async function learnBids(typeIDs, stationIDs, maxCalls = 20, { active = [], holdFor = [] } = {}) {
    let calls = 0;
    prune();
    // Only stations bidsFor can place: one it cannot would spend the budget on no call.
    const stations = [...new Set((stationIDs || []).map((id) => toPositiveInt(id, 0)).filter((id) => {
      const station = id ? getStationByID(id) : null;
      return toPositiveInt(station && station.regionID, 0) && toPositiveInt(station && station.solarSystemID, 0);
    }))];
    // V-6: the types the corp deals in (held for sale or being built) are read
    // first, in the order given (most valuable first), and again after an hour.
    const dealing = new Set((active || []).map((id) => toPositiveInt(id, 0)).filter((id) => id > 0));
    const fresh = (atMs, id) => atMs !== undefined && now() - atMs < (dealing.has(id) ? BID_ACTIVE_MS : BID_STALE_MS);
    // V-8: types bid for in another seen region want their hold line too.
    const elsewhere = new Set((holdFor || []).map((id) => toPositiveInt(id, 0)).filter((id) => id > 0));
    for (const raw of new Set([...dealing, ...(typeIDs || [])])) {
      const id = toPositiveInt(raw, 0);
      if (!id) continue;
      let read = false;
      for (const stationID of stations) {
        // Every answered read is a try (a bid seen there included).
        if (fresh(bidsTried.get(bidKey(stationID, id)), id)) continue;
        if (calls >= maxCalls) return calls;
        calls += 1;
        // No answer: the daemon is down or failing; stop here rather than
        // spend the pass's calls on it (as the price board does). Read next pass.
        if (!(await bidsFor(id, stationID))) return calls;
        read = true;
      }
      // The hold line the trader will enforce, remembered for the sync lookup:
      // read again with fresh bids, else only when still missing.
      if ((elsewhere.has(id) || stations.some((stationID) => bidsSeen.has(bidKey(stationID, id)))) && (read || !holdLines.has(id))) {
        if (calls >= maxCalls) return calls;
        calls += 1;
        const rows = await historyRows(id);
        if (rows) holdLines.set(id, (await historyLow(id)) || 0);
      }
    }
    return calls;
  }

  async function historyRows(typeID) {
    const id = toPositiveInt(typeID, 0);
    const cached = history.get(id);
    if (cached && now() - cached.atMs < CACHE_MS) return cached.rows;
    const answer = await call("GetHistory", { type_id: id });
    if (!answer || !Array.isArray(answer.rows)) return null;
    const rows = [...answer.rows].sort((a, b) => String(a.day).localeCompare(String(b.day))).slice(-HISTORY_DAYS);
    history.set(id, { atMs: now(), rows });
    return rows;
  }

  async function historyLow(typeID) {
    const rows = await historyRows(typeID);
    const lows = (rows || []).map((row) => Number(row.low_price)).filter((value) => value > 0);
    return lows.length ? lows.reduce((sum, value) => sum + value, 0) / lows.length : null;
  }

  async function historyAverage(typeID) {
    const rows = await historyRows(typeID);
    const averages = (rows || []).map((row) => Number(row.avg_price)).filter((value) => value > 0);
    const average = averages.length ? averages.reduce((sum, value) => sum + value, 0) / averages.length : null;
    // Only an answer is remembered: a daemon that did not answer leaves the last one.
    if (rows) averagesSeen.set(toPositiveInt(typeID, 0), { atMs: now(), price: average });
    return average;
  }

  // The last 30-day average known for a type (sync, for planning), or null
  // when none is known yet or the type has no history; one unknown or older
  // than CACHE_MS is read again in the background for a later call.
  function averageSeen(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id) return null;
    const seen = averagesSeen.get(id);
    if ((!seen || now() - seen.atMs >= CACHE_MS) && !averagesAsked.has(id)) {
      averagesAsked.add(id);
      const askedAt = now();
      Promise.resolve().then(() => historyAverage(id)).catch((error) => {
        if (log) log.warn(`[market] history of type ${id} unreadable: ${error.message}`);
      }).finally(() => {
        averagesAsked.delete(id);
        // No answer (the daemon down): the last average stays, and the type
        // is not asked again before CACHE_MS (no read on every call).
        const after = averagesSeen.get(id);
        if (!after || after.atMs < askedAt) {
          averagesSeen.set(id, { atMs: askedAt, price: after ? after.price : null, unanswered: !after || after.unanswered === true });
        }
      });
    }
    return seen && seen.price > 0 ? seen.price : null;
  }

  function averageRead(typeID) {
    const seen = averagesSeen.get(toPositiveInt(typeID, 0));
    return Boolean(seen) && seen.unanswered !== true;
  }

  // With no order to go by: the 30-day average, else the catalog price.
  async function fallbackValue(id) {
    const average = await historyAverage(id);
    if (average) return { price: average, source: "history" };
    const fallback = Number(catalogPrice(id)) || 0;
    return fallback > 0 ? { price: fallback, source: "catalog" } : null;
  }

  // The lowest sell order of a type in a region (PI phase 2: the virtual
  // Command Center's price), or null when there is none or no answer.
  async function lowestSell(typeID, regionID) {
    const region = toPositiveInt(regionID, 0);
    if (!region) return null;
    const book = await call("GetOrders", { region_id: region, type_id: toPositiveInt(typeID, 0) });
    if (!book || !Array.isArray(book.sells)) return null;
    const prices = book.sells
      .filter((row) => Number(row.price) > 0 && toPositiveInt(row.vol_remaining, 0) > 0)
      .map((row) => Number(row.price));
    return prices.length ? Math.min(...prices) : null;
  }

  // Walks the book over the whole quantity, as a trader's sale would
  // (trader.quote): a 1-unit bid prices one unit, not a 20,000-unit window.
  async function unitValue(typeID, stationID, quantity = 1, { showFallback = false } = {}) {
    const id = toPositiveInt(typeID, 0);
    const bids = await bidsFor(id, stationID);
    if (!bids || !bids.length) return fallbackValue(id);
    const wanted = toPositiveInt(quantity, 1);
    let left = wanted;
    let value = 0;
    let lowest = 0;
    for (const bid of bids) {
      if (!(left > 0)) break;
      if (left < bid.minVolume) continue;
      const take = Math.min(left, bid.quantity);
      left -= take;
      value += take * bid.price;
      lowest = bid.price;
    }
    if (left === wanted) return fallbackValue(id);
    // The market's own price: the 30-day average, else the catalog price (an
    // untraded ore, a fresh world). With neither, only the units the bids
    // take are worth anything: no bid alone prices the rest.
    const average = await historyAverage(id);
    const reference = average || Number(catalogPrice(id)) || 0;
    // What the bids do not cover: the reference, never above the lowest bid taken.
    if (left > 0 && reference > 0) value += left * Math.min(reference, lowest);
    let price = value / wanted;
    if (reference > 0 && price > reference * BID_CAP_MULTIPLE) price = reference * BID_CAP_MULTIPLE;
    const fallback = showFallback && left > 0 && reference > 0
      ? { covered: left, source: average ? "history" : "catalog" } : undefined;
    // Existing consumers receive their original compact quote.
    return { price, source: "bid", ...(fallback ? { fallback } : {}) };
  }

  async function askFor(typeID, stationID) {
    const station = getStationByID(toPositiveInt(stationID, 0));
    const regionID = toPositiveInt(station && station.regionID, 0);
    if (!regionID) return null;
    const id = toPositiveInt(typeID, 0);
    const key = `${regionID}:${id}`;
    const cached = asks.get(key);
    if (cached && now() - cached.atMs < CACHE_MS) return cached.price;
    const book = await call("GetOrders", { region_id: regionID, type_id: id });
    if (!book || !Array.isArray(book.sells)) return null;
    let price = null;
    for (const row of book.sells) {
      const value = Number(row.price);
      if (value > 0 && toPositiveInt(row.vol_remaining, 0) > 0 && (price === null || value < price)) price = value;
    }
    asks.set(key, { atMs: now(), price });
    return price;
  }

  async function buyPrice(typeID, stationID) {
    const id = toPositiveInt(typeID, 0);
    const ask = await askFor(id, stationID);
    if (ask) return { price: ask, source: "market" };
    return fallbackValue(id);
  }

  function estimate(typeID) {
    const id = toPositiveInt(typeID, 0);
    return estimates.has(id) ? estimates.get(id) : Number(catalogPrice(id)) || 0;
  }

  return Object.freeze({ askFor, averageRead, averageSeen, bidBook, bidsAt, bidsFor, bidValue, buyPrice, estimate, holdLine, learnBids, historyLow, lowestSell, regionBids, unitValue });
}

module.exports = { BID_ACTIVE_MS, BID_CAP_MULTIPLE, BID_SEEN_MS, BID_STALE_MS, HISTORY_DAYS, createRealMarket };
