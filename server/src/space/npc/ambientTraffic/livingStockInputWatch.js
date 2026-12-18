"use strict";

// The age of an ordinary stock input request that cannot be met. It holds no
// requests (those are recomputed every pulse from state, stock and workers); it
// only remembers when each one was first seen and when it first went blocked, so
// a blockage has an age that survives a restart. One entry per request the last
// pulse raised, so it is bounded by the per-pulse row cap.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeWatch(raw) {
  const watch = {};
  if (!raw || typeof raw !== "object") return watch;
  for (const [key, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== "object") continue;
    watch[key] = {
      firstSeenAtMs: toPositiveInt(entry.firstSeenAtMs, 0),
      blockedSinceMs: toPositiveInt(entry.blockedSinceMs, 0),
    };
  }
  return watch;
}

// The row budget's cursor: the station each class (servable, blocked) last served.
function normalizeCursor(raw) {
  const cursor = {};
  if (!raw || typeof raw !== "object") return cursor;
  for (const klass of ["servable", "blocked"]) {
    const stationID = toPositiveInt(raw[klass], 0);
    if (stationID > 0) cursor[klass] = stationID;
  }
  return cursor;
}

module.exports = { normalizeWatch, normalizeCursor };
