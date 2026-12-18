"use strict";

// Nested-field census (tools/xeve-port/nested-census.js, HEURISTIC; coord OK 28 Nov): record-building object literals LU added
// that overlap a strict typed node but carry keys the node does not list. Every candidate is pinned with a review verdict in
// fixtures/luNestedCandidates.json (fp: reason | seamed: where). A NEW candidate goes red until it is reviewed.
// Real gaps found and seamed from this list's neighbours: goal workReceipts, miningCargoCommits rock keys, chat synthetic fields.
// MISSES (heuristic): records built key by key, run-time keys, builders under 75% of a node; the v35 world lane stays the net.
// Needs the stock tag in the repo (git); not meaningful on the stock-based overlay.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { candidates } = require("../../tools/xeve-port/nested-census");
const pinned = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/luNestedCandidates.json"), "utf8"));

test("pin: every nested-census candidate is reviewed (a new LU writer field on a strict node goes red)", () => {
  const found = candidates(path.join(__dirname, "../.."));
  const unreviewed = Object.keys(found).filter(key => !(key in pinned));
  assert.deepEqual(unreviewed, [], "unreviewed candidates: classify in fixtures/luNestedCandidates.json (fp: / seamed:) or seam the node");
});

test("bite: a fake new candidate would be unreviewed", () => {
  assert.equal("fakeTable|fake_node|fakeKey|fake/file.js" in pinned, false);
});
