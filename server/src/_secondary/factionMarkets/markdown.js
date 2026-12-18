"use strict";

// b25 L1 (market later phase A): dead-stock markdown of faction surplus asks.
// Design: internal-docs/reviewers/market/DESIGN-b25-L1-hauler-imports-20261115.md section 5.
//
// An open surplus ask whose remaining quantity has not dropped for 7 days of world time steps its REFERENCE about 10%
// down (cancel now; the next review relists through the normal pricing on that reference), at most 5 steps, never
// below its floors. The stored level is a pricing input, never a final price (market review 15 Nov, must-fix 1).
// Behind livingEconomyDeadStockMarkdownEnabled (default off, needs surplus sales): with the switch off the review
// never creates this object, so no entry is written and every price follows the old rules.
//
// State: runtimeState.factionMarkets.markdowns[faction:station:type] =
//   { tradeID, remaining, sinceMs, level, reference, seenAtMs }
// It moves no money and no goods: the cancel and the relist are the exchange's own sagas.

const { readTestOnlyEnv, integerIn } = require("../testOnlyEnv");

const DAY_MS = 86_400_000;
const IDLE_MS = 7 * DAY_MS;
const STEP = 0.1;
const MAX_LEVEL = 5;
// The valuation band's low edge (livingStationValuation keeps 0.5x-2x the reference).
const ANCHOR_FLOOR = 0.5;
const MAX_ENTRIES = 512;
const FORGET_MS = 30 * DAY_MS;
const PRUNE_BATCH = 32;
const TEST_ENV = "EVEJS_LIVING_ECONOMY_MARKDOWN_IDLE_TEST_MINUTES";

// TEST ONLY: N minutes (1-1440) replace the 7 idle days in a staged world run; source checkout only, read once.
let decided = null;
function idleMs({ env = process.env, root, exists, warn } = {}) {
  if (decided === null) {
    decided = readTestOnlyEnv(TEST_ENV, { parse: integerIn(1, 1440), describe: "a whole number of minutes 1-1440",
      env, root, exists, warn }) || 0;
  }
  return decided ? decided * 60_000 : IDLE_MS;
}

// The ask's creation time as its idle clock start. 0 is a real time (world clock start); only a missing or
// non-numeric value falls back to now. (`Number(x) || nowMs` treated 0 as missing: such an ask never went idle.)
const createdAt = (sell, nowMs) => {
  const raw = sell?.createdAtMs;
  const value = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) ? value : nowMs;
};

const roundCents = value => Math.round(Number(value) * 100) / 100;
const ceilCents = value => Math.ceil(Number(value) * 100 - 1e-6) / 100;

// The lowest REFERENCE a marked-down chain may use (review must-fix 1/2): the band's low edge, the phantom floor while
// phantom bids are on, and the cost basis after fees (D13: bought units, imports included, never sell at a loss). The
// normal pricing (buy-back test, deep-bid floor x 1.02, under-bid cancel, band) still runs on top of it every review.
function floorReference({ anchor, phantomFloor = 0, basisUnitISK = 0, rates }) {
  const keep = 1 - Number(rates?.broker || 0) - Number(rates?.tax || 0);
  const cost = basisUnitISK > 0 && keep > 0 ? basisUnitISK / keep : 0;
  return ceilCents(Math.max(ANCHOR_FLOOR * Number(anchor || 0), phantomFloor, cost, 0.01));
}

function createMarkdown({ state, nowMs, idle = idleMs() }) {
  const markets = state.factionMarkets ||= {};
  const entries = markets.markdowns ||= {};

  // Watch one open surplus ask. Returns the entry (created on first sight), or null when the map is full.
  function observe(key, sell) {
    let entry = entries[key];
    if (!entry) {
      if (Object.keys(entries).length >= MAX_ENTRIES) return null;
      entry = entries[key] = { tradeID: sell.tradeID, remaining: sell.remainingQuantity,
        sinceMs: createdAt(sell, nowMs), level: 0, reference: 0, seenAtMs: nowMs };
    }
    if (entry.tradeID !== sell.tradeID) {
      // A relist (markdown or any other): its own idle time starts at its creation.
      entry.tradeID = sell.tradeID; entry.remaining = sell.remainingQuantity;
      entry.sinceMs = createdAt(sell, nowMs);
    } else if (sell.remainingQuantity < entry.remaining) {
      // A fill: the ask is selling, the idle clock starts again (the level stays: that price works).
      entry.remaining = sell.remainingQuantity; entry.sinceMs = nowMs;
    }
    // A clock that went backwards never makes an ask look idle.
    if (entry.sinceMs > nowMs) entry.sinceMs = nowMs;
    entry.seenAtMs = nowMs;
    return entry;
  }

  // Idle long enough for one more step (and steps left)?
  const idleDue = entry => Boolean(entry) && entry.level < MAX_LEVEL && nowMs - entry.sinceMs >= idle;

  // The next step's reference: ~10% under the one in use, never under the floor; null when it cannot go lower.
  function nextReference(current, floor) {
    const next = Math.max(floor, roundCents(Number(current) * (1 - STEP)));
    return next < Number(current) - 0.005 ? next : null;
  }

  // Record the step BEFORE the cancel: the cancel's checkpoint persists it, so a restart relists at this level once.
  function step(entry, reference) {
    entry.level += 1; entry.reference = reference; entry.sinceMs = nowMs; entry.tradeID = null;
  }

  // The reference a listing or reprice of this key uses while the switch is on: the marked-down level (never above
  // today's normal reference), and never below the floor (cost basis included) at EVERY listing and reprice.
  function reference(key, base, floor) {
    const marked = entries[key]?.reference > 0 ? Math.min(entries[key].reference, base) : base;
    return Math.max(marked, floor);
  }

  // Nothing listed and nothing left to list: the next surplus lists at the normal price.
  function clear(key) { delete entries[key]; }

  function prune() {
    let removed = 0;
    for (const [key, entry] of Object.entries(entries)) {
      if (removed >= PRUNE_BATCH) break;
      const seen = Number(entry?.seenAtMs);
      if (!(seen <= nowMs) || nowMs - seen > FORGET_MS) { delete entries[key]; removed++; }
    }
    return removed;
  }

  return { observe, idleDue, nextReference, step, reference, clear, prune, entries, idle };
}

module.exports = { createMarkdown, floorReference, idleMs, IDLE_MS, STEP, MAX_LEVEL, ANCHOR_FLOOR, MAX_ENTRIES, FORGET_MS,
  PRUNE_BATCH, TEST_ENV,
  // Tests only.
  resetForTests: () => { decided = null; } };
