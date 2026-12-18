"use strict";

// b24 B2: faction order lifetimes for the economy's own expiry clock (bids in livingProcurementJournal,
// surplus asks in livingStationExchange), the 7-day spread for old long bids, and a TEST-ONLY short
// duration so a few-hour proof run can watch expiries and relists.
//
// EVEJS_LIVING_ECONOMY_ORDER_DURATION_TEST_MINUTES=N (1-1440) makes a 30-day faction order last N minutes
// (a 90-day relist 3N) on the economy's clock. The daemon order keeps its real day count, so the economy
// cancels a due test order itself. It is honoured only when the server runs from a source checkout (a
// `.git` entry at the repository root: test worktrees have one, a player install has none); anywhere else
// it is refused with one WARN and the real durations apply. It is not a config key on purpose: no
// profile can carry it.

const { readTestOnlyEnv, integerIn } = require("../testOnlyEnv");

const DAY_MS = 86_400_000;
const BASE_DAYS = 30;
// Owner 15 Nov (option 1): an old long bid runs out GRACE_DAYS after the first expiry-on pulse plus 0..SPREAD_DAYS by
// order ID, i.e. between day 30 and day 37. The other variant (end within the first week) is GRACE_DAYS = 0.
const GRACE_DAYS = 30;
const SPREAD_DAYS = 7;
const TEST_ENV = "EVEJS_LIVING_ECONOMY_ORDER_DURATION_TEST_MINUTES";

// Read once per process through the shared test-only gate (_secondary/testOnlyEnv.js: source checkout only).
let decided = null;
function testMinutes({ env = process.env, root, exists, warn } = {}) {
  if (decided !== null) return decided;
  decided = readTestOnlyEnv(TEST_ENV, { parse: integerIn(1, 1440), describe: "a whole number of minutes 1-1440",
    env, root, exists, warn }) || 0;
  return decided;
}

// The economy-clock lifetime of a faction order placed for `days` (30 or 90).
function lifetimeMs(days = BASE_DAYS) {
  const minutes = testMinutes();
  return minutes ? Math.round(minutes * 60_000 * days / BASE_DAYS) : days * DAY_MS;
}

// A stable 0..1 fraction from an order ID (FNV-1a, then the murmur3 finaliser so sequential IDs such as "41", "42"
// do not land next to each other): the same order lands on the same day after a restart.
function fractionOf(id) {
  let hash = 0x811c9dc5;
  for (const char of String(id)) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 0x01000193) >>> 0; }
  hash ^= hash >>> 16; hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13; hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return (hash >>> 0) / 0x100000000;
}

// The grace an old long bid gets from the first expiry-on pulse. In a test-duration run it scales like a lifetime
// (20 test minutes -> 20 min).
function graceMs() { return lifetimeMs(GRACE_DAYS); }
// Owner 15 Nov: old long faction bids run out spread over 7 days, not in one pulse, added to the grace. In a
// test-duration run the window scales the same way (20 test minutes -> 0 to 4.67 min).
function spreadMs(orderID) {
  return Math.floor(fractionOf(orderID) * lifetimeMs(SPREAD_DAYS));
}

module.exports = { lifetimeMs, graceMs, spreadMs, testMinutes, fractionOf, TEST_ENV, DAY_MS, GRACE_DAYS, SPREAD_DAYS,
  // Tests only: forget the once-per-process decision.
  resetForTests: () => { decided = null; } };
