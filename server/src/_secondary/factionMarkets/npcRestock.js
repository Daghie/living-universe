"use strict";

// b22 R2: NPC seed-stock restock, every 48 h, priced against what players and factions have posted.
// Design: internal-docs/reviewers/market/SPEC-b22-R2-npc-restock-20261109.md (sections 1-6).
//
// The NPC line is a necessity fallback, never the best deal: its sell price is always above the best
// player/faction ask, above the best player/faction bid, and above the phantom bid ceiling of the type,
// so nobody can buy from an NPC line and resell to a bid at a profit (the shop -> NPC-buyer guard).
//
// Pure: rows and numbers in, decisions out. No daemon, no clock, no config reads, no engine imports.
// Persisted state: the small flat `npcRestock` row (cursor, counters) and the entity collection
// `npcRestockLines` (one row per line restocked in the last 48 h: { lineKey, atMs }).

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PRUNE_BATCH = 32;
// Perf N10: at most this many tracked lines (one saved row each); a full table of young lines defers new restocks.
const MAX_ENTRIES = 16384;
const BAND_MULTIPLIER = 2;
const FLOOR_FACTOR = 0.8;
const CEILING_FACTOR = 1.25;
const ASK_SOURCES = new Set(["player", "living_station"]);
const BID_SOURCES = new Set(["player", "living_economy"]);
const BLOCKERS = Object.freeze({ band: "NPC_RESTOCK_PRICE_BAND", shopLock: "NPC_RESTOCK_SHOP_LOCK", noAnchor: "NPC_RESTOCK_NO_ANCHOR", trackFull: "NPC_RESTOCK_TRACK_FULL" });
const REASON = "npc-restock";

const KEYS = Object.freeze({
  intervalHours: ["livingEconomyNpcRestockIntervalHours", 48, 12, 168],
  lines: ["livingEconomyNpcRestockLinesPerPulse", 32, 1, 128],
  books: ["livingEconomyNpcRestockBooksPerPulse", 8, 1, 16],
  pageRows: ["livingEconomyNpcRestockScanPageRows", 256, 64, 1024],
  markupPercent: ["livingEconomyNpcRestockMarkupPercent", 5, 1, 25],
  walkPercent: ["livingEconomyNpcRestockPriceWalkPercent", 10, 0, 25],
});

// A value that is not a finite number inside its range is the documented default (never a clamp).
function readNumber(config, name) {
  const [key, fallback, min, max] = KEYS[name];
  const value = Number(config && config[key]);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function readConfig(config) {
  return Object.freeze({
    intervalMs: Math.trunc(readNumber(config, "intervalHours")) * HOUR_MS,
    lines: Math.trunc(readNumber(config, "lines")),
    books: Math.trunc(readNumber(config, "books")),
    pageRows: Math.trunc(readNumber(config, "pageRows")),
    markup: readNumber(config, "markupPercent") / 100,
    walk: readNumber(config, "walkPercent") / 100,
  });
}

const lineKey = (stationID, typeID) => `${Number(stationID)}:${Number(typeID)}`;

// Section 1: an NPC seed line with stock that sold down. Faction production stock (economy keys) is never ours.
function isRestockable(row, isEconomyKey) {
  const initial = Number(row && row.initial_quantity);
  const quantity = Number(row && row.quantity);
  if (!(initial > 0) || !(quantity < initial)) return false;
  return !isEconomyKey(row.station_id, row.type_id);
}

// Section 3: the best player/faction ask and bid in one region book. Seed, phantom and NPC rows never count.
function bestOrders(book) {
  let bestAsk = null;
  let bestBid = null;
  for (const order of (book && Array.isArray(book.sells)) ? book.sells : []) {
    const price = Number(order && order.price);
    if (ASK_SOURCES.has(order && order.source) && price > 0 && (bestAsk === null || price < bestAsk)) bestAsk = price;
  }
  for (const order of (book && Array.isArray(book.buys)) ? book.buys : []) {
    const price = Number(order && order.price);
    if (BID_SOURCES.has(order && order.source) && price > 0 && (bestBid === null || price > bestBid)) bestBid = price;
  }
  return { bestAsk, bestBid };
}

// Cents, rounded UP so a price built from "x 1.05" is never rounded under its floor.
const ceilCents = (value) => Math.ceil(value * 100 - 1e-9) / 100;
const nearestCents = (value) => Math.round(value * 100) / 100;

function floorOf({ anchor, bestAsk, bestBid, phantomCeil, markup }) {
  const terms = [["anchor", FLOOR_FACTOR * anchor]];
  if (bestAsk > 0) terms.push(["ask", bestAsk * (1 + markup)]);
  if (bestBid > 0) terms.push(["bid", bestBid * (1 + markup)]);
  if (phantomCeil > 0) terms.push(["phantom", phantomCeil * (1 + markup)]);
  let best = terms[0];
  for (const term of terms) if (term[1] > best[1]) best = term;
  return { floor: best[1], term: best[0], external: terms.length > 1 };
}

// Deterministic value in [-1, 1] from a string (FNV-1a), so a replay of one window gives one price.
function unit(seed) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16; hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13; hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return ((hash >>> 0) / 0xffffffff) * 2 - 1;
}

// Sections 3a and 3c. Returns { action: "restock", price, term } or { action: "skip", blocker }.
// price === null means "leave the price alone" (the starter shop keeps its list price).
function priceLine({ anchor, previous, bestAsk, bestBid, phantomCeil, markup, walk, seed, shopPrice }) {
  if (shopPrice > 0) {
    const { floor, term } = floorOf({ anchor: shopPrice, bestAsk, bestBid, phantomCeil, markup });
    if (shopPrice >= floor) return { action: "restock", price: null, term };
    return { action: "skip", blocker: BLOCKERS.shopLock, term };
  }
  const { floor, term, external } = floorOf({ anchor, bestAsk, bestBid, phantomCeil, markup });
  if (external) {
    const price = ceilCents(floor);
    if (price > BAND_MULTIPLIER * anchor) return { action: "skip", blocker: BLOCKERS.band, term };
    return { action: "restock", price, term };
  }
  const from = previous > 0 ? previous : anchor;
  const moved = from * (1 + unit(String(seed)) * walk);
  // A step past either edge of [0.8, 1.25] x anchor is reflected back inside, so a line at the edge keeps moving.
  const low = FLOOR_FACTOR * anchor;
  const high = CEILING_FACTOR * anchor;
  const reflected = moved > high ? high - (moved - high) : moved < low ? low + (low - moved) : moved;
  const price = nearestCents(Math.min(high, Math.max(low, reflected)));
  return { action: "restock", price, term: "walk" };
}

// Section 5: one id per (line, window). A retry or a replay after a crash changes nothing in the daemon.
function reseedID(stationID, typeID, nowMs, intervalMs) {
  return `npc-restock:${Number(stationID)}:${Number(typeID)}:${Math.floor(nowMs / intervalMs)}`;
}

// The flat `npcRestock` row: the cursor, pass timing and counters. Small and fixed in size.
function newState() {
  return {
    revision: 2,
    cursor: null,
    pass: { startedAtMs: 0, count: 0, lastPassMs: 0 },
    lastRestockAtMs: 0,
    today: { day: 0, restocked: 0 },
    skipped: { band: 0, shopLock: 0, noBook: 0, noAnchor: 0, trackFull: 0 },
    errors: { page: 0, book: 0, write: 0 },
  };
}

const finiteNonNegative = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.trunc(Number(value)) : 0);

function normalizeState(raw) {
  const state = newState();
  if (!raw || typeof raw !== "object") return state;
  const cursor = raw.cursor;
  if (cursor && Number(cursor.station_id) >= 0 && Number(cursor.type_id) >= 0 && (cursor.station_id || cursor.type_id)) {
    state.cursor = { station_id: Number(cursor.station_id), type_id: Number(cursor.type_id) };
  }
  if (raw.pass && typeof raw.pass === "object") {
    state.pass = { startedAtMs: finiteNonNegative(raw.pass.startedAtMs), count: finiteNonNegative(raw.pass.count),
      lastPassMs: finiteNonNegative(raw.pass.lastPassMs) };
  }
  state.lastRestockAtMs = finiteNonNegative(raw.lastRestockAtMs);
  if (raw.today && typeof raw.today === "object") {
    state.today = { day: finiteNonNegative(raw.today.day), restocked: finiteNonNegative(raw.today.restocked) };
  }
  for (const group of ["skipped", "errors"]) {
    for (const name of Object.keys(state[group])) state[group][name] = finiteNonNegative(raw[group] && raw[group][name]);
  }
  return state;
}

// Perf N10: the per-line restock times are an ENTITY COLLECTION (`npcRestockLines`, one saved row per line,
// { lineKey, atMs }), so a pulse persists only the lines it restocked or pruned, never the whole map.
// A line is only listed while it is younger than the interval: after that it is due again anyway, so the entry
// carries no information and is pruned (strict 48-h rule, nothing older than that is ever needed).
function normalizeLines(raw) {
  const lines = {};
  if (!raw || typeof raw !== "object") return lines;
  for (const [key, record] of Object.entries(raw)) {
    if (record && typeof record === "object" && record.lineKey === key && Number.isFinite(record.atMs) && record.atMs >= 0) {
      lines[key] = { lineKey: key, atMs: record.atMs };
    }
  }
  return lines;
}

// The in-memory, time-ordered index of one lines object (never saved; rebuilt once after a load).
const indexes = new WeakMap();
function indexOf(lines) {
  let index = indexes.get(lines);
  if (!index) {
    const queue = Object.values(lines).map((record) => [record.lineKey, record.atMs]).sort((a, b) => a[1] - b[1]);
    index = { queue, head: 0, count: queue.length };
    indexes.set(lines, index);
  }
  return index;
}

const trackedCount = (lines) => indexOf(lines).count;

function isDue(lines, key, nowMs, intervalMs) {
  const record = lines[key];
  return !record || record.atMs > nowMs || nowMs - record.atMs >= intervalMs;
}

function recordRestock(state, lines, key, atMs) {
  const index = indexOf(lines);
  if (!lines[key]) index.count += 1;
  lines[key] = { lineKey: key, atMs };
  index.queue.push([key, atMs]);
  state.lastRestockAtMs = atMs;
  const day = Math.floor(atMs / DAY_MS);
  if (state.today.day !== day) state.today = { day, restocked: 0 };
  state.today.restocked += 1;
}

// Entries at least one interval old, oldest first, at most `batch` removed. Only the queue head is read; an
// entry whose line was restocked again since is stale and skipped for free. Returns the removed keys.
function prune(lines, nowMs, intervalMs, batch = PRUNE_BATCH) {
  const index = indexOf(lines);
  const removed = [];
  while (index.head < index.queue.length && removed.length < batch) {
    const [key, at] = index.queue[index.head];
    if (nowMs - at < intervalMs) break;
    index.head += 1;
    if (lines[key] && lines[key].atMs === at) {
      delete lines[key];
      index.count -= 1;
      removed.push(key);
    }
  }
  if (index.head > 1024) {
    index.queue = index.queue.slice(index.head);
    index.head = 0;
  }
  // Repeated restocks of the same lines leave stale queue entries; rebuild from the map when they pile up.
  if (index.queue.length - index.head > 2 * MAX_ENTRIES) {
    index.queue = Object.values(lines).map((record) => [record.lineKey, record.atMs]).sort((a, b) => a[1] - b[1]);
    index.head = 0;
  }
  return removed;
}

function monitorRow(state, nowMs, tracked = 0) {
  const row = state || newState();
  const day = Math.floor(nowMs / DAY_MS);
  return {
    lastScanCursor: row.cursor ? { ...row.cursor } : null,
    scanPassMs: row.pass.lastPassMs,
    scanPasses: row.pass.count,
    restockedToday: row.today.day === day ? row.today.restocked : 0,
    skipped: { ...row.skipped },
    errors: { ...row.errors },
    lastRestockAtMs: row.lastRestockAtMs,
    trackedLines: tracked,
  };
}

module.exports = {
  HOUR_MS, DAY_MS, PRUNE_BATCH, MAX_ENTRIES, BLOCKERS, REASON, KEYS,
  readConfig, lineKey, isRestockable, bestOrders, floorOf, priceLine, reseedID,
  newState, normalizeState, normalizeLines, trackedCount, isDue, recordRestock, prune, monitorRow,
};
