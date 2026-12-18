"use strict";

// Where a surplus line sells best (regional sales S-4, plan 4.3). NPC bids
// have region range, so a sale from any station of a region reaches its best
// bid. For one line the candidates are the region the goods already sit in
// (the trade path of today, P2-5: the trader sells from the office) and every
// region the corp has seen with a bid (lib/market/priceBoard). For each:
//
//   net per unit = bid x (1 - the pilot's sales tax) - haulCost
//   haulCost     = 2 x jumps x SALE_HAUL_ISK_PER_JUMP x unitVolume / cargo
//
// jumps are from the goods' office to the region's sale station, there and
// back: the closest station of that region by stargate jumps (shortest path,
// whatever the security). The home region costs no haul; its net is the
// hub quote's (0 when nobody buys there or the bid is under the hold line).
// The highest net wins; the home region wins every tie, and a region must net
// more than nothing. Out of a floor sale (urgent), a region whose bid is under the
// line's stop (lib/market/stance: holdBelow its gross part, the hold line when
// it counts; unitCost its net part, what a unit must net after tax and the
// haul) is no candidate.
//
// Pressure-aware (corp selling v2, V-6, deps.pressure): a region is weighed
// by its curve, not its top bid. Its next unit is the anchor (from the board's
// read, at the corp's own pressure when it was read) at the corp's own
// pressure at the sale station now, so a region the corp just sold into
// (70% of a sale spills over the whole region) loses to a fresh one. Only as
// many units go as sell before the next one is under the stop, and of a good
// of known unit cost none under the share of the anchor one run sells down to
// (stance passStop: a region the corp pressed under that is no candidate until
// it recovers); bidQuantity
// is cut to that, and the run carries no more. The price never counts for more
// than the bid as it stands, and a region is a candidate only when the run's
// order price (stance orderPrice) is at or under that bid, as saleRuns asks of
// each pilot at its own tax.
//
//   choose(corpID, { typeID, fromStationID, homeNet, holdBelow, unitCost?, urgent, resting? })
//       resting: regions that only rest (over the stop, under what one run
//       sells down to) count too: would the type ever be carried?
//       -> { home: true, net } |
//          { home: false, regionID, stationID, jumps, bid, gross, bidQuantity, net, haulCost, taxRate, unitVolume, anchor?, pressure? }
//       gross: the price net comes from, the region's next unit by its curve
//       bidQuantity: the units the region's best bid takes, as the board read
//       it, cut by the curve (0: not known); anchor and pressure: that curve,
//       the corp's own pressure at the sale station now
//   saleStation(fromStationID, regionID) -> { stationID, jumps } | null
//   haulCost(jumps, unitVolume, cargoM3) -> ISK per unit
//   unitNet(corpID, typeID, price, jumps) -> ISK per unit a run nets selling
//       at that bid that many jumps away: the bid less the corp's tax and the
//       haul, as choose weighs it; 0 for a type of unknown volume (never hauled)
//   markets(corpID, { typeID, fromStationID }) -> [{ regionID, stationID,
//       jumps, anchor, pressure, haulCost, quantity }] every other seen
//       region's curve, for sale jobs (V-8)
//   haulFor(corpID, typeID, jumps) -> ISK per unit there and back at the
//       corp's cargo, or null (volume unknown) (V-8)
//
// deps: { board: { best(corpID, typeID) -> [{ regionID, price, quantity }] },
// regionOf(stationID), systemOf(stationID), systemsWithin(systemID, radius)
// -> [{ systemID, jumps }], stationsInSystem(systemID) -> [stationID |
// { stationID }], volumeOf(typeID) -> m3 per unit, taxRate(corpID) -> the
// pilot's sales tax (default SALE_TAX_RATE), cargoM3(corpID) -> the cargo a
// sale run would carry (default SALE_ROUTE_CARGO_M3); both read at most every
// CARGO_CACHE_MS; now, log, haulIskPerJump, maxJumps, runJumps(corpID) -> the
// farthest a sale run of this corp flies, in jumps (the market stance, V-9:
// lib/market/stance runJumpsOf); a region's sale station beyond it is no
// candidate, for choose() and markets() alike }.

const model = require("./pressureModel");
const { clears, lowestBid, orderPrice, passStop } = require("./stance");

const SALE_HAUL_ISK_PER_JUMP = 50_000;
// The farthest sale station looked at, in jumps from the goods.
const SALE_MAX_JUMPS = 30;
// The sales tax of a pilot without Accounting, when none is known.
const SALE_TAX_RATE = 0.08;
// The cargo a run carries, when nobody's is known: an industrial's hold.
const SALE_ROUTE_CARGO_M3 = 5_000;
const CARGO_CACHE_MS = 10 * 60 * 1000;

const toId = (value) => Math.trunc(Number(value)) || 0;

function haulCost(jumps, unitVolume, cargoM3, perJump = SALE_HAUL_ISK_PER_JUMP) {
  const cargo = Number(cargoM3) > 0 ? Number(cargoM3) : SALE_ROUTE_CARGO_M3;
  return (2 * Math.max(0, Number(jumps) || 0) * perJump * Math.max(0, Number(unitVolume) || 0)) / cargo;
}

function createSaleRoute(deps = {}) {
  const { board, regionOf, systemOf, systemsWithin, stationsInSystem, volumeOf } = deps;
  if (!board || typeof board.best !== "function") throw new TypeError("createSaleRoute requires board");
  for (const [name, value] of Object.entries({ regionOf, systemOf, systemsWithin, stationsInSystem, volumeOf })) {
    if (typeof value !== "function") throw new TypeError(`createSaleRoute requires ${name}`);
  }
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const perJump = Number(deps.haulIskPerJump) > 0 ? Number(deps.haulIskPerJump) : SALE_HAUL_ISK_PER_JUMP;
  const maxJumps = toId(deps.maxJumps) > 0 ? toId(deps.maxJumps) : SALE_MAX_JUMPS;
  const pressure = deps.pressure && typeof deps.pressure.observe === "function" && typeof deps.pressure.pressureAt === "function" ? deps.pressure : null;
  // V-9: how far this corp's sale runs fly (no limit but maxJumps without it).
  const reachOf = (corpID) => {
    if (typeof deps.runJumps !== "function") return maxJumps;
    try {
      const jumps = Number(deps.runJumps(corpID));
      return Number.isFinite(jumps) && jumps >= 0 ? jumps : maxJumps;
    } catch (_) {
      return maxJumps;
    }
  };
  const safeId = (fn, value) => {
    try {
      return toId(fn(value));
    } catch (_) {
      return 0;
    }
  };
  // The corp's terms, read at most every CARGO_CACHE_MS (both may read every
  // member): { taxRate, cargo }.
  const termsCache = new Map(); // corpID -> { atMs, taxRate, cargo }
  function termsOf(corpID) {
    const cached = termsCache.get(corpID);
    if (cached && now() - cached.atMs < CARGO_CACHE_MS) return cached;
    let taxRate = SALE_TAX_RATE;
    if (typeof deps.taxRate === "function") {
      try {
        const rate = deps.taxRate(corpID);
        if (rate !== undefined && rate !== null && Number.isFinite(Number(rate))) taxRate = Math.max(0, Math.min(1, Number(rate)));
      } catch (_) {
        taxRate = SALE_TAX_RATE;
      }
    }
    let cargo = 0;
    if (typeof deps.cargoM3 === "function") {
      try {
        cargo = Number(deps.cargoM3(corpID)) || 0;
      } catch (error) {
        if (log) log.warn(`[saleRoute] corp=${corpID} cargo unreadable: ${error.message}`);
      }
    }
    const terms = { atMs: now(), taxRate, cargo: cargo > 0 ? cargo : SALE_ROUTE_CARGO_M3 };
    if (termsCache.size > 200) termsCache.clear();
    termsCache.set(corpID, terms);
    return terms;
  }

  // fromSystemID -> Map<regionID, { stationID, jumps }>: the closest station
  // of each region within maxJumps (ties: the lower stationID). The map never
  // changes, so it is kept (an empty walk is asked again).
  const nearCache = new Map();
  function regionsNear(fromStationID) {
    const fromSystem = safeId(systemOf, fromStationID);
    if (!fromSystem) return new Map();
    if (nearCache.has(fromSystem)) return nearCache.get(fromSystem);
    const found = new Map();
    const home = safeId(regionOf, fromStationID);
    if (home) found.set(home, { stationID: toId(fromStationID), jumps: 0 });
    let ring = [];
    try {
      ring = (systemsWithin(fromSystem, maxJumps) || [])
        .map((entry) => ({ systemID: toId(entry && entry.systemID), jumps: Number(entry && entry.jumps) }))
        .filter((entry) => entry.systemID && entry.systemID !== fromSystem && Number.isFinite(entry.jumps) && entry.jumps <= maxJumps);
    } catch (error) {
      if (log) log.warn(`[saleRoute] systems near ${fromSystem} unreadable: ${error.message}`);
      return found;
    }
    ring.sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
    for (const entry of ring) {
      let stations = [];
      try {
        stations = (stationsInSystem(entry.systemID) || [])
          .map((station) => toId(station && typeof station === "object" ? station.stationID : station)).filter((id) => id > 0)
          .sort((a, b) => a - b);
      } catch (_) {
        stations = [];
      }
      for (const stationID of stations) {
        const regionID = safeId(regionOf, stationID);
        if (!regionID || found.has(regionID)) continue;
        found.set(regionID, { stationID, jumps: entry.jumps });
      }
    }
    if (found.size > (home ? 1 : 0)) {
      if (nearCache.size > 200) nearCache.clear();
      nearCache.set(fromSystem, found);
    }
    return found;
  }

  function saleStation(fromStationID, regionID) {
    const entry = regionsNear(fromStationID).get(toId(regionID));
    return entry ? { ...entry } : null;
  }

  function choose(corporationID, request = {}) {
    const corpID = toId(corporationID);
    const typeID = toId(request.typeID);
    const fromStationID = toId(request.fromStationID);
    const homeNet = Math.max(0, Number(request.homeNet) || 0);
    const stay = { home: true, net: homeNet };
    if (!corpID || !typeID || !fromStationID) return stay;
    const homeRegion = safeId(regionOf, fromStationID);
    let bids = [];
    try {
      bids = (board.best(corpID, typeID) || []).filter((bid) => toId(bid && bid.regionID) && toId(bid.regionID) !== homeRegion && Number(bid.price) > 0);
    } catch (error) {
      if (log) log.warn(`[saleRoute] corp=${corpID} board unreadable: ${error.message}`);
      return stay;
    }
    if (!bids.length) return stay;
    let unitVolume = 0;
    try {
      unitVolume = Number(volumeOf(typeID)) || 0;
    } catch (_) {
      unitVolume = 0;
    }
    // A type of unknown volume is never hauled: its cost cannot be told.
    if (!(unitVolume > 0)) return stay;
    const { taxRate, cargo } = termsOf(corpID);
    const stop = { gross: request.urgent ? 0 : Math.max(0, Number(request.holdBelow) || 0), net: Math.max(0, Number(request.unitCost) || 0) };
    const reach = reachOf(corpID);
    let best = stay;
    for (const bid of bids) {
      const station = saleStation(fromStationID, bid.regionID);
      if (!station || station.jumps > reach) continue;
      const cost = haulCost(station.jumps, unitVolume, cargo, perJump);
      const regionID = toId(bid.regionID);
      // V-6: the region's next unit by the curve (its anchor from the bid as
      // read, the corp's own pressure at the sale station now), and how many
      // units sell before the next one nets under the stop after the haul.
      let price = Number(bid.price);
      let units = Infinity;
      let anchor = 0;
      let own = 0;
      if (pressure) {
        try {
          // The bid as the board read it (seenPrice; price is already moved by
          // the corp's sales since), so the anchor is the one observed then.
          const seen = Number(bid.seenPrice) > 0 ? Number(bid.seenPrice) : Number(bid.price);
          anchor = Number(pressure.observe({ typeID, stationID: toId(bid.stationID), regionID }, seen)) || 0;
          if (anchor > 0) {
            own = Number(pressure.pressureAt({ typeID, stationID: station.stationID, regionID })) || 0;
            price = Math.min(price, model.marginalPrice({ anchor, pressure: own }));
            const stopPrice = lowestBid(stop, { tax: taxRate, haul: cost });
            units = model.maxQuantityToPrice({ anchor, pressure: own, stopPrice: request.resting ? stopPrice : passStop(stop, stopPrice, anchor) });
          }
        } catch (error) {
          if (log) log.warn(`[saleRoute] corp=${corpID} pressure unreadable: ${error.message}`);
        }
      }
      if (!(units > 0)) continue;
      if (!clears(stop, { bid: price, tax: taxRate, haul: cost })) continue;
      const asked = orderPrice(stop, { bid: bid.price, homeNet, tax: taxRate });
      if (asked === null || asked > Number(bid.price)) continue;
      const net = price * (1 - taxRate) - cost;
      // Strictly more: the home region wins ties, then the better bid (board order).
      if (net > 0 && net > best.net) {
        const read = toId(bid.quantity) > 0 ? toId(bid.quantity) : 0;
        const bidQuantity = Number.isFinite(units) ? (read ? Math.min(read, units) : units) : read;
        best = {
          home: false, regionID, stationID: station.stationID, jumps: station.jumps,
          bid: Number(bid.price), gross: price, bidQuantity, net, haulCost: cost, taxRate, unitVolume, ...(anchor > 0 ? { anchor, pressure: own } : {}),
        };
      }
    }
    return best;
  }

  // Every seen region but the goods' own with a bid for the type, as a curve
  // to plan with (corp selling v2, V-8: sale jobs weigh the next unit in each):
  // [{ regionID, stationID, jumps, anchor, pressure, haulCost, quantity }]
  // anchor and pressure as choose() weighs them (without the pressure book:
  // the bid as the anchor, no pressure), haulCost per unit there and back,
  // quantity the best bid's volume as read (0: not known). A type of unknown
  // volume is never hauled: none.
  function markets(corporationID, request = {}) {
    const corpID = toId(corporationID);
    const typeID = toId(request.typeID);
    const fromStationID = toId(request.fromStationID);
    if (!corpID || !typeID || !fromStationID) return [];
    const homeRegion = safeId(regionOf, fromStationID);
    let bids = [];
    let unitVolume = 0;
    try {
      bids = (board.best(corpID, typeID) || []).filter((bid) => toId(bid && bid.regionID) && toId(bid.regionID) !== homeRegion && Number(bid.price) > 0);
      unitVolume = bids.length ? Number(volumeOf(typeID)) || 0 : 0;
    } catch (error) {
      if (log) log.warn(`[saleRoute] corp=${corpID} board unreadable: ${error.message}`);
      return [];
    }
    if (!(unitVolume > 0)) return [];
    const { cargo } = termsOf(corpID);
    const reach = reachOf(corpID);
    const out = [];
    for (const bid of bids) {
      const regionID = toId(bid.regionID);
      const station = saleStation(fromStationID, regionID);
      if (!station || station.jumps > reach) continue;
      const seen = Number(bid.seenPrice) > 0 ? Number(bid.seenPrice) : Number(bid.price);
      let anchor = seen;
      let own = 0;
      if (pressure) {
        try {
          anchor = Number(pressure.observe({ typeID, stationID: toId(bid.stationID), regionID }, seen)) || 0;
          own = Number(pressure.pressureAt({ typeID, stationID: station.stationID, regionID })) || 0;
        } catch (error) {
          if (log) log.warn(`[saleRoute] corp=${corpID} pressure unreadable: ${error.message}`);
          continue;
        }
      }
      if (!(anchor > 0)) continue;
      out.push({
        regionID, stationID: station.stationID, jumps: station.jumps, anchor, pressure: own,
        haulCost: haulCost(station.jumps, unitVolume, cargo, perJump), quantity: toId(bid.quantity) > 0 ? toId(bid.quantity) : 0,
      });
    }
    return out;
  }

  // The haul per unit of a type over `jumps`, there and back, at the corp's
  // cargo, as markets() counts it (V-8: sale-job products carried from the HQ
  // to a trade hub away from it); null when the type's volume is not known.
  function haulFor(corporationID, typeID, jumps) {
    let unitVolume = 0;
    try {
      unitVolume = Number(volumeOf(toId(typeID))) || 0;
    } catch (_) {
      unitVolume = 0;
    }
    if (!(unitVolume > 0)) return null;
    return haulCost(jumps, unitVolume, termsOf(toId(corporationID)).cargo, perJump);
  }

  function unitNet(corporationID, typeID, price, jumps) {
    let unitVolume = 0;
    try {
      unitVolume = Number(volumeOf(toId(typeID))) || 0;
    } catch (_) {
      unitVolume = 0;
    }
    if (!(unitVolume > 0)) return 0;
    const { taxRate, cargo } = termsOf(toId(corporationID));
    return Number(price) * (1 - taxRate) - haulCost(jumps, unitVolume, cargo, perJump);
  }

  return Object.freeze({ choose, haulCost: (jumps, unitVolume, cargoM3) => haulCost(jumps, unitVolume, cargoM3, perJump), haulFor, markets, saleStation, unitNet });
}

module.exports = { CARGO_CACHE_MS, SALE_HAUL_ISK_PER_JUMP, SALE_MAX_JUMPS, SALE_ROUTE_CARGO_M3, SALE_TAX_RATE, createSaleRoute, haulCost };
