"use strict";

// Shares one deep-frozen copy of JSON values that many records hold verbatim.
//
// Example: dungeon instances carry a spawnState.populationHints copied from
// their site template. On a store with about 20,000 instances those copies
// were about 800 MiB of JSON with under a thousand distinct values, held twice
// (the gameStore table cache and dungeonRuntimeState's normalized cache), and
// every major GC marks all of it on the main thread.
//
// intern(value) returns a frozen value equal to `value` (same JSON text): the
// first one seen, or `value` itself frozen in place when it is new. The caller
// must own `value` outright (a fresh parse or normalized copy no one else
// mutates), because a miss freezes it. Only plain JSON trees qualify: plain
// objects, dense arrays, strings, finite numbers, booleans and null. Anything
// else comes back unchanged and is counted as `skipped`.
//
// lookup(value) only returns an already-interned equal value, or null; it never
// freezes `value`.
//
// Equality is "same JSON text", decided by walking both values (no
// stringify, no hashing: a version that hashed each value's JSON made the
// dungeon cold build about 60% slower). Entries are weakly held: a value no
// record references any more is collected. `entries` counts values ever
// interned.

function plainJsonTree(value) {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (type !== "object") return false;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value) || !plainJsonTree(value[index])) return false;
    }
    return Object.keys(value).length === value.length;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length) return false;
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || !plainJsonTree(value[key])) return false;
  }
  return true;
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

// True when nothing in `value` can change: frozen all the way down. A tree
// found frozen is remembered, so repeat checks of a shared value are one lookup.
// Readers use this to share such a value instead of copying it.
const deepFrozenSeen = new WeakSet();
function isDeepFrozen(value) {
  if (value === null || typeof value !== "object") return true;
  if (deepFrozenSeen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  for (const key of Object.keys(value)) if (!isDeepFrozen(value[key])) return false;
  deepFrozenSeen.add(value);
  return true;
}

// Same JSON text as `plain` (a plain JSON tree): the same keys in the same
// order, the same primitives, plain objects and dense arrays only. Walks both
// values once; no string is built.
function sameJsonText(plain, value) {
  if (plain === null || typeof plain !== "object") return Object.is(plain, value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(plain)) {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== plain.length) return false;
    for (let index = 0; index < plain.length; index += 1) {
      if (!(index in value) || !sameJsonText(plain[index], value[index])) return false;
    }
    return true;
  }
  if (Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(plain), other = Object.keys(value);
  if (keys.length !== other.length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    if (keys[index] !== other[index] || !sameJsonText(plain[keys[index]], value[keys[index]])) return false;
  }
  return true;
}

// A cheap bucket key from the top level only; equality is decided by
// sameJsonText against the bucket's members.
function fingerprint(value) {
  if (Array.isArray(value)) return `[${value.length}`;
  let key = "{";
  for (const name of Object.keys(value)) {
    const entry = value[name];
    key += `${name}:${entry === null || typeof entry !== "object" ? String(entry).slice(0, 64)
      : Array.isArray(entry) ? `[${entry.length}` : `{${Object.keys(entry).length}`},`;
  }
  return key;
}

function createFrozenIntern() {
  const buckets = new Map();
  const registry = new FinalizationRegistry(key => {
    const bucket = buckets.get(key);
    if (!bucket) return;
    const alive = bucket.filter(ref => ref.deref() !== undefined);
    if (alive.length) buckets.set(key, alive); else buckets.delete(key);
  });
  const stats = { hits: 0, misses: 0, skipped: 0, lookups: 0, lookupHits: 0 };
  let entries = 0;
  // #511 diagnostics: equality walks run by find (cumulative) and the longest
  // bucket so far. A bucket is keyed by the top-level shape only, so its length
  // is what each intern or lookup of that shape scans.
  let comparisons = 0;
  let maxBucketSeen = 0;

  function find(key, value) {
    for (const ref of buckets.get(key) || []) {
      const candidate = ref.deref();
      if (candidate === undefined) continue;
      comparisons += 1;
      if (sameJsonText(candidate, value)) return candidate;
    }
    return undefined;
  }

  function intern(value) {
    if (value === null || typeof value !== "object") { stats.skipped += 1; return value; }
    const key = fingerprint(value);
    const existing = find(key, value);
    if (existing !== undefined) { stats.hits += 1; return existing; }
    if (!plainJsonTree(value)) { stats.skipped += 1; return value; }
    stats.misses += 1; entries += 1;
    deepFreeze(value);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(new WeakRef(value)); else buckets.set(key, [new WeakRef(value)]);
    maxBucketSeen = Math.max(maxBucketSeen, bucket ? bucket.length : 1);
    registry.register(value, key);
    return value;
  }

  function lookup(value) {
    stats.lookups += 1;
    if (value === null || typeof value !== "object") return null;
    const existing = find(fingerprint(value), value);
    if (existing === undefined) return null;
    stats.lookupHits += 1;
    return existing;
  }

  return {
    intern,
    lookup,
    stats: () => {
      let largestBucket = 0;
      for (const bucket of buckets.values()) largestBucket = Math.max(largestBucket, bucket.length);
      return { ...stats, entries, buckets: buckets.size, comparisons, largestBucket, maxBucketSeen };
    },
  };
}

module.exports = { createFrozenIntern, plainJsonTree, deepFreeze, isDeepFrozen, sameJsonText };
