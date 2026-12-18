"use strict";

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const determinism = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingDeterminism",
));

// FNV-1a exactly as the four copies in this directory wrote it, before the kit
// existed. Every route choice, phase roll and dwell fraction in a persisted
// world came out of this, so the kit has to reproduce it bit for bit or a
// reloaded world drifts from the one that was saved.
function legacyFnv1a(...parts) {
  const text = parts.map((part) => String(part)).join("|");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

test("stableHash32 is the FNV-1a the four copies implemented", () => {
  const samples = [
    ["LU-000042", "phase"],
    [1787487996849, "LU-000042", "home-station"],
    ["LES-enc-9", "actor-3"],
    [60003760, 34, "output"],
    [""],
    ["a", "b"],
    ["a|b"],
    ["é中文"],
    [0],
    [null, undefined, false],
  ];
  for (const parts of samples) {
    assert.equal(
      determinism.stableHash32(...parts),
      legacyFnv1a(...parts),
      `stableHash32 drifted on ${JSON.stringify(parts)}`,
    );
    assert.equal(
      determinism.deterministicUnit(...parts),
      legacyFnv1a(...parts) / 0x100000000,
      `deterministicUnit drifted on ${JSON.stringify(parts)}`,
    );
  }
});

test("a hash is a uint32 and a unit roll is in [0, 1)", () => {
  for (let index = 0; index < 5_000; index += 1) {
    const hash = determinism.stableHash32("flight", index, "roll");
    assert.ok(Number.isInteger(hash) && hash >= 0 && hash <= 0xffffffff);
    const unit = determinism.deterministicUnit("flight", index, "roll");
    assert.ok(unit >= 0 && unit < 1);
  }
});

test("the part separator is not a discriminator on its own", () => {
  // ("a","b") and ("a|b") collide by construction: the separator is there to
  // keep adjacent numbers apart, not to namespace a decision. Callers pass a
  // literal for that, and this pins the property so nobody relies on the
  // opposite.
  assert.equal(
    determinism.stableHash32("a", "b"),
    determinism.stableHash32("a|b"),
  );
  assert.notEqual(
    determinism.stableHash32("flight-1", "phase"),
    determinism.stableHash32("flight-1", "progress"),
  );
});

test("a stream replays and two seeds diverge", () => {
  const first = determinism.seededStream("salvage", "LES-enc-1", "actor-7");
  const second = determinism.seededStream("salvage", "LES-enc-1", "actor-7");
  const other = determinism.seededStream("salvage", "LES-enc-1", "actor-8");
  const left = [];
  const right = [];
  const apart = [];
  for (let index = 0; index < 32; index += 1) {
    left.push(first());
    right.push(second());
    apart.push(other());
  }
  assert.deepEqual(left, right);
  assert.notDeepEqual(left, apart);
  assert.ok(left.every((value) => value >= 0 && value < 1));
});

test("sequential draws off one seed spread across the range", () => {
  // The SHA-256 stream this replaced had this property for free. FNV-1a over
  // "seed|0", "seed|1", … does not, which is why the stream avalanches: a loot
  // table that draws four values must not see four neighbouring numbers.
  const buckets = new Array(10).fill(0);
  const draw = determinism.seededStream("wreck", 587);
  for (let index = 0; index < 10_000; index += 1) {
    buckets[Math.floor(draw() * 10)] += 1;
  }
  for (const count of buckets) {
    assert.ok(
      count > 850 && count < 1_150,
      `bucket skew: ${buckets.join(",")}`,
    );
  }
});

test("a shuffle is a permutation, repeatable, and leaves its input alone", () => {
  const source = Array.from({ length: 60 }, (_, index) => `name-${index}`);
  const frozen = [...source];
  const first = determinism.deterministicShuffle(source, "pilot-given-names");
  const second = determinism.deterministicShuffle(source, "pilot-given-names");
  const other = determinism.deterministicShuffle(source, "pilot-family-names");

  assert.deepEqual(source, frozen, "the caller's array was mutated");
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, other);
  assert.notDeepEqual(first, frozen, "the shuffle was the identity");
  assert.deepEqual([...first].sort(), [...frozen].sort());
  assert.deepEqual(determinism.deterministicShuffle([], "seed"), []);
  assert.deepEqual(determinism.deterministicShuffle(["only"], "seed"), ["only"]);
});

test("an attempt stamp is exact, so no two attempts on a record collide", () => {
  const nowMs = 1_787_487_996_849;
  const stamps = new Set();
  for (let sequence = 1; sequence <= determinism.STAMP_SLOTS; sequence += 1) {
    const stamp = determinism.attemptStamp(nowMs, sequence);
    // The fraction has to survive the addition, or two attempts read as one.
    assert.equal(
      stamp - nowMs,
      (sequence % determinism.STAMP_SLOTS) / determinism.STAMP_SLOTS,
      `slot ${sequence} rounded away`,
    );
    // Still a timestamp as far as the 120 s staleness window is concerned.
    assert.ok(stamp >= nowMs && stamp < nowMs + 1);
    stamps.add(stamp);
  }
  assert.equal(stamps.size, determinism.STAMP_SLOTS);
});

test("the stamp it replaced could not hold its own fraction", () => {
  // What `nowMs + Math.random()` was doing: at 1.8e12 a double's step is
  // 2^-12, so 20,000 draws of a full-precision fraction land on at most 4,096
  // distinct stamps. Most of those draws were duplicates of an earlier one,
  // which is the collision the sequence number removes.
  const nowMs = 1_787_487_996_849;
  const draws = 20_000;
  const slots = new Set();
  for (let index = 0; index < draws; index += 1) {
    slots.add((nowMs + Math.random()) - nowMs);
  }
  assert.ok(
    slots.size < draws / 4,
    `expected the fraction to quantise, got ${slots.size} distinct of ${draws}`,
  );
  assert.equal(1 / determinism.STAMP_SLOTS * determinism.STAMP_SLOTS, 1);
  assert.equal(
    determinism.attemptStamp(nowMs, 1) - nowMs,
    1 / determinism.STAMP_SLOTS,
    "the slot the kit uses has to be exact at this magnitude",
  );
});

test("a stamp survives junk without becoming NaN", () => {
  assert.equal(determinism.attemptStamp(1_000, 0), 1_000);
  assert.equal(determinism.attemptStamp(undefined, undefined), 0);
  assert.equal(determinism.attemptStamp(1_000, -3), determinism.attemptStamp(1_000, 3));
  assert.ok(Number.isFinite(determinism.attemptStamp("nope", "also nope")));
});
