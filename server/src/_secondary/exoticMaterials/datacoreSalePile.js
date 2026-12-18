"use strict";

// b22 C3 3b (#253): the datacore SALE PILE.
//
// The exotic accrual credits pile units into the datacore source row `${factionID}:datacore` and records them as
// row.saleHeld = { [typeID]: units } (held at row.stationID). After a base move the old station keeps its pile in
// row.saleHeldOld = { [stationID]: { [typeID]: units } } and still lists it there. Everything else a faction holds is
// bill stock. Pile units are ordinary custody stock; this module only says which of them the bills must not count.
//
// A pile unit in an open ask is reserved (out of `available`) but still pile: `listed` (registered by the station
// exchange) says how many. Bill stock = available - (pile - listed), so listed units are never subtracted twice.
// Fills lower the pile once per fill key (kept bounded in the row), a cancel changes nothing.

const MAX_FILL_KEYS = 256;
const listedByPool = new WeakMap();

// Read-only peek at the source row (no clone: hot path for bill planning); callers never mutate it.
function readRow(pool, factionID) {
  if (pool?.peekExoticSource) return pool.peekExoticSource(`${factionID}:datacore`);
  return pool?.readExoticSource ? pool.readExoticSource(`${factionID}:datacore`) : null;
}
function bucket(row, stationID) {
  if (!row) return null;
  if (Number(row.stationID) === Number(stationID)) return row.saleHeld || null;
  return row.saleHeldOld?.[stationID] || null;
}
const whole = value => Math.max(0, Math.floor(Number(value) || 0));

// The exchange registers how many units of a type it holds in open asks at a station.
function registerListed(pool, listed) { listedByPool.set(pool, listed); }
function listedOf(pool, factionID, typeID, stationID) {
  const listed = listedByPool.get(pool);
  return listed ? whole(listed(factionID, typeID, stationID)) : 0;
}

function salePileOf(pool, factionID, typeID, stationID) {
  return whole(bucket(readRow(pool, factionID), stationID)?.[typeID]);
}

// Total pile units of a row, every station.
function pileTotal(row) {
  let total = 0;
  for (const units of Object.values(row?.saleHeld || {})) total += whole(units);
  for (const held of Object.values(row?.saleHeldOld || {})) for (const units of Object.values(held)) total += whole(units);
  return total;
}

// Pile units by type over every station of a row.
function totalsByType(row) {
  const totals = {};
  const add = held => { for (const [typeID, units] of Object.entries(held || {})) totals[typeID] = (totals[typeID] || 0) + whole(units); };
  add(row?.saleHeld);
  for (const held of Object.values(row?.saleHeldOld || {})) add(held);
  return totals;
}

// Pile units of a type that are not in an open ask (still in `available`).
function unlistedPile(pool, factionID, typeID, stationID, row = readRow(pool, factionID)) {
  if (!row) return 0;
  if (stationID !== undefined) {
    const held = whole(bucket(row, stationID)?.[typeID]);
    return held ? Math.max(0, held - listedOf(pool, factionID, typeID, stationID)) : 0;
  }
  let total = 0;
  const stations = [Number(row.stationID), ...Object.keys(row.saleHeldOld || {}).map(Number)];
  for (const station of stations) total += unlistedPile(pool, factionID, typeID, station, row);
  return total;
}

// What invention and bill planning may count: stock minus the unlisted pile.
// `exempt` is the MINING-REACH r2 feed rule: a grounded or replacement bill's own fields are
// bill stock even when the sale pile would otherwise hold them back, so a waiting pilot's attempt
// starts instead of waiting for the pile to drain.
function billAvailable(pool, factionID, typeID, stationID, exempt = false) {
  const stock = Number(pool.available(factionID, typeID, stationID)) || 0;
  if (exempt) return stock;
  if (!pool.peekExoticSource && !pool.readExoticSource) return stock;
  return Math.max(0, stock - unlistedPile(pool, factionID, typeID, stationID));
}

// A fill sold `quantity` units from the pile. Idempotent per key; returns true when it changed the row.
function noteSold(pool, { factionID, typeID, stationID, quantity, key }) {
  const id = `${factionID}:datacore`;
  const row = readRow(pool, factionID);
  const held = bucket(row, stationID);
  if (!row || !key) return false;
  // Perf R2: a fill of something that is not pile here changes nothing - no row save, no key recorded.
  if (!(whole(held?.[typeID]) > 0 && whole(quantity) > 0)) return false;
  const keys = row.saleFillKeys || [];
  if (keys.includes(String(key))) return false;
  const next = { ...row, saleFillKeys: [...keys, String(key)].slice(-MAX_FILL_KEYS) };
  const sold = whole(quantity);
  if (held && whole(held[typeID]) > 0 && sold > 0) {
    const left = Math.max(0, whole(held[typeID]) - sold);
    const copy = { ...held };
    if (left > 0) copy[typeID] = left; else delete copy[typeID];
    if (Number(row.stationID) === Number(stationID)) next.saleHeld = copy;
    else {
      next.saleHeldOld = { ...row.saleHeldOld, [stationID]: copy };
      if (!Object.keys(copy).length) delete next.saleHeldOld[stationID];
    }
  }
  pool.writeExoticSource(id, next);
  return true;
}

module.exports = { salePileOf, pileTotal, totalsByType, unlistedPile, billAvailable, noteSold, registerListed, listedOf, MAX_FILL_KEYS };
