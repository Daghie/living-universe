"use strict";

/**
 * A small read-reply cache for polled windows (N1/F3: the Corp window's GetCorp rebuilt a 350 KB reply from
 * scratch on every ~10 s poll, 139 ms median and up to 2 s).
 *
 * An entry is served only while ALL of these hold: same key (corporation + character), the stamp (a string
 * built from the write generations of the tables the reply reads) is unchanged, and it is younger than maxAgeMs
 * (fields that move with the clock, such as seconds-running, are at most that old). Values are stored as given (the
 * caller must not mutate them; luCommandService spreads a copy). A caller stores only successful replies.
 */
function createReplyCache({ maxAgeMs = 5_000, maxEntries = 64, now = Date.now } = {}) {
  const entries = new Map(); // key -> { stamp, atMs, value }
  return {
    get(key, stamp) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.stamp !== stamp || now() - entry.atMs >= maxAgeMs) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },
    set(key, stamp, value) {
      if (entries.size >= maxEntries && !entries.has(key)) entries.delete(entries.keys().next().value);
      entries.set(key, { stamp, atMs: now(), value });
    },
    clear() { entries.clear(); },
    size() { return entries.size; },
  };
}

module.exports = { createReplyCache };
