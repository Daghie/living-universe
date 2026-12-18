"use strict";

// Value-weighted idle mining.
//
// A miner with no request to serve used to take rocks in entity-ID order, which is
// arbitrary. Among the rocks its own belt already offers (the belt its base and
// territory rules already authorised), an idle miner now takes the most valuable
// ore per cubic metre first -- its hold is volume-limited, so value per m3 is what a
// trip is worth. This only re-orders rocks the duty route already permits: it never
// widens where a miner may go, so security-band, territory, war and hosting rules are
// untouched, and an urgent request (a mission ore type or a route that names its
// yield) bypasses it entirely.
//
// The value table is one memoised Map lookup per ore type; the sort is over one
// belt's rocks. No per-tick, per-miner world scan.

const path = require("path");

const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));

const valueByTypeID = new Map();
const moonOreIDs = new Set(policy.MOON_TYPE_IDS);

// ISK per m3 of the ore, or 0 for ore a belt can never carry (its price anchor is not
// trustworthy) or ore the catalog does not price.
function valuePerM3(typeID) {
  const id = Number(typeID);
  if (valueByTypeID.has(id)) return valueByTypeID.get(id);
  let value = 0;
  if (policy.isSpawnableOre(id) || moonOreIDs.has(id)) {
    const good = catalog.getGood(id);
    // A catalog that has not loaded this ore yet is not an answer: report 0 for now
    // without remembering it, or an early call would price the ore at 0 for ever.
    if (!good) return 0;
    const price = Number(good && good.priceAnchor);
    const volume = Number(good && good.volume);
    if (Number.isFinite(price) && Number.isFinite(volume) && price > 0 && volume > 0) value = price / volume;
  }
  valueByTypeID.set(id, value);
  return value;
}

// Most valuable first; ties and unpriced ore fall back to the old entity-ID order, so
// the result is deterministic and a retried cycle replays to the same rocks.
function orderIdleMineables(mineables) {
  return [...mineables].sort((left, right) => (
    valuePerM3(right.yieldTypeID) - valuePerM3(left.yieldTypeID) ||
    left.entityID - right.entityID
  ));
}

// An urgent request always wins: a mission ore type, a route that names its yield, or
// rocks pinned by entity ID are served exactly as asked, in their original order.
function orderForFlight(mineables, flight, route) {
  if ((flight && flight.missionTypeID) || (route && (route.yieldTypeIDs || route.entityIDs))) return mineables;
  return orderIdleMineables(mineables);
}

module.exports = { valuePerM3, orderIdleMineables, orderForFlight };
