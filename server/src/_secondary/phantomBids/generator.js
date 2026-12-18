"use strict";

// Phantom bids: the seeded cycle generator (plan section 0.2 and 0.3). Pure: no store, clock,
// daemon or world. rollCycle(salt, station, cycleNo) always gives the same answer, so a crash,
// a ceiling pause or a test can rebuild a cycle exactly.

const crypto = require("crypto");
const { createRng } = require("./rng");
const { bandOf, DAEMON_RARE_ROW_VALUE_ISK, DAEMON_RARE_ROW_MAX_QUANTITY } = require("./policy");

const BULK_KINDS = new Set(["ore", "ice", "gas", "mineral", "salvage"]);

function round2(value) {
  return Math.round(value * 100) / 100;
}

// Cycle length is its own stream: whether a station is active never changes when it re-rolls.
function cycleLengthMs({ salt, stationID, cycleNo, policy }) {
  const rng = createRng(salt, "len", stationID, cycleNo);
  return policy.cycleMinMs + Math.floor(rng.nextFloat() * (policy.cycleMaxMs - policy.cycleMinMs));
}

// First roll time after the service starts: one of `cohortCount` cohorts, so load is a trickle.
function initialOffsetMs({ salt, stationID, policy }) {
  const rng = createRng(salt, "cohort", stationID);
  const cohort = rng.int(0, policy.cohortCount - 1);
  return Math.floor((cohort + rng.nextFloat()) * policy.cohortStaggerMs);
}

function capClassOf(item, range) {
  if (item.grade === "special") return "special";
  if (item.grade === "mid") return "mid";
  return BULK_KINDS.has(range.kind) ? "bulk" : "common";
}

function fingerprintOf(rangeIDs, factors, policy) {
  const sorted = [...rangeIDs].sort((a, b) => a - b);
  const parts = sorted.map((id) => `${id}:${Math.round(factors[id] / policy.fingerprintStep)}`);
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);
}

function chooseRanges(rng, universe, policy, localRangeIDs, swapOut, rareStation) {
  const all = universe.ranges.filter((range) => rareStation || range.hasNonSpecial).map((range) => range.rangeID);
  const [minRanges, maxRanges] = policy.rangesPerStation;
  const wanted = Math.min(all.length, rng.int(Math.trunc(minRanges), Math.trunc(maxRanges)));
  const localPool = rng.shuffle(all.filter((id) => localRangeIDs && localRangeIDs.has(id)));
  const nLocal = Math.min(localPool.length, Math.round(wanted * policy.localShare));
  const chosen = localPool.slice(0, nLocal);
  const rest = rng.shuffle(all.filter((id) => !chosen.includes(id)));
  for (const id of rest) {
    if (chosen.length >= wanted) break;
    chosen.push(id);
  }
  if (swapOut) {
    // Last resort against a repeat: drop one range and take a different one.
    const spare = rest.filter((id) => !chosen.includes(id));
    if (spare.length > 0) chosen[chosen.length - 1] = spare[0];
  }
  return chosen;
}

// Concentrated mode only (maxRowsPerStation > 0): a station roll never sends more rows than the cap (Perf P1, 200).
// Whole ranges are dropped from the END of the chosen list (Market spec 9 Nov); rows inside a range are never cut.
// `rows` is still in chosen-range order here. Deterministic.
function capRows(rows, cap) {
  if (!(cap > 0) || rows.length <= cap) return;
  let keep = 0;
  while (keep < rows.length) {
    const rangeID = rows[keep].rangeID;
    let end = keep;
    while (end < rows.length && rows[end].rangeID === rangeID) end += 1;
    if (end > cap) break;
    keep = end;
  }
  rows.length = keep;
}

function buildRows({ rng, universe, policy, rangeIDs, band, rareStation }) {
  const rows = [];
  const factors = {};
  const seen = new Set();
  const securityFactor = policy.securityMultiplier[band];
  const [clampLo, clampHi] = policy.spreadClamp;
  for (const rangeID of rangeIDs) {
    const range = universe.rangeByID.get(rangeID);
    if (!range) continue;
    const spread = Math.min(clampHi, Math.max(clampLo, Math.exp(policy.spreadSigma * rng.normal())));
    factors[rangeID] = spread;
    const share = policy.itemShare[0] + rng.nextFloat() * (policy.itemShare[1] - policy.itemShare[0]);
    const count = Math.max(1, Math.min(policy.maxItemsPerRange, Math.round(share * range.items.length)));
    const picked = rng.shuffle(range.items).slice(0, count);
    for (const item of picked) {
      if (seen.has(item.typeID)) continue;
      // Rare loot is bought only at the few "rare stations" of a cycle.
      if (item.grade === "special" && !rareStation) continue;
      const jitter = 1 + policy.itemJitter * (2 * rng.nextFloat() - 1);
      // The ceiling is absolute: luck can never lift a bid above the anti-loop clamp.
      const price = round2(Math.min(item.base * spread * jitter * securityFactor, item.ceiling));
      if (!(price >= 0.01)) continue;
      const capClass = capClassOf(item, range);
      // go1q 74 (owner 6 Dec 2026): a raw ice-BLOCK row is 600 blocks. Ice products share range.kind
      // "ice" but are not blocks (volume 0.03-3 m3), so they keep the bulk cap and its 6 M ISK.
      const iceBlock = range.kind === "ice" && item.volume >= 1_000;
      const valueCap = iceBlock ? (policy.valueCapIskByKind?.ice ?? policy.valueCapIsk[capClass]) : policy.valueCapIsk[capClass];
      const volumeCap = iceBlock ? (policy.rowVolumeCapM3ByKind?.ice ?? policy.rowVolumeCapM3) : policy.rowVolumeCapM3;
      const cap = item.rowCapIsk > 0 ? Math.min(valueCap, item.rowCapIsk) : valueCap;
      let quantity = Math.floor(cap / price);
      if (capClass === "special") quantity = Math.min(policy.specialMaxQuantity, quantity);
      if (item.volume > 0) quantity = Math.min(quantity, Math.floor(volumeCap / item.volume));
      // N6: the market daemon refuses a row worth more than 25 M ISK with more than 2 units (and then the whole
      // station roll). Cap by value; a row that dear stays at the 2 units the daemon allows.
      if (price * quantity > DAEMON_RARE_ROW_VALUE_ISK) {
        quantity = Math.min(quantity, Math.max(DAEMON_RARE_ROW_MAX_QUANTITY, Math.floor(DAEMON_RARE_ROW_VALUE_ISK / price)));
        while (quantity > DAEMON_RARE_ROW_MAX_QUANTITY && price * quantity > DAEMON_RARE_ROW_VALUE_ISK) quantity -= 1;
      }
      if (quantity < 1) continue;
      seen.add(item.typeID);
      rows.push({ typeID: item.typeID, price, quantity, kind: range.kind, grade: item.grade, rangeID });
    }
  }
  capRows(rows, policy.maxRowsPerStation);
  rows.sort((a, b) => a.typeID - b.typeID);
  return { rows, factors };
}

/**
 * Roll one station's cycle.
 *   station            { stationID, security, class? }   class: hub|high|low|null (budget class)
 *   localRangeIDs      ranges that exist near the station (ores/ice/gas of its system or region)
 *   priorFingerprints  the station's last cycles; a roll that matches any is re-rolled
 *   forceActive        test hook: skip the pActive roll
 *   forceInactive      one station per solar system: a non-main station never carries bids
 */
function rollCycle({ salt, station, cycleNo, universe, policy, localRangeIDs = new Set(), priorFingerprints = [], forceActive = false, forceInactive = false }) {
  const stationID = station.stationID;
  const band = bandOf(station.security);
  const klass = station.class || band;
  const lengthMs = cycleLengthMs({ salt, stationID, cycleNo, policy });
  // Concentrated mode (b22 R1): the fixed market set decides, not a die. Legacy mode is untouched.
  const active = !forceInactive && (forceActive || (policy.concentrated
    ? station.member === true
    : createRng(salt, "active", stationID, cycleNo).chance(policy.pActive[band])));
  const base = { stationID, cycleNo, band, stationClass: klass, cycleLengthMs: lengthMs };
  if (!active || universe.ranges.length === 0) {
    return { ...base, active: false, rangeIDs: [], factors: {}, rows: [], fingerprint: null, budgetIsk: 0, rareStation: false, rerolls: 0 };
  }
  const history = new Set(priorFingerprints);
  // Fixed for the cycle (its own stream), so a retry or a rebuild never flips it.
  const rareStation = policy.concentrated
    ? station.rare === true
    : createRng(salt, "rare", stationID, cycleNo).chance(policy.rareStationShare);
  let result = null;
  // Plain re-rolls first (a different attempt number is a different stream); if every one repeats
  // (a tiny universe), swap one range per further attempt.
  const attempts = policy.rerollTries;
  for (let attempt = 0; attempt < attempts + 20; attempt += 1) {
    const rng = createRng(salt, "roll", stationID, cycleNo, attempt);
    const rangeIDs = chooseRanges(rng, universe, policy, localRangeIDs, attempt >= attempts, rareStation);
    const built = buildRows({ rng, universe, policy, rangeIDs, band, rareStation });
    const fingerprint = fingerprintOf(rangeIDs, built.factors, policy);
    result = { rangeIDs, built, fingerprint, rerolls: attempt };
    if (!history.has(fingerprint)) break;
  }
  const budgetRng = createRng(salt, "budget", stationID, cycleNo);
  const nominal = policy.stationBudgetIsk[klass] || policy.stationBudgetIsk[band];
  // The configured budgets are PER DAY (owner 03:10); a cycle lasts 24-48 h, so it carries that many days of it.
  const days = lengthMs / 86_400_000;
  const budgetIsk = Math.round(nominal * days * (1 + policy.budgetJitter * (2 * budgetRng.nextFloat() - 1)));
  return { ...base, active: true, rangeIDs: result.rangeIDs, factors: result.built.factors, rows: result.built.rows,
    fingerprint: result.fingerprint, budgetIsk, rareStation, rerolls: result.rerolls };
}

module.exports = { rollCycle, cycleLengthMs, initialOffsetMs, fingerprintOf };
