"use strict";

/**
 * LU b29 perf M5: sizes of long-lived in-memory holders, for the 10 s runtime-performance
 * capture (#234 memory growth: which holder grows with the heap floor).
 *
 * An owner registers one reader next to the Map it owns:
 *   holderSizes.register("marketTopology", () => ({ jumpCache: jumpCache.size }));
 * A reader must be O(1) or O(a few dozen): Map/Set `.size` and similar, never a walk over
 * rows. `capture()` calls every reader once; a reader that throws reports its error and
 * never breaks the capture.
 *
 * Memory: one entry per registered name (names come from code); registering a name again
 * replaces its reader, and past HOLDER_LIMIT names a new one is refused.
 */

const HOLDER_LIMIT = 64;
const VALUE_KEY_LIMIT = 32;

const readers = new Map(); // name -> () => number | { key: number }

function register(name, read) {
  if (typeof read !== "function") return false;
  const key = String(name || "");
  if (!key) return false;
  if (!readers.has(key) && readers.size >= HOLDER_LIMIT) return false;
  readers.set(key, read);
  return true;
}

function unregister(name) {
  return readers.delete(String(name || ""));
}

function normalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return null;
  const out = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (count >= VALUE_KEY_LIMIT) break;
    if (typeof entry === "number" && Number.isFinite(entry)) {
      out[key] = entry;
      count += 1;
    }
  }
  return out;
}

function capture() {
  const sizes = {};
  for (const [name, read] of readers) {
    try {
      sizes[name] = normalize(read());
    } catch (error) {
      sizes[name] = { error: String(error && error.message || error).slice(0, 120) };
    }
  }
  return sizes;
}

module.exports = {
  HOLDER_LIMIT,
  register,
  unregister,
  capture,
  _testing: {
    names: () => [...readers.keys()],
    reset() { readers.clear(); },
  },
};
