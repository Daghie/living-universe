"use strict";

// b23 C2: phantom price-follow. A phantom bid always pays LESS than the best player or faction offer
// for the same item in the same region (spec: internal-docs/reviewers/market/SPEC-b23-C2-phantom-price-follow-DRAFT-20261109.md).
//
//   cap             = min(best bid, best ask) x (1 - margin), rounded DOWN to cents (region-wide;
//                     player + faction orders only, seed and phantom never count)
//   effective price = min(own rolled-or-decayed price, cap)
//   withdraw        = cap < withdrawShare x rolled price, or cap < 0.01: quantity 0 until the next roll
//
// No item kind or group filter exists here: ore, moon ore, minerals, ice and ice products, gas, moon
// materials and loot all follow the same rule (owner R5).
//
// Where the cap is applied (the scheduler calls in): at roll (rollCap, stored before the Replace so a
// retry or reapply sends the same rows), between rolls on player/faction order events (liveCap, a
// price-only Adjust), in decay (never above the cap) and at sale time (a memory-only guard while an
// event for the item is still queued).
//
// Cost: no per-tick scan. Order events cost one Map lookup each; a phantom tick reads the books of at
// most two regions (one GetBestMarketOrders call each, <= typesPerTick types in total) and only when
// something is queued or a capped item is due for its slow re-check.

const HOUR_MS = 3_600_000;
const QUEUE_CAPACITY = 4096;
const MAX_TYPES_PER_CALL = 256;
const CALLS_PER_TICK = 2;
const ADJUST_BATCH = 512;
const MIN_PRICE = 0.01;

// [config key, default, min, max]. A value that is not a finite number inside its range is the default (never a clamp).
const FOLLOW_KEYS = Object.freeze({
  margin: ["phantomBidsFollowMarginPercent", 5, 1, 25],
  minDepthIsk: ["phantomBidsFollowMinDepthIsk", 1_000_000, 0, 1e9],
  withdrawShare: ["phantomBidsFollowWithdrawShare", 0.5, 0, 1],
  typesPerTick: ["phantomBidsFollowTypesPerTick", 256, 16, 512],
  recheckHours: ["phantomBidsFollowRecheckHours", 6, 1, 48],
});

function readNumber(config, name) {
  const [key, fallback, min, max] = FOLLOW_KEYS[name];
  const raw = config && config[key];
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function readFollowConfig(config = {}) {
  return Object.freeze({
    enabled: Boolean(config) && config.phantomBidsPriceFollowEnabled === true,
    margin: readNumber(config, "margin") / 100,
    minDepthIsk: readNumber(config, "minDepthIsk"),
    withdrawShare: readNumber(config, "withdrawShare"),
    typesPerTick: Math.trunc(readNumber(config, "typesPerTick")),
    recheckMs: readNumber(config, "recheckHours") * HOUR_MS,
  });
}

// Cents, rounded DOWN (a tiny epsilon absorbs float noise such as 94.99999999999 -> 95.00 only when it is noise).
function floorCents(value) {
  return Math.floor(value * 100 + 1e-6) / 100;
}

function capOf({ bestBid, bestAsk, margin }) {
  const terms = [bestBid, bestAsk].filter((price) => Number(price) > 0).map(Number);
  if (terms.length === 0) return null;
  const cap = floorCents(Math.min(...terms) * (1 - margin));
  // Strictly under every term, even where rounding met it (a 1-cent bid with a tiny margin).
  return Math.max(0, cap >= Math.min(...terms) ? floorCents(Math.min(...terms) - 0.01) : cap);
}

// own = the row's rolled or decayed price; rolled = its rolled price (the withdraw share is of that).
function followPrice({ own, rolled, cap, withdrawShare }) {
  if (cap === null || cap === undefined) return { price: own, withdrawn: false };
  if (cap < MIN_PRICE || (withdrawShare > 0 && cap < withdrawShare * rolled)) return { price: null, withdrawn: true };
  return { price: Math.min(own, cap), withdrawn: false };
}

// The cap a stored station record holds for one type: the live one when it was read after the roll,
// else the roll's. Returns { cap, withdrawn } where cap === null means "no cap".
function storedCapOf(record, typeID) {
  const live = record && record.liveCap && record.liveCap[typeID];
  if (live) return { cap: live.price === undefined ? null : live.price, withdrawn: live.price === 0 };
  const rolled = record && record.rollCap ? record.rollCap[typeID] : undefined;
  if (rolled === undefined) return { cap: null, withdrawn: false };
  return { cap: rolled, withdrawn: rolled === 0 };
}

const BID_SOURCES = new Set(["player", "living_economy"]);
const ASK_SOURCES = new Set(["player", "living_station"]);

// A committed PlaceOrder/ModifyOrder (marketDaemonClient observer) -> an order event, or null.
// PlaceOrder carries price, side and source in the request and the region in the answer; ModifyOrder
// answers with all of it but the source (only player and faction orders can be modified).
function orderEventOf(method, params, result) {
  const p = params || {}, r = result || {};
  if (method === "ModifyOrder") {
    return { regionID: Number(r.region_id), typeID: Number(r.type_id), bid: r.bid === true,
      price: Number(r.price), quantity: Number(r.vol_remaining) };
  }
  const bid = p.bid === true;
  const source = String(p.source || "player");
  if (!(bid ? BID_SOURCES : ASK_SOURCES).has(source)) return null;
  return { regionID: Number(r.region_id), typeID: Number(r.type_id || p.type_id), bid,
    price: Number(p.price), quantity: Number(p.quantity) };
}

// b26: player/faction orders that left the book (GetOrderEvents: expired or cancelled; marketDaemonClient
// observer) -> [{ regionID, typeID, bid, price, quantity }]. The best price of that item may now be lower or
// higher, so it is re-read like a new order. Seed and phantom rows never count, as in the best-order read.
const GONE_EVENT_TYPES = new Set(["expired", "cancelled"]);
function goneOrdersOf(method, result) {
  if (method !== "GetOrderEvents" || !Array.isArray(result)) return [];
  const gone = [];
  for (const event of result) {
    const order = event && event.order;
    const row = order && order.row;
    if (!row || !GONE_EVENT_TYPES.has(String(event.event_type || "").toLowerCase()) || row.seed_source) continue;
    const bid = row.bid === true;
    if (!(bid ? BID_SOURCES : ASK_SOURCES).has(String(order.source || row.source || ""))) continue;
    gone.push({ regionID: Number(row.region_id), typeID: Number(row.type_id), bid, price: Number(row.price),
      quantity: Number(row.vol_remaining) });
  }
  return gone;
}

const keyOf = (regionID, typeID) => `${regionID}:${typeID}`;

// Player/faction order events, deduplicated by (region, type), FIFO, bounded. An entry keeps the highest
// bid and the lowest ask seen since it was queued (the sale guard reads them). An overflow is counted and
// logged once an hour; it is never silent.
function createFollowQueue({ capacity = QUEUE_CAPACITY, minDepthIsk = 0, log = console } = {}) {
  const entries = new Map(); // key -> { regionID, typeID, maxBid, minAsk, seq }
  let listed = () => false;
  let dropped = 0;
  let lastWarnAtMs = -Infinity;
  let seq = 0;

  // gone = the order left the book (b26): queue a read, but keep no guard value, since the new best is unknown.
  function note({ regionID, typeID, bid, price, quantity }, nowMs = 0, gone = false) {
    const region = Number(regionID), type = Number(typeID), value = Number(price);
    if (!(region > 0) || !(type > 0) || !(value > 0) || !listed(region, type)) return false;
    // A gone order skips the depth filter: its leftover volume says nothing about the cap it may have set (a deep
    // order mostly filled before it expired). A read is cheap and deduplicated.
    if (!gone && minDepthIsk > 0 && !(Number(quantity) * value >= minDepthIsk)) return false;
    const key = keyOf(region, type);
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= capacity) {
        dropped += 1;
        if (nowMs - lastWarnAtMs >= HOUR_MS) {
          lastWarnAtMs = nowMs;
          log.warn(`[PhantomBids] price-follow queue full (${capacity}); ${dropped} event(s) not queued so far, the slow re-check catches capped items`);
        }
        return false;
      }
      entry = { regionID: region, typeID: type, maxBid: null, minAsk: null, seq: 0 };
      entries.set(key, entry);
    }
    // A newer seq also makes a read already in flight leave the entry queued (done()), so it is read again.
    entry.seq = ++seq;
    if (gone) return true;
    if (bid) entry.maxBid = entry.maxBid === null ? value : Math.max(entry.maxBid, value);
    else entry.minAsk = entry.minAsk === null ? value : Math.min(entry.minAsk, value);
    return true;
  }

  // Queue a type for a read without an event (slow re-check, restart). No guard value.
  function mark(regionID, typeID) {
    const key = keyOf(regionID, typeID);
    if (entries.has(key)) return true;
    if (entries.size >= capacity) return false;
    entries.set(key, { regionID: Number(regionID), typeID: Number(typeID), maxBid: null, minAsk: null, seq: ++seq });
    return true;
  }

  // The oldest entry's region and up to `limit` of its queued types, oldest first. Non-destructive.
  function take(limit) {
    let regionID = null;
    const typeIDs = [], seqs = [];
    for (const entry of entries.values()) {
      if (regionID === null) regionID = entry.regionID;
      if (entry.regionID !== regionID) continue;
      typeIDs.push(entry.typeID);
      seqs.push(entry.seq);
      if (typeIDs.length >= limit) break;
    }
    return regionID === null ? null : { regionID, typeIDs, seqs };
  }

  // A batch was read and applied: drop its entries, except those that saw a newer event meanwhile.
  function done(batch) {
    batch.typeIDs.forEach((typeID, index) => {
      const key = keyOf(batch.regionID, typeID);
      const entry = entries.get(key);
      if (entry && entry.seq === batch.seqs[index]) entries.delete(key);
    });
  }

  function pendingOf(regionID, typeID) {
    const entry = entries.get(keyOf(regionID, typeID));
    return entry ? { maxBid: entry.maxBid, minAsk: entry.minAsk } : null;
  }

  return {
    note, mark, take, done, pendingOf,
    setListed(fn) { listed = fn; },
    size: () => entries.size,
    dropped: () => dropped,
    clear() { entries.clear(); },
  };
}

module.exports = {
  FOLLOW_KEYS, QUEUE_CAPACITY, MAX_TYPES_PER_CALL, CALLS_PER_TICK, ADJUST_BATCH, MIN_PRICE,
  readFollowConfig, floorCents, capOf, orderEventOf, goneOrdersOf, followPrice, storedCapOf, keyOf, createFollowQueue,
};
