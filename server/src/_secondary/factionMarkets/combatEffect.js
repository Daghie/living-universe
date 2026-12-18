"use strict";

// Market lane C measurement (owner Q3, 7 Dec 2026: "test the effects as I fear this will limit combat
// by a lot"). A PURE counter and comparison: one sample of NPC combat activity beside the trade-war
// state, and the rule that turns a wars-ON run and a wars-OFF run of the same seed into one verdict.
//
// Read-only by construction. `sample` only reads the LU runtime state the conflict engine already keeps
// (its cumulative metric counters and the flights' family field) and the war-spend block warStatus.js
// projects; it writes nothing and is never read back by the engine. The hourly pulse stage
// (22-tradeWarCombatSample.js) logs one sample per sim hour; tools/markets-combat-effect.js turns two
// logs into the comparison below.
//
// Why these numbers: the fear is that the war's budget and premium bids pull pilots and ISK away from
// patrol/hunt work, so the question is whether the fights still happen at the same rate. Engagements
// scheduled and resolved, hull losses inside them, and police responses are the fight rate; patrol and
// pirate wings are the standing combat population. Trade-war spend is on the other side of the same
// sample so the two can be read together.
//
// Pass/fail (PROPOSED to the owner in MARKETS-COMBAT-EFFECT-PLAN-20261207.md): with at least 24 sim
// hours and 6 samples on each side and a non-empty OFF baseline,
//   * LIMITS COMBAT A LOT  - combined combat index (resolved + hull losses + responses dispatched) below
//     70% of OFF, or resolved/hour or hull losses/hour below 50% of OFF;
//   * NOTICEABLE          - combined index below 90%, or any single fight metric below 70%;
//   * NO MATERIAL LIMIT   - combined index at 90% or more and no single metric below 70%.
// A shorter run, too few samples, or an OFF baseline with no fights is INCONCLUSIVE, never a pass.
//
// Per faction and side (owner 9 Dec 2026 12:11): the sample line also carries ships destroyed per faction
// and per side of the trade war, and the fights per game hour. The source is the runtime's own ship-loss
// log (state.shipLossLog, written by recordShipLossTelemetry for every conflict and physical loss), read
// by a process-local LOSS TRACKER; nothing new hooks into combat. A loss is classed by the wars open when
// it happened: "warAttacker" = the lost ship's faction was the campaign's factionID, "warDefender" = it was
// the campaign's enemyFactionID, "notInWar" = neither. A faction on both sides of open wars counts once, as
// attacker. The tracker's counts start at zero when the sampler starts (the backlog in the log is the
// baseline), so a run reads them as deltas like every other cumulative counter. The extra fields only
// APPEND to the line; the verdict rule above does not read them.

const HOUR_MS = 3_600_000;
const MIN_HOURS = 24;
const MIN_SAMPLES = 6;
const LIMITS_INDEX_RATIO = 0.70;
const LIMITS_STRONG_RATIO = 0.50;
const NO_LIMIT_INDEX_RATIO = 0.90;
const NO_LIMIT_METRIC_RATIO = 0.70;

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const ratio = (on, off) => (off > 0 ? on / off : null);

// patrol = police wings; hunt = pirate wings (the two families that exist to fight).
function flightCounts(livingState) {
  const counts = { patrolFlights: 0, huntFlights: 0 };
  for (const flight of Object.values((livingState && livingState.flights) || {})) {
    const family = String((flight && flight.family) || "");
    if (family === "police") counts.patrolFlights += 1;
    else if (family === "pirate") counts.huntFlights += 1;
  }
  return counts;
}

// The conflict engine's cumulative counters. Top-level keys are the ones ensureState declares; hull
// losses live per campaign (the conflict metrics table sums them).
function conflictCounters(livingState) {
  const metrics = livingState && livingState.metrics && typeof livingState.metrics === "object"
    ? livingState.metrics : {};
  const campaigns = metrics.campaigns && typeof metrics.campaigns === "object" ? metrics.campaigns : {};
  let shipLosses = 0;
  for (const row of Object.values(campaigns)) shipLosses += positive(row && row.shipLosses);
  return {
    encountersScheduled: positive(metrics.encountersScheduled),
    encountersResolved: positive(metrics.encountersResolved),
    encountersCalledOff: positive(metrics.encountersCalledOff),
    responsesDispatched: positive(metrics.responsesDispatched),
    responsesArrived: positive(metrics.responsesArrived),
    shipLosses,
  };
}

const LOSS_LOG_LIMIT = 500; // livingUniverseInspector SHIP_LOSS_LOG_LIMIT
const SIDES = ["warAttacker", "warDefender", "notInWar"];
const zeroSides = () => ({ warAttacker: 0, warDefender: 0, notInWar: 0 });

// Which side of the trade war a loss at `atMs` was on for a ship of `factionID`. A campaign covers the loss
// when it opened before it and was still open then (closed campaigns count up to their closedAtMs; a closed
// row with no closedAtMs is left out rather than guessed at).
function sideOf(factionID, atMs, campaigns) {
  const faction = positive(factionID);
  let defender = false;
  if (faction) {
    for (const campaign of campaigns || []) {
      if (!campaign) continue;
      const open = String(campaign.status || "") === "open";
      const closedAt = positive(campaign.closedAtMs);
      if (!(positive(campaign.openedAtMs) <= atMs && (open || (closedAt > 0 && atMs <= closedAt)))) continue;
      if (positive(campaign.factionID) === faction) return "warAttacker";
      if (positive(campaign.enemyFactionID) === faction) defender = true;
    }
  }
  return defender ? "warDefender" : "notInWar";
}

// The process-local loss counter behind the per-faction / per-side fields. `ingest(shipLossLog, campaigns)`
// classes each loss it has not seen yet (the first call only records the baseline); `snapshot()` returns the
// cumulative counts, the counts since the previous snapshot, and the resolved fights per hour since then.
function createLossTracker() {
  let baselined = false, watermark = 0, seenAtMark = new Set();
  let byFaction = {}, bySide = zeroSides(), overflows = 0;
  let prev = { byFaction: {}, bySide: zeroSides(), atMs: 0, resolved: 0 };
  const keyOf = row => `${row.lostAtMs}|${row.actorID}|${row.encounterID || ""}`;
  const clone = map => ({ ...map });
  const delta = (now, before) => {
    const out = {};
    for (const [key, value] of Object.entries(now)) {
      const diff = value - (before[key] || 0);
      if (diff > 0) out[key] = diff;
    }
    return out;
  };
  return {
    ingest(log, campaigns) {
      const rows = (Array.isArray(log) ? log : []).filter(row => row && positive(row.lostAtMs) > 0);
      if (!baselined) {
        baselined = true;
        for (const row of rows) {
          const at = positive(row.lostAtMs);
          if (at > watermark) { watermark = at; seenAtMark = new Set(); }
          if (at === watermark) seenAtMark.add(keyOf(row));
        }
        return;
      }
      const fresh = rows.filter(row => {
        const at = positive(row.lostAtMs);
        return at > watermark || (at === watermark && !seenAtMark.has(keyOf(row)));
      });
      // The log keeps its newest 500 rows: if every row in it is new, older new rows may have fallen off.
      if (rows.length >= LOSS_LOG_LIMIT && fresh.length === rows.length) overflows += 1;
      for (const row of fresh) {
        const at = positive(row.lostAtMs);
        const faction = String(positive(row.factionID));
        byFaction[faction] = (byFaction[faction] || 0) + 1;
        bySide[sideOf(row.factionID, at, campaigns)] += 1;
      }
      for (const row of fresh) {
        const at = positive(row.lostAtMs);
        if (at > watermark) { watermark = at; seenAtMark = new Set(); }
        if (at === watermark) seenAtMark.add(keyOf(row));
      }
    },
    snapshot({ nowMs = 0, encountersResolved = 0 } = {}) {
      const elapsedHours = prev.atMs > 0 && nowMs > prev.atMs ? (nowMs - prev.atMs) / HOUR_MS : 0;
      const resolvedDelta = Math.max(0, positive(encountersResolved) - prev.resolved);
      const snap = {
        fightsPerHour: elapsedHours > 0 ? Math.round(resolvedDelta / elapsedHours * 100) / 100 : 0,
        lossesByFaction: clone(byFaction),
        lossesBySide: clone(bySide),
        lossLogOverflows: overflows,
        lossesHourByFaction: delta(byFaction, prev.byFaction),
        lossesHourBySide: delta(bySide, prev.bySide),
      };
      snap.lossesHourBySide = { ...zeroSides(), ...snap.lossesHourBySide };
      prev = { byFaction: clone(byFaction), bySide: clone(bySide), atMs: positive(nowMs), resolved: positive(encountersResolved) };
      return snap;
    },
  };
}

// One sample: cumulative counters, standing wing counts, and the trade-war spend block. `losses` is a
// loss-tracker snapshot; without one the appended per-faction / per-side fields are empty (zero).
function sample({ nowMs = 0, livingState = null, warSpend = null, losses = null } = {}) {
  const counters = conflictCounters(livingState);
  const flights = flightCounts(livingState);
  const war = warSpend && typeof warSpend === "object" ? warSpend : {};
  const extra = losses && typeof losses === "object" ? losses : {};
  return {
    atMs: positive(nowMs),
    encountersScheduled: counters.encountersScheduled,
    encountersResolved: counters.encountersResolved,
    encountersCalledOff: counters.encountersCalledOff,
    responsesDispatched: counters.responsesDispatched,
    responsesArrived: counters.responsesArrived,
    shipLosses: counters.shipLosses,
    patrolFlights: flights.patrolFlights,
    huntFlights: flights.huntFlights,
    warsOpen: positive(war.warsOpen),
    warGoods: positive(war.warGoods),
    warSpendISK: positive(war.warSpendISK),
    warBudgetISK: positive(war.warBudgetISK),
    warScoreUnits: positive(war.warScoreUnits),
    // Appended 9 Dec 2026 (per faction and side). Keys of the faction maps are factionIDs as strings.
    fightsPerHour: Number(extra.fightsPerHour) > 0 ? Number(extra.fightsPerHour) : 0,
    lossesByFaction: { ...(extra.lossesByFaction || {}) },
    lossesBySide: { ...zeroSides(), ...(extra.lossesBySide || {}) },
    lossLogOverflows: positive(extra.lossLogOverflows),
    lossesHourByFaction: { ...(extra.lossesHourByFaction || {}) },
    lossesHourBySide: { ...zeroSides(), ...(extra.lossesHourBySide || {}) },
  };
}

const CUMULATIVE = ["encountersScheduled", "encountersResolved", "encountersCalledOff",
  "responsesDispatched", "responsesArrived", "shipLosses"];
const STANDING = ["patrolFlights", "huntFlights", "warsOpen", "warGoods", "warSpendISK", "warScoreUnits"];
const RATE_KEYS = {
  encountersResolved: "encountersResolvedPerHour",
  encountersScheduled: "encountersScheduledPerHour",
  encountersCalledOff: "encountersCalledOffPerHour",
  responsesDispatched: "responsesDispatchedPerHour",
  responsesArrived: "responsesArrivedPerHour",
  shipLosses: "shipLossesPerHour",
};

// A run's rates from its samples. Cumulative counters become per-hour rates over the span; standing
// counts become the mean of the samples. A counter that went backwards (a state reset between samples)
// contributes nothing rather than a negative rate.
function summarizeRun(samples, label = "") {
  const rows = (Array.isArray(samples) ? samples : [])
    .filter(row => row && row.atMs > 0)
    .sort((left, right) => left.atMs - right.atMs);
  if (rows.length < 2) {
    return { label, samples: rows.length, hours: 0, rates: {}, means: {}, firstAtMs: 0, lastAtMs: 0,
      lossesBySidePerHour: zeroSides(), lossesByFactionPerHour: {} };
  }
  const first = rows[0], last = rows[rows.length - 1];
  const hours = (last.atMs - first.atMs) / HOUR_MS;
  const rates = {};
  const lossesBySidePerHour = zeroSides();
  const lossesByFactionPerHour = {};
  if (hours > 0) {
    // Per-side / per-faction hull losses per hour: cumulative deltas, a counter that went back adds nothing.
    for (const side of SIDES) {
      lossesBySidePerHour[side] = Math.max(0, positive(last.lossesBySide && last.lossesBySide[side]) -
        positive(first.lossesBySide && first.lossesBySide[side])) / hours;
    }
    const lastFactions = last.lossesByFaction || {}, firstFactions = first.lossesByFaction || {};
    for (const key of Object.keys(lastFactions)) {
      const diff = Math.max(0, positive(lastFactions[key]) - positive(firstFactions[key]));
      if (diff > 0) lossesByFactionPerHour[key] = diff / hours;
    }
    for (const key of CUMULATIVE) {
      const delta = Math.max(0, positive(last[key]) - positive(first[key]));
      rates[RATE_KEYS[key]] = delta / hours;
    }
    // Fights per game hour = resolved encounters per hour (the same counter, named for the owner's ask).
    rates.fightsPerHour = rates.encountersResolvedPerHour;
  }
  const means = {};
  for (const key of STANDING) {
    means[key] = rows.reduce((sum, row) => sum + Math.max(0, Number(row[key]) || 0), 0) / rows.length;
  }
  return { label, samples: rows.length, hours, rates, means, firstAtMs: first.atMs, lastAtMs: last.atMs,
    lossesBySidePerHour, lossesByFactionPerHour };
}

// The comparison table for one metric: OFF value, ON value, and the ON/OFF ratio.
function compareRuns(offSummary, onSummary) {
  const rows = [
    { key: "encountersResolvedPerHour", label: "Encounters resolved / h", off: offSummary.rates.encountersResolvedPerHour || 0, on: onSummary.rates.encountersResolvedPerHour || 0 },
    { key: "shipLossesPerHour", label: "Hull losses in fights / h", off: offSummary.rates.shipLossesPerHour || 0, on: onSummary.rates.shipLossesPerHour || 0 },
    { key: "responsesDispatchedPerHour", label: "Police responses dispatched / h", off: offSummary.rates.responsesDispatchedPerHour || 0, on: onSummary.rates.responsesDispatchedPerHour || 0 },
    { key: "encountersScheduledPerHour", label: "Encounters scheduled / h", off: offSummary.rates.encountersScheduledPerHour || 0, on: onSummary.rates.encountersScheduledPerHour || 0 },
    { key: "encountersCalledOffPerHour", label: "Encounters called off / h", off: offSummary.rates.encountersCalledOffPerHour || 0, on: onSummary.rates.encountersCalledOffPerHour || 0 },
    { key: "patrolFlights", label: "Patrol wings (mean)", off: offSummary.means.patrolFlights || 0, on: onSummary.means.patrolFlights || 0 },
    { key: "huntFlights", label: "Pirate hunt wings (mean)", off: offSummary.means.huntFlights || 0, on: onSummary.means.huntFlights || 0 },
  ].map(row => ({ ...row, ratio: ratio(row.on, row.off) }));
  const index = summary => (summary.rates.encountersResolvedPerHour || 0) +
    (summary.rates.shipLossesPerHour || 0) + (summary.rates.responsesDispatchedPerHour || 0);
  const offIndex = index(offSummary), onIndex = index(onSummary);
  const indexRatio = ratio(onIndex, offIndex);
  const resolvedRatio = ratio(onSummary.rates.encountersResolvedPerHour || 0, offSummary.rates.encountersResolvedPerHour || 0);
  const lossesRatio = ratio(onSummary.rates.shipLossesPerHour || 0, offSummary.rates.shipLossesPerHour || 0);

  let verdict, reason;
  if (offSummary.samples < MIN_SAMPLES || onSummary.samples < MIN_SAMPLES ||
      offSummary.hours < MIN_HOURS || onSummary.hours < MIN_HOURS) {
    verdict = "INCONCLUSIVE";
    reason = `needs ${MIN_SAMPLES} samples and ${MIN_HOURS} sim hours on each side (OFF ${offSummary.samples}/${offSummary.hours.toFixed(1)} h, ON ${onSummary.samples}/${onSummary.hours.toFixed(1)} h)`;
  } else if (!(offIndex > 0)) {
    verdict = "INCONCLUSIVE";
    reason = "the OFF run recorded no fights, so there is no baseline to compare";
  } else if (indexRatio !== null && indexRatio < LIMITS_INDEX_RATIO ||
      resolvedRatio !== null && resolvedRatio < LIMITS_STRONG_RATIO ||
      lossesRatio !== null && lossesRatio < LIMITS_STRONG_RATIO) {
    verdict = "LIMITS COMBAT A LOT";
    reason = `combined combat index is ${(indexRatio * 100).toFixed(0)}% of OFF` +
      (resolvedRatio !== null ? `, resolved fights ${(resolvedRatio * 100).toFixed(0)}%` : "") +
      (lossesRatio !== null ? `, hull losses ${(lossesRatio * 100).toFixed(0)}%` : "");
  } else if (indexRatio !== null && indexRatio < NO_LIMIT_INDEX_RATIO ||
      rows.some(row => row.ratio !== null && row.ratio < NO_LIMIT_METRIC_RATIO &&
        ["encountersResolvedPerHour", "shipLossesPerHour", "responsesDispatchedPerHour"].includes(row.key))) {
    verdict = "NOTICEABLE";
    reason = `combined combat index is ${(indexRatio * 100).toFixed(0)}% of OFF, above the 50% floor but under the 90% line`;
  } else {
    verdict = "NO MATERIAL LIMIT";
    reason = `combined combat index is ${(indexRatio * 100).toFixed(0)}% of OFF`;
  }
  const sideRows = SIDES.map(side => ({ side, off: (offSummary.lossesBySidePerHour || {})[side] || 0,
    on: (onSummary.lossesBySidePerHour || {})[side] || 0 }));
  const factionKeys = [...new Set([...Object.keys(offSummary.lossesByFactionPerHour || {}),
    ...Object.keys(onSummary.lossesByFactionPerHour || {})])].sort((a, b) => Number(a) - Number(b));
  const factionRows = factionKeys.map(key => ({ factionID: Number(key),
    off: (offSummary.lossesByFactionPerHour || {})[key] || 0, on: (onSummary.lossesByFactionPerHour || {})[key] || 0 }));
  return {
    rows,
    sides: { bySide: sideRows, byFaction: factionRows,
      fightsPerHour: { off: offSummary.rates.fightsPerHour || 0, on: onSummary.rates.fightsPerHour || 0 } },
    off: { samples: offSummary.samples, hours: offSummary.hours, index: offIndex },
    on: { samples: onSummary.samples, hours: onSummary.hours, index: onIndex },
    indexRatio,
    verdict,
    reason,
  };
}

module.exports = { HOUR_MS, MIN_HOURS, MIN_SAMPLES, SIDES, compareRuns, createLossTracker, flightCounts, conflictCounters, sample, sideOf, summarizeRun };
