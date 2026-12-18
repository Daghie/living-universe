"use strict";

// b24 (VERDICT-b24-A1-pirate-buy-orders, seed-price window, ruling a'): the highest open FACTION procurement bid
// per region and type, from memory, so an economy seed-stock write never prices a seed line under a standing
// faction bid (a player could buy the seed and sell it straight into the bid).
//
// Source: runtimeState.procurement.orders (faction bids only; phantom bids are never there, player bids are
// out of scope: this path may not read the market book). No market read.
//
// Cost: the index holds REFERENCES to bid records by region:type. The procurement journal adds every bid it
// saves (noteSaved, O(1)); a lookup checks the few refs under one key for being live (open/cancelling with
// units left), so a fill, cancel or expiry needs no hook. A full rebuild walks procurement.orders once on first
// use, after a restart (a new procurement object) and every REBUILD_MS as a safety net; the review already
// walks the same records every 600 s.

const BID_FLOOR_MULTIPLIER = 1.02;
const REBUILD_MS = 600_000;
const LIVE = new Set(["open", "cancelling"]);
const registry = new WeakMap(); // procurement object -> index

const live = order => order && LIVE.has(order.state) && Number(order.remainingQuantity) > 0 && Number(order.price) > 0;
const ceilCents = value => Math.ceil(value * 100 - 1e-6) / 100;

function createIndex(procurement, regionOf, nowMs) {
  const byKey = new Map();
  const index = { procurement, regionOf, builtAtMs: nowMs, byKey,
    add(order) {
      if (!live(order)) return;
      const regionID = Number(regionOf(Number(order.stationID)));
      if (!(regionID > 0)) return;
      const key = `${regionID}:${Number(order.typeID)}`;
      let refs = byKey.get(key);
      if (!refs) byKey.set(key, refs = new Set());
      refs.add(order);
    } };
  for (const order of Object.values(procurement.orders || {})) index.add(order);
  return index;
}

// The journal calls this for every bid record it saves (placement included). Ignored until an index exists:
// the first lookup builds it from all records anyway.
function noteSaved(procurement, orders) {
  const index = procurement && registry.get(procurement);
  if (!index) return;
  for (const order of orders) index.add(order);
}

function createFactionBidIndex({ getProcurement, regionOf, now = Date.now }) {
  function indexFor() {
    const procurement = getProcurement();
    if (!procurement || !procurement.orders) return null;
    const at = Number(now()) || 0;
    let index = registry.get(procurement);
    if (!index || index.regionOf !== regionOf || at - index.builtAtMs >= REBUILD_MS || at < index.builtAtMs) {
      index = createIndex(procurement, regionOf, at);
      registry.set(procurement, index);
    }
    return index;
  }
  // The highest live faction bid price for region:type, 0 when none.
  function bestBid(regionID, typeID) {
    const refs = indexFor()?.byKey.get(`${Number(regionID)}:${Number(typeID)}`);
    let best = 0;
    if (refs) for (const order of refs) {
      if (!live(order)) { refs.delete(order); continue; } // filled, cancelled or expired since it was added
      best = Math.max(best, Number(order.price));
    }
    return best;
  }
  // The lowest price a seed line may get there: best faction bid x 1.02, rounded up to a cent; 0 when no bid.
  function seedFloor(regionID, typeID) {
    const bid = bestBid(regionID, typeID);
    return bid > 0 ? ceilCents(bid * BID_FLOOR_MULTIPLIER) : 0;
  }
  return { bestBid, seedFloor };
}

module.exports = { createFactionBidIndex, noteSaved, BID_FLOOR_MULTIPLIER, REBUILD_MS };
