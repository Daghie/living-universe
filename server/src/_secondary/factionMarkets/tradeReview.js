"use strict";

// One regional review owns this derived index. Rows stay authoritative and are
// read again after awaits; new exchange results join the same index. Finished
// unrelated history is walked once and is never filtered again per target.
const ACTIVE = new Set(["reserving", "placing", "open", "cancelling", "purchasing", "awaiting_collection"]);
const HISTORY = new Set(["settled", "awaiting_collection", "lost"]);
const key = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;

// Operation-owned derived purchase totals, bounded by the exchange's kept rows.
// Pending paid-intent escrow also occupies admission share, so remote purchases
// cannot repeatedly use warm-up before collection. Read-only counters omit it.
// Rebuilt after retention on each review/request; no store or long-lived cache.
function createPurchaseIndex(employerOf, { includePending = false } = {}) {
  const factions = new Map(), contributions = new WeakMap();
  function apply(item, sign) {
    let total = factions.get(item.factionID);
    if (!total) factions.set(item.factionID, total = { count: 0, cents: 0, stations: new Map() });
    total.count += sign; total.cents += sign * item.cents;
    const value = (total.stations.get(item.stationID) || 0) + sign * item.cents;
    if (value) total.stations.set(item.stationID, value); else total.stations.delete(item.stationID);
  }
  function update(row, status = row?.status) {
    if (!row || typeof row !== "object") return;
    const previous = contributions.get(row);
    const factionID = Number(row.factionID || employerOf?.(row.corporationID)?.factionID);
    const stationID = Number(row.stationID);
    const cents = Math.round(Number(row.price) * 100) * Number(row.quantity);
    const admitted = HISTORY.has(status) || includePending && status === "purchasing";
    const next = row.kind === "buy" && admitted && factionID > 0 && stationID > 0 &&
      Number.isSafeInteger(cents) && cents > 0 ? { factionID, stationID, cents } : null;
    if (previous && next && previous.factionID === next.factionID && previous.stationID === next.stationID &&
        previous.cents === next.cents) return;
    if (previous) apply(previous, -1);
    if (next) apply(next, 1);
    if (next) contributions.set(row, next); else contributions.delete(row);
  }
  return {
    update,
    factionIDs: () => factions.keys(),
    // (source + q*price)/(total + q*price) <= 1/3 => 2*q*price <= total - 3*source.
    // Two Map reads and integer-cent arithmetic per offer, never a history scan.
    quantityLimit(factionID, stationID, price) {
      const total = factions.get(Number(factionID));
      if (!total || total.count < 3) return Infinity; // the next one is among the first three
      const unit = Math.round(Number(price) * 100);
      if (!(unit > 0)) return 0;
      return Math.max(0, Math.floor((total.cents - 3 * (total.stations.get(Number(stationID)) || 0)) / (2 * unit)));
    },
    // On-request only, once per faction. Not used by offer admission.
    summary(factionID) {
      const total = factions.get(Number(factionID));
      let stationID = null, busiest = 0;
      for (const [id, cents] of total?.stations || []) if (cents > busiest || cents === busiest && id < stationID) {
        stationID = id; busiest = cents;
      }
      return { count: total?.count || 0, valueISK: (total?.cents || 0) / 100,
        stationID, share: total?.cents ? busiest / total.cents : null };
    },
  };
}

function createTradeReview(exchange, employerOf) {
  const rows = [], activeRows = [], activeByKey = new Map(), histories = new Map(), ownIDs = new Map();
  const seen = new WeakSet();
  const purchases = createPurchaseIndex(employerOf, { includePending: true });
  function add(row) {
    if (!row || typeof row !== "object") return;
    const status = row.status;
    purchases.update(row, status);
    if (seen.has(row)) return;
    seen.add(row); rows.push(row);
    const factionID = employerOf(row.corporationID)?.factionID;
    if (ACTIVE.has(status)) {
      activeRows.push(row);
      if (factionID) {
        const id = key(factionID, row.destinationStationID || row.stationID, row.typeID);
        if (!activeByKey.has(id)) activeByKey.set(id, []);
        activeByKey.get(id).push(row);
      }
    }
    if (factionID && row.kind === "buy") {
      const id = `${factionID}:${row.typeID}`;
      if (!histories.has(id)) histories.set(id, []);
      histories.get(id).push(row);
    }
    if (factionID && row.kind === "sell" && row.orderID) {
      if (!ownIDs.has(factionID)) ownIDs.set(factionID, new Set());
      ownIDs.get(factionID).add(String(row.orderID));
    }
  }
  for (const row of exchange.list()) add(row);
  const unwatch = exchange.watchPurchases?.(purchases.update);
  return {
    rows, add, purchases, dispose: () => unwatch?.(),
    active: () => activeRows.filter(row => ACTIVE.has(row.status)),
    owned: (factionID, stationID, typeID) => (activeByKey.get(key(factionID, stationID, typeID)) || [])
      .filter(row => ACTIVE.has(row.status)),
    samples: (factionID, typeID) => (histories.get(`${factionID}:${typeID}`) || [])
      .filter(row => HISTORY.has(row.status) && row.marketSaga?.orderSource !== "seed")
      .map(row => ({ price: row.price, quantity: row.quantity, atMs: row.settledAtMs })),
    ownOrderIDs: factionID => {
      const ids = ownIDs.get(factionID) || new Set();
      for (const row of activeRows) if (row.kind === "sell" && row.orderID && employerOf(row.corporationID)?.factionID === factionID) {
        ids.add(String(row.orderID));
      }
      return ids;
    },
  };
}

module.exports = { createTradeReview, createPurchaseIndex };
