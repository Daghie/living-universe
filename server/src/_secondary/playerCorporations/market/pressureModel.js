"use strict";

// The market manager's price-pressure simulation, mirrored so the corp can plan
// with the curve the market will answer with (corp selling v2, V-1). Pure: no
// game, no timers; every function takes `now`. LU's market runs no such
// simulation: the corp uses it as its estimate of how far its own sales press
// a bid, and re-anchors on each bid it reads (market/pressureBook).
//
// The simulation: a buy order bids anchor x impact(pressure), where
//   impact(p) = floor + (ceiling - floor) * e^-p      (0.5 + 0.5 e^-p by default)
// A sale of X ISK adds X / depth pressure: (1 - spill) on the station sold at,
// spill on its region. A station bids at the sum of its own and its region's
// pressure, so neighbours feel only the spill share. Pressure halves every
// half-life (12 h).
//
// Ledger: per type, per station and per region, { p, atMs } (pressure as of
// atMs). The ledger is plain JSON-safe data, replaced, never mutated:
//   emptyLedger() -> ledger
//   recordSale(ledger, { typeID, stationID, regionID, quantity, anchor, atMs }, params?) -> ledger
//     (or value = ISK at the anchor instead of quantity and anchor; not proceeds)
//   ledgerFromSales(entries, params?) -> ledger     entries as in the sales log
//   pruneLedger(ledger, now, params?, epsilon = 1e-6) -> ledger without entries decayed under epsilon
//   pressureAt(ledger, { typeID, stationID, regionID }, now, params?) -> number
// Curve:
//   impact(p, params?), decay(p, ms, params?)
//   estimateAnchor(bid, ownPressure, params?) -> number | null
//   revenue({ anchor, pressure, quantity, tax?, params? }) -> { gross, net }
//   marginalPrice({ anchor, pressure, quantity?, params? }) -> price of the unit after `quantity` more
//   maxQuantityToPrice({ anchor, pressure, stopPrice, params? }) -> units (Infinity: no limit)

const { DEFAULTS } = require("../config");

const HOUR_MS = 60 * 60 * 1000;
const PARAMS = DEFAULTS.marketPressure;

function num(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function nonNegative(value) {
  return Math.max(0, num(value));
}

function emptyLedger() {
  return { stations: {}, regions: {} };
}

function impact(pressure, params = PARAMS) {
  const floor = params.impactFloor;
  return floor + (params.impactCeiling - floor) * Math.exp(-nonNegative(pressure));
}

function decay(pressure, ms, params = PARAMS) {
  return nonNegative(pressure) * Math.pow(0.5, nonNegative(ms) / (params.halfLifeHours * HOUR_MS));
}

function slot(table, key, now, params) {
  const entry = table && table[key];
  return entry ? decay(entry.p, now - entry.atMs, params) : 0;
}

// Both the stored pressure and the new amount are brought to the later of the
// two times, so a sale logged out of order still counts correctly.
function summed(entry, amount, atMs, params) {
  const at = entry ? Math.max(entry.atMs, atMs) : atMs;
  const before = entry ? decay(entry.p, at - entry.atMs, params) : 0;
  return { p: before + decay(amount, at - atMs, params), atMs: at };
}

function addTo(table, key, amount, atMs, params) {
  return { ...table, [key]: summed(table[key], amount, atMs, params) };
}

// What one sale adds, or null when it adds nothing: { typeID, stationID,
// regionID, pressure, atMs }.
function saleShare(sale, params) {
  const atMs = num(sale && sale.atMs);
  // The daemon adds units / D with D = depth / anchor, i.e. units * anchor / depth:
  // the sale's worth at the anchor, not its proceeds (the bid sits under the
  // anchor). Give quantity and anchor when known; `value` alone is taken as
  // ISK at the anchor.
  const units = nonNegative(sale && sale.quantity);
  const anchor = nonNegative(sale && sale.anchor);
  const atAnchor = units > 0 && anchor > 0 ? units * anchor : nonNegative(sale && sale.value);
  const pressure = atAnchor / params.depthIsk;
  const typeID = Math.trunc(num(sale && sale.typeID));
  if (!(pressure > 0) || !typeID || !atMs) return null;
  return { typeID, stationID: Math.trunc(num(sale && sale.stationID)), regionID: Math.trunc(num(sale && sale.regionID)), pressure, atMs };
}

function recordSale(ledger, sale, params = PARAMS) {
  const base = ledger || emptyLedger();
  const share = saleShare(sale, params);
  if (!share) return base;
  const { typeID, stationID, regionID, pressure, atMs } = share;
  let stations = base.stations || {};
  let regions = base.regions || {};
  if (stationID) stations = addTo(stations, `${typeID}:${stationID}`, pressure * (1 - params.regionSpill), atMs, params);
  if (regionID) regions = addTo(regions, `${typeID}:${regionID}`, pressure * params.regionSpill, atMs, params);
  return { stations, regions };
}

// Sales log entries (surplusSales /salesLog) carry no station, region or
// per-type value yet, so only what an entry or line states is used: lines with
// { typeID, value } and a stationID/regionID/atMs on the line or on the entry.
// Built in place (one ledger for the whole log, not a copy per line).
function ledgerFromSales(entries, params = PARAMS) {
  const stations = {};
  const regions = {};
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    for (const line of Array.isArray(entry.lines) ? entry.lines : []) {
      const share = line && saleShare({
        typeID: line.typeID,
        stationID: line.stationID || entry.stationID,
        regionID: line.regionID || entry.regionID,
        value: line.value,
        quantity: line.quantity,
        anchor: line.anchor,
        atMs: line.atMs || entry.atMs,
      }, params);
      if (!share) continue;
      const { typeID, stationID, regionID, pressure, atMs } = share;
      if (stationID) stations[`${typeID}:${stationID}`] = summed(stations[`${typeID}:${stationID}`], pressure * (1 - params.regionSpill), atMs, params);
      if (regionID) regions[`${typeID}:${regionID}`] = summed(regions[`${typeID}:${regionID}`], pressure * params.regionSpill, atMs, params);
    }
  }
  return { stations, regions };
}

// The ledger without the entries that have decayed under `epsilon` by `now`
// (they no longer move any bid): a stored ledger stays small.
function pruneLedger(ledger, now, params = PARAMS, epsilon = 1e-6) {
  const keep = (table) => {
    const out = {};
    for (const [key, entry] of Object.entries(table || {})) {
      if (entry && decay(entry.p, num(now) - num(entry.atMs), params) >= epsilon) out[key] = entry;
    }
    return out;
  };
  const base = ledger || emptyLedger();
  return { stations: keep(base.stations), regions: keep(base.regions) };
}

// What a station bids against: its own share plus its region's.
function pressureAt(ledger, where, now, params = PARAMS) {
  const base = ledger || emptyLedger();
  const typeID = Math.trunc(num(where && where.typeID));
  return slot(base.stations, `${typeID}:${Math.trunc(num(where && where.stationID))}`, now, params)
    + slot(base.regions, `${typeID}:${Math.trunc(num(where && where.regionID))}`, now, params);
}

// The anchor behind a bid we saw: bid / impact(own pressure). Pressure we did
// not cause makes this low, so the corp errs cautious. ownPressure must be the
// pressure at the time the bid was seen: pressureAt(ledger, where, seenAtMs).
// Limits: one global depth (the daemon's per-item depthUnits override is not
// mirrored); sales with no region or station only count the level they name.
function estimateAnchor(bid, ownPressure, params = PARAMS) {
  const price = num(bid);
  return price > 0 ? price / impact(ownPressure, params) : null;
}

// Units priced at the anchor make depth ISK: D = depth / anchor.
function depthUnits(anchor, params) {
  return params.depthIsk / anchor;
}

// q units sold in one go, starting at `pressure`, integrated along the curve:
//   A (floor q + (ceiling - floor) D (e^-p - e^-(p + q/D)))
// Tax is a fraction of the proceeds (0.05 = 5%).
function revenue({ anchor, pressure = 0, quantity, tax = 0, params = PARAMS }) {
  const a = num(anchor);
  const q = nonNegative(quantity);
  if (!(a > 0) || !(q > 0)) return { gross: 0, net: 0 };
  const p = nonNegative(pressure);
  const d = depthUnits(a, params);
  const span = params.impactCeiling - params.impactFloor;
  // e^-p - e^-(p + q/D) = -e^-p expm1(-q/D): exact when q is tiny against D.
  const gross = a * (params.impactFloor * q - span * d * Math.exp(-p) * Math.expm1(-q / d));
  return { gross, net: gross * (1 - Math.min(1, nonNegative(tax))) };
}

// The price of the next unit once `quantity` more have been sold.
function marginalPrice({ anchor, pressure = 0, quantity = 0, params = PARAMS }) {
  const a = num(anchor);
  if (!(a > 0)) return 0;
  return a * impact(nonNegative(pressure) + nonNegative(quantity) / depthUnits(a, params), params);
}

// Whole units that can be sold while every unit still prices at or above
// stopPrice (unit k sells at marginalPrice(k)): the unit after them is the
// first to fall under it. At least 1 whenever the bid is above it, 0 when
// the bid is already under it; Infinity when stopPrice is at or under the
// floor price (the curve never gets there).
function maxQuantityToPrice({ anchor, pressure = 0, stopPrice, params = PARAMS }) {
  const a = num(anchor);
  const stop = Number(stopPrice);
  // No usable stop price means no permission to sell, not unlimited quantity.
  if (!(a > 0) || stopPrice === null || stopPrice === undefined || !Number.isFinite(stop)) return 0;
  const span = params.impactCeiling - params.impactFloor;
  const share = (stop / a - params.impactFloor) / span;
  if (share <= 0) return Infinity;
  const p = nonNegative(pressure);
  if (share >= Math.exp(-p)) return 0;
  const limit = depthUnits(a, params) * (-Math.log(share) - p);
  return Math.floor(limit + 1e-9) + 1;
}

module.exports = {
  PARAMS, emptyLedger, impact, decay, recordSale, ledgerFromSales, pruneLedger, pressureAt,
  estimateAnchor, revenue, marginalPrice, maxQuantityToPrice,
};
