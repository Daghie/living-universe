"use strict";

// The one place a Living Universe decision gets its randomness.
//
// Determinism is load-bearing across this directory. A world reloaded from the
// same state has to reach the same population, the same encounters and the
// same market receipts, or a crash mid-pulse turns into stock that was either
// credited twice or lost. It used to be five algorithms over eight copies: four
// hand-inlined copies of FNV-1a, a SHA-256 stream in salvage, a murmur
// finalizer in the workforce, an LCG shuffle in the pilot directory, and one
// `Math.random()` in the procurement settlement path that made the whole
// cluster unreplayable.
//
// `stableHash32` is the algorithm now. Everything else here is built on it, so
// there is one function to read when a replay diverges, and one file to search
// to prove nothing in here reaches for the clock or the entropy pool.

const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;
const UINT32_SPAN = 0x100000000;

// A double's step beside a millisecond timestamp is 2^-12 today and halves
// each time the timestamp crosses a power of two — 2^-11 around 2039, 2^-10
// around 2109. Slotting at 2^-11 is therefore exact now and stays exact for the
// next eighty years, where a finer fraction would round away on the addition.
const STAMP_SLOTS = 2048;

// FNV-1a over the parts joined by a separator no ID in this directory uses.
// Case, order and arity all matter: `("a","b")` and `("a|b")` hash alike, so
// keep a literal discriminator in the part list rather than relying on shape.
function stableHash32(...parts) {
  const text = parts.map((part) => String(part)).join("|");
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

// A number in [0, 1) for one decision. This is the workhorse: a phase roll, a
// route offset, a dwell fraction, which faction a pirate flies for.
function deterministicUnit(...parts) {
  return stableHash32(...parts) / UINT32_SPAN;
}

// Murmur3's finalizer. FNV-1a over "seed|0", "seed|1", "seed|2" leaves visible
// structure across neighbouring counters, which shows up as correlated draws
// once a stream rolls several values off one seed. The avalanche removes it.
// Single decisions do not need it and do not pay for it.
function avalanche(value) {
  let mixed = value >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35) >>> 0;
  return (mixed ^ (mixed >>> 16)) >>> 0;
}

// A repeatable stream of unit floats for a caller that needs more than one
// draw — a loot table, a shuffle. Draw order is part of the result: take a
// different number of values and every later draw moves, which is exactly the
// property that makes two runs comparable.
function seededStream(...seedParts) {
  const seed = stableHash32(...seedParts);
  let counter = 0;
  return () => {
    const step = Math.imul(counter, FNV_PRIME);
    counter += 1;
    return avalanche(seed ^ step) / UINT32_SPAN;
  };
}

// Fisher-Yates off one stream. Same values and same seed, same order, on every
// host and every restart.
function deterministicShuffle(values, ...seedParts) {
  const shuffled = [...values];
  const draw = seededStream(...seedParts);
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(draw() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }
  return shuffled;
}

// A stamp marking one attempt on one record as in flight: distinct from every
// other attempt on that record, and still near enough to nowMs that a
// staleness window reads it as a timestamp.
//
// `nowMs + Math.random()` did this job until now. It was the only unseeded
// call in the cluster, and it collided anyway: adding a full-precision fraction
// to a timestamp of that size rounds it to one of a few thousand slots, so two
// attempts drew the same stamp far more often than the draw suggests. Feeding
// it the attempt's own sequence number instead makes it exact and replayable.
function attemptStamp(nowMs, sequence) {
  const base = Number(nowMs);
  const step = Number(sequence);
  return (Number.isFinite(base) ? base : 0) +
    ((Number.isFinite(step) ? Math.abs(Math.trunc(step)) : 0) % STAMP_SLOTS) /
      STAMP_SLOTS;
}

module.exports = {
  STAMP_SLOTS,
  attemptStamp,
  deterministicShuffle,
  deterministicUnit,
  seededStream,
  stableHash32,
};
