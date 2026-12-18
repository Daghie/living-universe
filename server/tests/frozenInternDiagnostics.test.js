"use strict";

// #511 diagnostics: the dungeon populationHints intern reports how many equality
// walks its lookups ran and how long its buckets got, so a fresh-world run can
// show whether interning gets dearer as instances pile up.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFrozenIntern } = require("../src/common/frozenIntern");

test("comparisons count every walk; one top-level shape fills one bucket", () => {
  const intern = createFrozenIntern();
  // Same top-level shape (one key, an array of 3), different contents: one bucket.
  for (let index = 0; index < 5; index += 1) intern.intern({ hints: [index, 0, 0] });
  let stats = intern.stats();
  assert.equal(stats.buckets, 1);
  assert.equal(stats.largestBucket, 5);
  assert.equal(stats.maxBucketSeen, 5);
  assert.equal(stats.comparisons, 0 + 1 + 2 + 3 + 4, "each new value walked every earlier one");
  // A hit stops at the matching member.
  intern.intern({ hints: [0, 0, 0] });
  stats = intern.stats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.comparisons, 10 + 1);
  assert.equal(intern.lookup({ hints: [9, 9, 9] }), null);
  assert.equal(intern.stats().comparisons, 11 + 5);
});
