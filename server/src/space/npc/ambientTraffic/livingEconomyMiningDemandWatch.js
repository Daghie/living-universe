"use strict";
const { simNow } = require("./livingSimClock");

// A shortage watch is keyed by corporation:ore because the demand lane must
// never file two mining requests for the same corporation and resource. The
// shortage input, however, is not one global list: lowsec reserves are checked
// every pulse while corporate procurement visits one regional shard at a time.
// Keep the clocks per scan scope inside that one demand-keyed record.

const GLOBAL_SCAN_SCOPE = "global";
const LEGACY_SCAN_SCOPE = "legacy";

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function normalizeScanScope(value, fallback = null) {
  const scope = String(value == null ? "" : value).trim();
  if (scope === GLOBAL_SCAN_SCOPE || scope === "lowsec") return GLOBAL_SCAN_SCOPE;
  if (/^region:[1-9]\d*$/.test(scope)) return scope;
  if (scope === LEGACY_SCAN_SCOPE) return LEGACY_SCAN_SCOPE;
  return fallback;
}

function regionScanScope(regionID) {
  const numeric = Math.trunc(Number(regionID) || 0);
  return numeric > 0 ? `region:${numeric}` : GLOBAL_SCAN_SCOPE;
}

function normalizeObservation(raw) {
  if (!isRecord(raw)) return null;
  const shortSinceMs = toFiniteNumber(raw.shortSinceMs, -1);
  if (shortSinceMs < 0) return null;
  return {
    shortSinceMs,
    shortage: Math.max(0, toFiniteNumber(raw.shortage, 0)),
  };
}

function summarize(entry) {
  const observations = isRecord(entry && entry.observations)
    ? entry.observations
    : {};
  const rows = Object.values(observations).filter(Boolean);
  if (rows.length <= 0) return null;
  return {
    // These flat fields retain the old persisted shape for operators and old
    // readers. They summarize the oldest and largest active observation.
    shortSinceMs: Math.min(...rows.map((row) => row.shortSinceMs)),
    shortage: Math.max(...rows.map((row) => row.shortage)),
    observations,
  };
}

function normalizeEntry(raw) {
  if (!isRecord(raw)) return null;
  const observations = {};
  const rawObservations = isRecord(raw.observations)
    ? raw.observations
    : isRecord(raw.scopes)
      ? raw.scopes
      : null;

  if (rawObservations) {
    for (const [rawScope, rawObservation] of Object.entries(rawObservations)) {
      const scope = normalizeScanScope(rawScope);
      const observation = normalizeObservation(rawObservation);
      if (!scope || !observation) continue;
      observations[scope] = observation;
    }
  }

  // Watches written before scope provenance existed have only the two flat
  // fields. Keep their clock under a legacy scope until a real observation
  // tells us which regional scan owns it.
  if (Object.keys(observations).length <= 0) {
    const observation = normalizeObservation(raw);
    const scope = normalizeScanScope(raw.scanScope || raw.scope, LEGACY_SCAN_SCOPE);
    if (observation && scope) observations[scope] = observation;
  }

  return summarize({ observations });
}

function normalizeWatch(raw) {
  if (!isRecord(raw)) return {};
  const normalized = {};
  for (const [key, value] of Object.entries(raw)) {
    const entry = normalizeEntry(value);
    if (entry) normalized[String(key)] = entry;
  }
  return normalized;
}

function recordObservation(rawEntry, scope, shortage, nowMs) {
  const normalized = normalizeEntry(rawEntry) || { observations: {} };
  const normalizedScope = normalizeScanScope(scope, GLOBAL_SCAN_SCOPE);
  let observation = normalized.observations[normalizedScope];

  // A legacy record has no trustworthy provenance. Once the shortage is seen
  // again, transfer its original clock to the scope that actually observed it.
  if (!observation && normalizedScope !== LEGACY_SCAN_SCOPE) {
    observation = normalized.observations[LEGACY_SCAN_SCOPE];
    if (observation) delete normalized.observations[LEGACY_SCAN_SCOPE];
  }

  const currentShortage = Math.max(0, toFiniteNumber(shortage, 0));
  if (!observation) {
    observation = {
      shortSinceMs: Math.max(0, toFiniteNumber(nowMs, simNow())),
      shortage: currentShortage,
    };
  } else {
    observation.shortage = Math.max(
      toFiniteNumber(observation.shortage, 0),
      currentShortage,
    );
  }
  normalized.observations[normalizedScope] = observation;
  return summarize(normalized);
}

function removeObservation(rawEntry, scope) {
  const normalized = normalizeEntry(rawEntry);
  if (!normalized) return null;
  const normalizedScope = normalizeScanScope(scope);
  if (normalizedScope) delete normalized.observations[normalizedScope];
  return summarize(normalized);
}

module.exports = {
  GLOBAL_SCAN_SCOPE,
  LEGACY_SCAN_SCOPE,
  normalizeEntry,
  normalizeScanScope,
  normalizeWatch,
  recordObservation,
  regionScanScope,
  removeObservation,
};
