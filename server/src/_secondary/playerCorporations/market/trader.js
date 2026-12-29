"use strict";

// The corp's trader ("Corp on the real market", phase A): one industrialist
// that sells corp stock into buy orders through raw's own sell window, the
// way a player director would. Spike on gridcheck, 2026-11-09: a stand-in
// session with the Trader role, take on the Industry division and take on
// the master wallet, docked at the HQ, sells a corp office stack with
// Handle_PlaceMultiSellOrder(useCorp, duration 0); raw fills the bids at or
// above the price, takes sales tax by the trader's Accounting, and pays the
// master wallet. Raw's own role editor does nothing for synthetic members,
// so the roles ride the session, as for industry jobs.
//
// Price rule: for each bid the trader can reach, the net is bid x (1 - sales
// tax). It sells down to the lowest bid at or above the sale's stop and holds
// below it. quote() takes the stop (lib/market/stance stopFor): a good of
// known unit cost stops at the cost times the stance's margin, net, whatever
// the 30-day average daily low is; anything else at that low (gross). Without
// a stop: the 30-day low, unless urgent, when it takes any bid.
//
// Step 11b: with a trade center the sale happens at that hub: quote() and
// sell() take its stationID (default: the HQ), the stand-in docks there, the
// stack is the hub office's and the quote is that station's market. A quote
// made at a given station answers it.
//
// Work queue phase 2 (P2-5): with the trader on the work queue the member
// who sells is the one the dispatcher chose, not traderOf: quote() takes its
// traderID (its sales tax), and sell() takes standAt, the station its
// stand-in session stands at (its base, or a work trip's stop), so it sells
// at the hub from where it is, within Marketing range, with no teleport.
// eve.js measures the range from the session's station and reads the order
// book of the session's region (P2-0 spike). Without standAt the session
// docks at the sale's station, as before. pickTrader / traderOf then remain
// only for the quotes shown in the window.
//
// Pressure-aware selling (corp selling v2, V-6): with the corp's pressure
// book (deps.pressure) a quote also takes only the units whose modelled
// marginal price stays at or above the stop (pressureModel maxQuantityToPrice
// from the top bid's anchor and the corp's own pressure there now): the daemon
// reprices every 15 minutes, so without the cap one pass could sell any
// quantity at the pre-sale bids. Nor does a pass sell a good of known unit cost
// under DEFAULT_STOP_SHARE of the anchor, however low the cost (stance
// passStop): the rest waits for a later pass. Such a type whose modelled price
// is under that share but over its stop rests: HELD with `resting` and restNet, what its next unit would net now
// (the home side of a sale run's gain), until the corp's own pressure decays.
// `pressed` is a modelled price at or under the stop. A bid over the stop that
// refuses the units for its minimum volume is HELD with minVolume, neither. HELD then also means "the top bid is under the
// stop" (atCost: the unit cost, not the hold line, set it).
//
// createTrader(deps) -> {
//   traderOf(corpID) -> member | null
//   quote({ corporationID, typeID, quantity, urgent, stationID?, traderID?, stop? }) -> Promise<
//     { ok: true, price, quantity, value, taxRate, traderID, anchor?, pressure?, bestPrice?, capped?, capUnits? } |
//     { ok: false, reason: "NO_TRADER"|"NO_HQ"|"MARKET_DOWN"|"NO_BUYER"|"HELD", bestNet?, holdBelow?, atCost?, pressed?, resting?, restNet?, minVolume? }>
//   sell({ corporationID, traderID, itemID, typeID, quantity, price, flagID, stationID?, standAt? }) -> Promise<
//     { success: true, data: { answered: boolean } } | { success: false, errorMsg }>
// }

const { sellToNpcBidsOnly } = require("../../marketProxyAddOns");
const model = require("./pressureModel");
const { DEFAULT_STOP_SHARE, passStop, stopNet, stopParts } = require("./stance");

const MASTER_WALLET_KEY = 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function createTrader(deps = {}) {
  const { realMarket, standIn, marketProxy, taxRateFor, pickTrader, getCorporationRecord, traderRole } = deps;
  for (const [name, value] of Object.entries({ realMarket, standIn, marketProxy, taxRateFor, pickTrader, getCorporationRecord })) {
    if (!value) throw new TypeError(`createTrader requires ${name}`);
  }
  if (typeof traderRole !== "bigint") throw new TypeError("createTrader requires traderRole (BigInt)");
  const errorText = typeof deps.errorText === "function" ? deps.errorText : (error) => error.message;
  const log = deps.log || null;
  // sellFlagsOf(corporationID) -> the item flags of the corp's sell divisions (see sell()); [] when unknown.
  const sellFlagsOf = (corporationID) => {
    try {
      return typeof deps.sellFlagsOf === "function" ? (deps.sellFlagsOf(corporationID) || []).map((flag) => toPositiveInt(flag, 0)).filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  };
  // V-6, optional: the corp's own pressure (lib/market/pressureBook) and a
  // station's region ID, for the per-pass cap.
  const pressure = deps.pressure && typeof deps.pressure.curve === "function" ? deps.pressure : null;
  const regionOf = (stationID) => {
    try {
      return typeof deps.regionOf === "function" ? toPositiveInt(deps.regionOf(stationID), 0) : 0;
    } catch (_) {
      return 0;
    }
  };

  function hqOf(corporationID) {
    const corporation = getCorporationRecord(toPositiveInt(corporationID, 0));
    return toPositiveInt(corporation && corporation.stationID, 0);
  }

  function traderOf(corporationID) {
    return pickTrader(toPositiveInt(corporationID, 0)) || null;
  }

  async function quote({ corporationID, typeID, quantity, urgent = false, stationID: at = 0, traderID: chosen = 0, stop = null } = {}) {
    const stationID = toPositiveInt(at, 0) || hqOf(corporationID);
    if (!stationID) return { ok: false, reason: "NO_HQ" };
    const trader = toPositiveInt(chosen, 0) ? { memberID: toPositiveInt(chosen, 0) } : traderOf(corporationID);
    if (!trader) return { ok: false, reason: "NO_TRADER" };
    const traderID = toPositiveInt(trader.memberID || trader.characterID, 0);
    const bids = await realMarket.bidsFor(typeID, stationID);
    if (bids === null) return { ok: false, reason: "MARKET_DOWN" };
    if (!bids.length) return { ok: false, reason: "NO_BUYER" };
    const taxRate = Math.max(0, Math.min(1, Number(taxRateFor(traderID, stationID)) || 0));
    // The stop (V-6): with `stop` the hold line counts as it says, else
    // (no stop given) unless urgent; the stop is net of tax per unit.
    const holdLine = (stop ? stop.hold : !urgent) ? (await realMarket.historyLow(typeID)) || 0 : 0;
    const holdBelow = stopNet(stop, holdLine, taxRate);
    const parts = stopParts(stop, holdLine);
    // Never dump inside one tick (V-6): only the units whose modelled price
    // stays at or above the stop sell now; the rest waits for a later pass.
    let cap = Infinity; // what this pass may sell
    let stopCap = Infinity; // what would sell down to the stop itself
    let curve = null;
    if (pressure) {
      const where = { typeID, stationID, regionID: regionOf(stationID) };
      curve = pressure.curve(where, bids[0].price);
      // No usable stop (no hold line history, no unit cost): a default stop
      // all the same, DEFAULT_STOP_SHARE of the anchor, so a pass never sells
      // an unbounded stack.
      const stopPrice = holdBelow > 0 ? holdBelow / Math.max(1e-9, 1 - taxRate) : (curve ? curve.anchor * DEFAULT_STOP_SHARE : 0);
      if (curve && stopPrice > 0) {
        stopCap = pressure.maxUnits(where, bids[0].price, stopPrice);
        const passPrice = passStop(parts, stopPrice, curve.anchor);
        cap = passPrice > stopPrice ? pressure.maxUnits(where, bids[0].price, passPrice) : stopCap;
      }
    }
    // The walk's floor (LU): the stop when there is one; with none (no hold
    // line history, or an aggressive stance below the floor with no unit
    // cost) DEFAULT_STOP_SHARE of the anchor, else of the top bid, so a deep
    // low bid is never sold into. Gross per unit.
    const walkFloor = holdBelow > 0 ? holdBelow / Math.max(1e-9, 1 - taxRate)
      : DEFAULT_STOP_SHARE * (curve && curve.anchor > 0 ? curve.anchor : bids[0].price);
    const wanted = toPositiveInt(quantity, 0);
    let left = Math.min(wanted, cap);
    let taken = 0;
    let value = 0;
    let price = 0;
    let minVolume = 0; // a bid over the stop that would not take so few
    for (const bid of bids) {
      if (!(left > 0)) break;
      if (bid.price * (1 - taxRate) < holdBelow || bid.price < walkFloor - 1e-9) break;
      let take = Math.min(left, bid.quantity);
      if (left < bid.minVolume) {
        // The pass's own cap, not the goods or the stop, is what is too small:
        // the bid's minimum goes all the same, or it would never sell.
        const least = Math.min(wanted, stopCap) - taken >= bid.minVolume && bid.quantity >= bid.minVolume;
        if (!least) {
          minVolume = minVolume || bid.minVolume;
          continue;
        }
        take = bid.minVolume;
      }
      taken += take;
      left = Math.max(0, left - take);
      value += take * bid.price;
      price = bid.price;
    }
    if (!taken) {
      const held = { ok: false, reason: "HELD", bestNet: roundIsk(bids[0].price * (1 - taxRate)), holdBelow: roundIsk(holdBelow) };
      const overStop = bids[0].price * (1 - taxRate) >= holdBelow;
      // The bid read is over the stop, but the corp's own sales since have
      // taken the modelled price under what a pass sells down to: still over
      // the stop it rests, else it is pressed out.
      if (cap <= 0 && overStop) {
        if (!(stopCap > 0)) return { ...held, pressed: true };
        return { ...held, resting: true, restNet: roundIsk(model.marginalPrice({ anchor: curve.anchor, pressure: curve.pressure }) * (1 - taxRate)) };
      }
      if (overStop && minVolume) return { ...held, minVolume };
      // The cost is net, the hold line gross: compare like with like.
      const atCost = Boolean(stop) && Number(stop.cost) > holdLine * (1 - taxRate);
      return { ...held, ...(atCost ? { atCost: true } : {}) };
    }
    return {
      ok: true, price, quantity: taken, value: roundIsk(value * (1 - taxRate)), taxRate, traderID, ...(toPositiveInt(at, 0) ? { stationID } : {}),
      // The curve the cap came from: the anchor a sold unit is recorded against.
      ...(curve ? { anchor: curve.anchor, pressure: curve.pressure, bestPrice: bids[0].price } : {}),
      ...(cap < wanted ? { capped: true } : {}),
      // The units the cap allows at this station this pass (stacks of the type share them).
      ...(Number.isFinite(cap) ? { capUnits: Math.max(cap, taken) } : {}),
    };
  }

  async function sell({ corporationID, traderID, itemID, typeID, quantity, price, flagID, stationID: at = 0, standAt = 0 } = {}) {
    const stationID = toPositiveInt(at, 0) || hqOf(corporationID);
    if (!stationID) return { success: false, errorMsg: "NO_HQ" };
    // The Trader takes (and queries) on the corp's sell divisions by default (owner 24 Nov: 'take' role missing on corp
    // sales): the division the sale line names, then the configured sell divisions (sellFlagsOf: the Trade division when it
    // is on, and the Industry division surplus sales draw from), so a line with no flag or a stale one still has it. The
    // roles live only in this per-sale stand-in session: no stored assignment to fix. FAIL CLOSED (coord 24 Nov): when the
    // sell divisions cannot be resolved (no sellFlagsOf, none answered, a failing lookup) only the sale line's own flag
    // is given, as before, with one warning per corp - never every division.
    const sellFlags = sellFlagsOf(corporationID);
    if (!sellFlags.length) noteNoSellFlags(corporationID);
    const roles = standIn.rolesFor({ hangarFlags: [toPositiveInt(flagID, 0), ...sellFlags], walletKey: MASTER_WALLET_KEY }) | traderRole;
    // Where the session stands: the trader's own station (standAt) on the
    // work queue, else the sale's station (the HQ when none is given).
    const dockAt = toPositiveInt(standAt, 0) || (toPositiveInt(at, 0) ? stationID : 0);
    const standing = standIn.sessionFor(toPositiveInt(traderID, 0), { roles, accountKey: MASTER_WALLET_KEY, ...(dockAt ? { stationID: dockAt } : {}) });
    if (!standing.success) return { success: false, errorMsg: standing.errorMsg };
    const service = typeof marketProxy === "function" ? marketProxy() : marketProxy;
    if (!service || typeof service.Handle_PlaceMultiSellOrder !== "function") return { success: false, errorMsg: "MARKET_SERVICE_UNAVAILABLE" };
    try {
      const answered = await service.Handle_PlaceMultiSellOrder([[{
        typeID: toPositiveInt(typeID, 0),
        itemID: toPositiveInt(itemID, 0),
        stationID,
        price: Number(price),
        quantity: toPositiveInt(quantity, 0),
      }], true, 0], sellToNpcBidsOnly(standing.data.session));
      return { success: true, data: { answered: answered === true } };
    } catch (error) {
      return { success: false, errorMsg: errorText(error) };
    }
  }

  const noSellNoted = new Set();
  function noteNoSellFlags(corporationID) {
    if (noSellNoted.has(corporationID) || !log || typeof log.warn !== "function") return;
    noSellNoted.add(corporationID);
    log.warn(`[trader] corp=${corporationID} sell divisions unknown: a sale takes only from the division its line names`);
  }

  return Object.freeze({ quote, sell, traderOf });
}

module.exports = { DEFAULT_STOP_SHARE, MASTER_WALLET_KEY, createTrader };
