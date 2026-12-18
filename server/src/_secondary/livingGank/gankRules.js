"use strict";

// LU hostile-wing hunt: pure rules and defaults. No engine reads here.
// No combat probes (owner 2 Dec 2026): the wing searches public destinations with its own sensors,
// the previous hunt logic (hunterIntel sightings and scans). These are the hunt's timers and odds.
const AU_METERS = 149597870700;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

const DEFAULT_SETTINGS = Object.freeze({
  lowChancePercent: 20,
  nullChancePercent: 30,
  hiddenMs: 10 * MINUTE_MS,
  searchMs: 10 * MINUTE_MS,
  dwellMs: 20_000,
  scanIntervalMs: 10_000,
  candidateTimeoutMs: 90_000,
  cooldownMs: 2 * HOUR_MS,
  podDelayMs: 5_000,
  rollDebounceMs: 10 * MINUTE_MS,
  maxLiveOps: 4,
});

function number(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Settings as the runtime reads them, from config keys (see config/schema/xeve.js).
function settingsFromConfig(config = {}) {
  const c = config || {};
  const D = DEFAULT_SETTINGS;
  return Object.freeze({
    ...D,
    lowChancePercent: number(c.livingUniverseGankLowChancePercent, D.lowChancePercent, 0, 100),
    nullChancePercent: number(c.livingUniverseGankNullChancePercent, D.nullChancePercent, 0, 100),
    hiddenMs: number(c.livingUniverseGankHiddenMinutes, D.hiddenMs / MINUTE_MS, 0, 240) * MINUTE_MS,
    searchMs: number(c.livingUniverseGankSearchMinutes, D.searchMs / MINUTE_MS, 1, 60) * MINUTE_MS,
    dwellMs: number(c.livingUniverseGankDwellSeconds, D.dwellMs / 1000, 5, 120) * 1000,
    scanIntervalMs: D.scanIntervalMs,
    candidateTimeoutMs: D.candidateTimeoutMs,
    cooldownMs: number(c.livingUniverseGankCooldownHours, D.cooldownMs / HOUR_MS, 0, 168) * HOUR_MS,
    podDelayMs: number(c.livingUniverseGankPodDelaySeconds, D.podDelayMs / 1000, 0, 120) * 1000,
    rollDebounceMs: number(c.livingUniverseGankRollDebounceMinutes, D.rollDebounceMs / MINUTE_MS, 0, 240) * MINUTE_MS,
    maxLiveOps: Math.floor(number(c.livingUniverseGankMaxLiveOps, D.maxLiveOps, 1, 64)),
  });
}

// "low" (0 < sec < 0.45) and "null" (sec <= 0); anything else (high, wormhole, unknown) never gets a hunt.
function bandOf(security, isWormhole = false) {
  if (isWormhole) return null;
  const s = Number(security);
  if (!Number.isFinite(s)) return null;
  if (s <= 0) return "null";
  if (s < 0.45) return "low";
  return null;
}

function chanceOf(band, settings) {
  if (band === "low") return settings.lowChancePercent;
  if (band === "null") return settings.nullChancePercent;
  return 0;
}

module.exports = { AU_METERS, MINUTE_MS, HOUR_MS, DEFAULT_SETTINGS, settingsFromConfig, bandOf, chanceOf };
