"use strict";

// Rates and caps for exotic-material accrual (#262), as pure arithmetic.
//
// Owner decisions, 2 Oct 2026:
//   X1  2x the "moderate" proposal. A reference faction (1,000 persistently
//       assigned pilots) accrues about 8 datacores per online day and one
//       decryptor per 6 online days.
//   X2  pirates accrue 3x the base faction-ingredient lane for their OWN
//       ingredient: 3 x (2 x 4) = 24 own NET Resonators per online day.
//   X4  relic loot accrues slowly, capped, at an authorized faction base.
// Owner decision, 4 Oct 2026: relic loot (the two rig salvage types) accrues
// 16 units per online day at reference size.
//
// Rates are ceilings per ONLINE day across the whole lane, never per item or
// station. There is no downtime payout, no backlog and no timeScale multiplier.

const DAY_MS = 86_400_000;
const POLICY_VERSION = "exotic-supply/1";
const REFERENCE_PILOTS = 1_000;
const COVER_DAYS = 28;
const REVIEW_INTERVAL_MS = 5 * 60_000;
// One review never counts more than an hour of online time, so a stage that
// was failing for a day cannot pay that day out in one lump when it recovers.
const MAX_REVIEW_ELAPSED_MS = 60 * 60_000;

// Owner, 6 Oct 2026 (#275): triple datacores while verifying invention.
// Owner, 8 Nov 2026 (#253): 6x, so datacores also reach players.
// Owner, 6 Dec 2026 (MINING-REACH r2): 10x (about 58 a day for a ~527-pilot faction) so a grounded
// 24305 fit's datacore bill (~1.7 attempts a day, four cores each) is covered; grounded bills are fed first.
// The live value is the config key livingEconomyDatacoreSupplyMultiplier (1-10); this constant is the DEFAULT
// and the fallback for a missing or invalid value. The 28-day cap follows the rate; every other lane is unchanged.
// 8 is the #262 reference rate for 1000 pilots.
const DATACORE_VERIFICATION_MULTIPLIER = 10;
const DATACORE_MULTIPLIER_MIN = 1;
const DATACORE_MULTIPLIER_MAX = 10;
function resolveDatacoreMultiplier(value) {
  const number = typeof value === "number" ? value : NaN;
  return Number.isFinite(number) && number >= DATACORE_MULTIPLIER_MIN && number <= DATACORE_MULTIPLIER_MAX
    ? number : DATACORE_VERIFICATION_MULTIPLIER;
}
// Owner, 8 Nov 2026 (#253): the datacores left for players are weighted to Quantum and Hydromagnetic Physics (3 each),
// every other datacore 1 (used by chooseTypes for the sale pile).
const SALE_WEIGHT_BY_NAME = Object.freeze({ "Datacore - Quantum Physics": 3, "Datacore - Hydromagnetic Physics": 3 });
function saleWeights(datacores) {
  return new Map([...datacores].map(core => [Number(core.typeID), SALE_WEIGHT_BY_NAME[core.name] || 1]));
}

// b22 C3 3b (#253, owner 9 Nov 2026): the datacore SALE PILE is up to livingEconomyDatacoreSalePileDays online days of the
// lane's daily rate (default 7, valid 0-28, 0 = no pile). An invalid or out-of-range value means the default (no clamp).
const SALE_PILE_DAYS_DEFAULT = 7;
function resolveSalePileDays(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 28 ? value : SALE_PILE_DAYS_DEFAULT;
}
function salePileCap(rate, days) {
  const cap = Math.ceil((Number(rate) || 0) * (Number(days) || 0) - 1e-9);
  return cap > 0 ? cap : 0;
}

const DAILY_RATE = Object.freeze({
  datacore: 8 * DATACORE_VERIFICATION_MULTIPLIER,
  decryptor: 1 / 6,
  ownIngredient: 24,
  relicLoot: 16,
});

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// b24 proof run (TEST ONLY): EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER=N (1-1000) makes the datacore lane
// accrue N times faster through the same review, bills-first order and lot credits, so a few-hour run sees a sale pile
// and a faction datacore ask. Honoured only in a source checkout (testOnlyEnv); unset = 1, no log, no effect.
const DATACORE_ACCRUAL_TEST_ENV = "EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER";
// The shared gate logs once per read, so the answer is read once per process and kept.
let datacoreAccrualTestDecided = null;
function datacoreAccrualTestMultiplier(options = {}) {
  if (datacoreAccrualTestDecided !== null) return datacoreAccrualTestDecided;
  const gate = require("../testOnlyEnv");
  datacoreAccrualTestDecided = gate.readTestOnlyEnv(DATACORE_ACCRUAL_TEST_ENV,
    { parse: gate.integerIn(1, 1000), describe: "a whole number 1-1000", ...options }) || 1;
  return datacoreAccrualTestDecided;
}

// Bounded faction-size factor: zero without a roster, otherwise
// clamp(sqrt(pilots / 1000), 0.25, 2).
function sizeFactor(pilots) {
  const count = Number(pilots);
  if (!Number.isFinite(count) || count <= 0) return 0;
  return clamp(Math.sqrt(count / REFERENCE_PILOTS), 0.25, 2);
}

// Units per online day for one faction lane. Empires have no own-ingredient
// consumer (no navy resonator exists), so that lane pays nothing for them.
function dailyRate(lane, { pilots = 0, pirate = false, datacoreMultiplier } = {}) {
  if (!Object.prototype.hasOwnProperty.call(DAILY_RATE, lane)) return 0;
  if (lane === "ownIngredient" && !pirate) return 0;
  const base = lane === "datacore" ? 8 * resolveDatacoreMultiplier(datacoreMultiplier) : DAILY_RATE[lane];
  return base * sizeFactor(pilots);
}

// The larger of one indivisible consumer lot and 28 online days of the rate.
// A lane without rate has no cap room at all: dormant inventory gets no
// speculative reserve.
function laneCap(lane, { pilots = 0, pirate = false, lotFloor = 1, datacoreMultiplier } = {}) {
  const rate = dailyRate(lane, { pilots, pirate, datacoreMultiplier });
  if (rate <= 0) return 0;
  return Math.max(Math.max(1, Math.ceil(Number(lotFloor) || 1)), Math.ceil(rate * COVER_DAYS));
}

// Advances one lane by `elapsedMs` of online time. Returns whole units to
// credit now and the fractional progress to keep. Progress never accumulates
// past the cap room, and a lane with no consumer, no rate or no room discards
// its potential output instead of banking it.
function advance({ progress = 0, elapsedMs = 0, rate = 0, cap = 0, held = 0, hasDemand = true }) {
  const elapsed = clamp(Number(elapsedMs) || 0, 0, MAX_REVIEW_ELAPSED_MS);
  const room = Math.max(0, Math.floor(cap) - Math.max(0, Math.floor(held)));
  const potential = rate * elapsed / DAY_MS;
  if (!hasDemand) return { units: 0, progress: 0, discarded: potential + progress, reason: "NO_CONSUMER" };
  if (rate <= 0) return { units: 0, progress: 0, discarded: progress, reason: "NO_RATE" };
  if (room <= 0) return { units: 0, progress: 0, discarded: potential + progress, reason: "CAP_FULL" };
  const total = Math.max(0, Number(progress) || 0) + potential;
  // The epsilon keeps a sum of exact fractions (six 1/6ths) from flooring to 0.
  const units = Math.min(Math.floor(total + 1e-9), room);
  if (units >= room) {
    // The lane is now full: the remainder would be a backlog. Discard it.
    return { units, progress: 0, discarded: total - units, reason: "CAP_REACHED" };
  }
  return { units, progress: Math.max(0, total - units), discarded: 0, reason: units > 0 ? "CREDITED" : "ACCRUING" };
}

// Spreads `units` over the lane's types by their consumer weight. Each unit
// goes to the type whose holding is lowest relative to its weight; ties break
// on type ID, so the same inputs always choose the same items.
function chooseTypes(units, weights, held) {
  const entries = [...weights].filter(([, weight]) => Number(weight) > 0)
    .map(([typeID, weight]) => ({ typeID: Number(typeID), weight: Number(weight) }))
    .sort((left, right) => left.typeID - right.typeID);
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  if (!(units > 0) || total <= 0) return [];
  const assigned = new Map();
  for (let unit = 0; unit < units; unit += 1) {
    let best = null;
    let bestFill = Infinity;
    for (const entry of entries) {
      const fill = (Number(held.get(entry.typeID) || 0) + (assigned.get(entry.typeID) || 0) + 1) / entry.weight;
      if (fill < bestFill) { best = entry; bestFill = fill; }
    }
    assigned.set(best.typeID, (assigned.get(best.typeID) || 0) + 1);
  }
  return [...assigned].map(([typeID, quantity]) => ({ typeID, quantity })).sort((a, b) => a.typeID - b.typeID);
}

module.exports = {
  DAY_MS, POLICY_VERSION, REFERENCE_PILOTS, COVER_DAYS, REVIEW_INTERVAL_MS, MAX_REVIEW_ELAPSED_MS, DAILY_RATE,
  DATACORE_VERIFICATION_MULTIPLIER, DATACORE_MULTIPLIER_MIN, DATACORE_MULTIPLIER_MAX, resolveDatacoreMultiplier, saleWeights,
  SALE_PILE_DAYS_DEFAULT, resolveSalePileDays, salePileCap,
  sizeFactor, dailyRate, laneCap, advance, chooseTypes,
  DATACORE_ACCRUAL_TEST_ENV, datacoreAccrualTestMultiplier,
  // Tests only: forget the once-per-process test multiplier decision.
  resetDatacoreAccrualTestForTests: () => { datacoreAccrualTestDecided = null; },
};
