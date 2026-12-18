"use strict";

// Phantom bids: every tunable in one place, with safe defaults. The feature is OFF until the
// owner says GO. Values are the plan's section 0 starting points, with the owner's 03:00 ruling
// (world limit about 10 billion ISK/day) applied; P2's research
// (internal-docs/RESEARCH-phantom-prices-loot-20261107.md) replaces the caps where it differs.

const { normalizeSetConfig } = require("./marketSet");
const { readFollowConfig } = require("./follow");

const HOUR = 3_600_000;
const DAY = 86_400_000;

// N6 (15 Dec 2026): the market daemon's own row rule, copied from
// externalservices/market-server/src/state/phantom_buy.rs (RARE_ROW_VALUE, MAX_RARE_ROW_QUANTITY): a row worth MORE
// than this may hold at most that many units, else ReplaceSeedBuyOrders is refused "seed_buy:value_too_high" and the
// whole station roll is postponed. The generator never builds such a row. Not a tunable; the daemon constant is
// compiled in. tests/phantomBidsDaemonRule.test.js fails if the two copies differ.
const DAEMON_RARE_ROW_VALUE_ISK = 25_000_000;
const DAEMON_RARE_ROW_MAX_QUANTITY = 2;

const DEFAULTS = Object.freeze({
  enabled: false,
  // Chance a station carries a bid set in a cycle, by security band.
  pActive: Object.freeze({ high: 0.30, low: 0.22, null: 0.15 }),
  // ~84 rows per station and ~114k rows world-wide with P2's universe (coordinator decision: the plan's row volume, 60-100 rows).
  rangesPerStation: Object.freeze([12, 20]),
  // Share of a station's ranges drawn from ranges that exist near it (the rest are uniform).
  localShare: 0.5,
  itemShare: Object.freeze([0.4, 1.0]),
  maxItemsPerRange: 40,
  // Per (station, range, cycle) price factor exp(N(0, sigma)), clamped; then per-item jitter.
  spreadSigma: 0.12,
  spreadClamp: Object.freeze([0.75, 1.25]),
  itemJitter: 0.05,
  securityMultiplier: Object.freeze({ high: 1, low: 0.9, null: 0.8 }),
  // Cycle length per station: uniform in [min, max].
  cycleMinMs: 24 * HOUR,
  cycleMaxMs: 48 * HOUR,
  cohortCount: 24,
  cohortStaggerMs: 5 * 60_000,
  maxRollsPerTick: 5,
  maxRestoresPerTick: 20,
  // Pause between two daemon writes of one tick, so a batch of rolls never monopolises the daemon (player fills wait behind writes).
  rollSpacingMs: 250,
  tickMs: 5_000,
  // Value caps per order row (quantity = floor(cap / bid)); P2's research numbers
  // (internal-docs/RESEARCH-phantom-prices-loot-20261107.md section 5.2).
  valueCapIsk: Object.freeze({ bulk: 6_000_000, common: 2_000_000, mid: 20_000_000, special: 1_000_000_000 }),
  specialMaxQuantity: 2,
  // A row never buys more than an Orca-class hold of the item (blocks the 1.2 M m3 ice stack).
  rowVolumeCapM3: 60_000,
  // Owner 6 Dec 2026 (go1q 74): a raw ice-block row is 600 blocks, not 60. The by-kind caps apply to
  // volume-1000 ice BLOCKS only; ice products (same range kind, vol 0.03-3) keep the bulk 6 M ISK cap.
  rowVolumeCapM3ByKind: Object.freeze({ ice: 600_000 }),
  // N6: this cap alone would allow 600 dear blocks (35-71 M a row), but the daemon refuses a row over 25 M with more
  // than 2 units, so the generator also caps by DAEMON_RARE_ROW_VALUE_ISK: 600 blocks where the value allows (ice up to
  // ~41 k a block), about 210-420 for the dear ice.
  valueCapIskByKind: Object.freeze({ ice: 72_000_000 }),
  // Station budget PER DAY, scaled to the 24-48 h cycle (spent -> its normal bids are zeroed until the next roll); drawn +-25% at roll time.
  stationBudgetIsk: Object.freeze({ hub: 40_000_000, high: 8_000_000, low: 12_000_000, null: 20_000_000 }),
  budgetJitter: 0.25,
  // Rare loot (special-grade: faction, deadspace, officer, overseer, ghost parts) has its own lane inside
  // the world ceiling, so a 190 M rare sale is not blocked by an 8 M station budget and cannot eat the day.
  rareStationShare: 0.10,
  // Rare rows bypass the station budget: at most this many rare sales per station per cycle, and per player per day.
  rareSalesPerStationCycle: 1,
  rareSalesPerPlayerDay: 1,
  rareDailyCapIsk: 2_000_000_000,
  playerRareDailyCapIsk: 1_000_000_000,
  playerDailyCapIsk: 400_000_000,
  worldDailyCapIsk: 10_000_000_000,
  worldWarnRatio: 0.8,
  playerShareWarn: 0.2,
  // Row price falls with the share sold: 1 - strength * sold/initial, never below floor.
  decayStrength: 0.4,
  decayFloor: 0.6,
  fingerprintHistory: 8,
  fingerprintStep: 0.02,
  rerollTries: 8,
});

// b22 R1: with the fixed market set (concentrated mode) fewer stations carry more bids, so the per-station
// variety and daily budgets are higher; the world and player caps are unchanged. Legacy mode keeps DEFAULTS.
const CONCENTRATED_DEFAULTS = Object.freeze({
  rangesPerStation: Object.freeze([24, 40]),
  maxRowsPerStation: 200, // Perf P1: rows per station roll
  stationBudgetIsk: Object.freeze({ hub: 100_000_000, high: 20_000_000, low: 30_000_000, null: 50_000_000 }),
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finite(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function positive(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function probability(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(1, Math.max(0, numeric));
}

function mergeKeyed(defaults, given, normalize) {
  const out = {};
  for (const key of Object.keys(defaults)) {
    out[key] = normalize(isPlainObject(given) ? given[key] : undefined, defaults[key]);
  }
  return Object.freeze(out);
}

function pair(value, fallback, minValue = 0) {
  if (!Array.isArray(value) || value.length !== 2) return fallback;
  const lo = finite(value[0], NaN), hi = finite(value[1], NaN);
  if (!(lo >= minValue) || !(hi >= lo)) return fallback;
  return Object.freeze([lo, hi]);
}

function normalizePolicy(raw = {}) {
  const given = isPlainObject(raw) ? raw : {};
  const cycleMinMs = positive(given.cycleMinMs, DEFAULTS.cycleMinMs);
  const cycleMaxMs = Math.max(cycleMinMs, positive(given.cycleMaxMs, DEFAULTS.cycleMaxMs));
  const concentrated = given.concentrated === true;
  const modeDefaults = concentrated ? CONCENTRATED_DEFAULTS : DEFAULTS;
  const marketSet = normalizeSetConfig(isPlainObject(given.marketSet) ? given.marketSet : {});
  return Object.freeze({
    enabled: given.enabled === true,
    concentrated,
    marketSet: Object.freeze({ min: marketSet.min, share: marketSet.share, max: marketSet.max, rare: marketSet.rare }),
    maxRowsPerStation: concentrated ? Math.max(1, Math.trunc(positive(given.maxRowsPerStation, CONCENTRATED_DEFAULTS.maxRowsPerStation))) : 0,
    configWarnings: Object.freeze(marketSet.warnings),
    pActive: mergeKeyed(DEFAULTS.pActive, given.pActive, probability),
    rangesPerStation: pair(given.rangesPerStation, modeDefaults.rangesPerStation, 1),
    localShare: probability(given.localShare, DEFAULTS.localShare),
    itemShare: pair(given.itemShare, DEFAULTS.itemShare, 0),
    maxItemsPerRange: Math.max(1, Math.trunc(positive(given.maxItemsPerRange, DEFAULTS.maxItemsPerRange))),
    spreadSigma: Math.max(0, finite(given.spreadSigma, DEFAULTS.spreadSigma)),
    spreadClamp: pair(given.spreadClamp, DEFAULTS.spreadClamp, 0.01),
    itemJitter: Math.max(0, finite(given.itemJitter, DEFAULTS.itemJitter)),
    securityMultiplier: mergeKeyed(DEFAULTS.securityMultiplier, given.securityMultiplier, positive),
    cycleMinMs,
    cycleMaxMs,
    cohortCount: Math.max(1, Math.trunc(positive(given.cohortCount, DEFAULTS.cohortCount))),
    cohortStaggerMs: Math.max(0, finite(given.cohortStaggerMs, DEFAULTS.cohortStaggerMs)),
    maxRollsPerTick: Math.max(1, Math.trunc(positive(given.maxRollsPerTick, DEFAULTS.maxRollsPerTick))),
    maxRestoresPerTick: Math.max(1, Math.trunc(positive(given.maxRestoresPerTick, DEFAULTS.maxRestoresPerTick))),
    rollSpacingMs: Math.max(0, Math.trunc(finite(given.rollSpacingMs, DEFAULTS.rollSpacingMs))),
    tickMs: Math.max(1_000, Math.trunc(positive(given.tickMs, DEFAULTS.tickMs))),
    valueCapIsk: mergeKeyed(DEFAULTS.valueCapIsk, given.valueCapIsk, positive),
    specialMaxQuantity: Math.max(1, Math.trunc(positive(given.specialMaxQuantity, DEFAULTS.specialMaxQuantity))),
    rowVolumeCapM3: positive(given.rowVolumeCapM3, DEFAULTS.rowVolumeCapM3),
    rowVolumeCapM3ByKind: mergeKeyed(DEFAULTS.rowVolumeCapM3ByKind, given.rowVolumeCapM3ByKind, positive),
    valueCapIskByKind: mergeKeyed(DEFAULTS.valueCapIskByKind, given.valueCapIskByKind, positive),
    rareStationShare: probability(given.rareStationShare, DEFAULTS.rareStationShare),
    rareSalesPerStationCycle: Math.max(1, Math.trunc(positive(given.rareSalesPerStationCycle, DEFAULTS.rareSalesPerStationCycle))),
    rareSalesPerPlayerDay: Math.max(1, Math.trunc(positive(given.rareSalesPerPlayerDay, DEFAULTS.rareSalesPerPlayerDay))),
    rareDailyCapIsk: positive(given.rareDailyCapIsk, DEFAULTS.rareDailyCapIsk),
    playerRareDailyCapIsk: positive(given.playerRareDailyCapIsk, DEFAULTS.playerRareDailyCapIsk),
    stationBudgetIsk: mergeKeyed(modeDefaults.stationBudgetIsk, given.stationBudgetIsk, positive),
    budgetJitter: Math.min(0.9, Math.max(0, finite(given.budgetJitter, DEFAULTS.budgetJitter))),
    playerDailyCapIsk: positive(given.playerDailyCapIsk, DEFAULTS.playerDailyCapIsk),
    worldDailyCapIsk: positive(given.worldDailyCapIsk, DEFAULTS.worldDailyCapIsk),
    worldWarnRatio: probability(given.worldWarnRatio, DEFAULTS.worldWarnRatio),
    playerShareWarn: probability(given.playerShareWarn, DEFAULTS.playerShareWarn),
    decayStrength: probability(given.decayStrength, DEFAULTS.decayStrength),
    decayFloor: Math.max(0.01, probability(given.decayFloor, DEFAULTS.decayFloor)),
    fingerprintHistory: Math.max(1, Math.trunc(positive(given.fingerprintHistory, DEFAULTS.fingerprintHistory))),
    fingerprintStep: positive(given.fingerprintStep, DEFAULTS.fingerprintStep),
    rerollTries: Math.max(1, Math.trunc(positive(given.rerollTries, DEFAULTS.rerollTries))),
    // b23 C2 price-follow (follow.js); its own keys, read the same way as the R2 restock keys.
    follow: isPlainObject(given.follow) ? given.follow : readFollowConfig({}),
  });
}

// config/xeve.json section "phantomBids" -> policy. Every key is optional.
function policyFromConfig(config = {}) {
  const c = isPlainObject(config) ? config : {};
  const concentrated = c.phantomBidsConcentrated === true;
  // The schema's defaults are the concentrated numbers. With the switch off, a key still at that default means
  // "not set", so the fallback keeps today's numbers (12-20 ranges, 40/8/12/20 M budgets).
  const budget = (value, key) => (!concentrated && value === CONCENTRATED_DEFAULTS.stationBudgetIsk[key] ? undefined : value);
  const rangesGiven = c.phantomBidsRangesPerStationMin !== undefined && c.phantomBidsRangesPerStationMax !== undefined;
  const rangesAreDefault = !concentrated && c.phantomBidsRangesPerStationMin === CONCENTRATED_DEFAULTS.rangesPerStation[0] &&
    c.phantomBidsRangesPerStationMax === CONCENTRATED_DEFAULTS.rangesPerStation[1];
  return normalizePolicy({
    enabled: c.phantomBidsEnabled === true,
    concentrated,
    marketSet: { min: c.phantomBidsStationsPerRegionMin, share: c.phantomBidsStationsPerRegionShare,
      max: c.phantomBidsStationsPerRegionMax, rare: c.phantomBidsRareStationsPerRegion },
    worldDailyCapIsk: c.phantomBidsWorldDailyCapIsk,
    playerDailyCapIsk: c.phantomBidsPlayerDailyCapIsk,
    maxRollsPerTick: c.phantomBidsMaxRollsPerTick,
    tickMs: c.phantomBidsTickMs,
    rollSpacingMs: c.phantomBidsRollSpacingMs,
    pActive: { high: c.phantomBidsPActiveHigh, low: c.phantomBidsPActiveLow, null: c.phantomBidsPActiveNull },
    stationBudgetIsk: {
      hub: budget(c.phantomBidsStationBudgetHubIsk, "hub"), high: budget(c.phantomBidsStationBudgetHighIsk, "high"),
      low: budget(c.phantomBidsStationBudgetLowIsk, "low"), null: budget(c.phantomBidsStationBudgetNullIsk, "null"),
    },
    valueCapIsk: {
      common: c.phantomBidsValueCapCommonIsk, bulk: c.phantomBidsValueCapBulkIsk,
      mid: c.phantomBidsValueCapMidIsk, special: c.phantomBidsValueCapSpecialIsk,
    },
    specialMaxQuantity: c.phantomBidsSpecialMaxQuantity,
    rangesPerStation: rangesGiven && !rangesAreDefault
      ? [c.phantomBidsRangesPerStationMin, c.phantomBidsRangesPerStationMax] : undefined,
    rowVolumeCapM3: c.phantomBidsRowVolumeCapM3,
    rareStationShare: c.phantomBidsRareStationShare,
    rareSalesPerStationCycle: c.phantomBidsRareSalesPerStationCycle,
    rareSalesPerPlayerDay: c.phantomBidsRareSalesPerPlayerDay,
    rareDailyCapIsk: c.phantomBidsRareDailyCapIsk,
    playerRareDailyCapIsk: c.phantomBidsPlayerRareDailyCapIsk,
    decayStrength: c.phantomBidsDecayStrength,
    decayFloor: c.phantomBidsDecayFloor,
    follow: readFollowConfig(c),
  });
}

// Security band as the player knows it: 0.45+ is high-sec, above zero is low-sec.
function bandOf(security) {
  const value = Number(security);
  if (value >= 0.45) return "high";
  if (value >= 0.05) return "low";
  return "null";
}

// Budget class: a trade hub, or the security band.
function stationClassOf(station, hubStationIDs) {
  if (hubStationIDs && hubStationIDs.has(Number(station && station.stationID))) return "hub";
  return bandOf(station && station.security);
}

module.exports = { DAEMON_RARE_ROW_VALUE_ISK, DAEMON_RARE_ROW_MAX_QUANTITY, DEFAULTS, HOUR, DAY, normalizePolicy, policyFromConfig, bandOf, stationClassOf };
