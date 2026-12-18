"use strict";

// A Map with a size bound and least-recently-used eviction (b29 perf L8). Same get/has/set/delete/clear/size surface the
// route caches use. get() and set() mark a key most recent; has() does not. A Map keeps insertion order, so the oldest key
// is the first one: eviction is O(1) and a read is one delete + set (no scan). Memory is bounded by `max` entries.
//
// stats(): { size, max, evictions, hits } for the runtime-performance holder sizes (hits = get() of a present key).

function createBoundedLruMap(max) {
  const limit = Math.trunc(Number(max));
  if (!(limit >= 1)) throw new RangeError(`createBoundedLruMap: max must be a positive integer, got ${max}`);
  const map = new Map();
  let evictions = 0;
  let hits = 0;
  return {
    get(key) {
      const value = map.get(key);
      if (value === undefined) return undefined;
      hits += 1;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    has(key) { return map.has(key); },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        map.delete(map.keys().next().value);
        evictions += 1;
      }
      return this;
    },
    delete(key) { return map.delete(key); },
    clear() { map.clear(); },
    get size() { return map.size; },
    stats() { return { size: map.size, max: limit, evictions, hits }; },
  };
}

module.exports = { createBoundedLruMap };
