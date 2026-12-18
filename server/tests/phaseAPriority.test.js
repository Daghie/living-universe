"use strict";

// b27 phase A priority (coordinator d35ec710, after the b26 4 h run): lasting-shortage targets are reviewed first in
// each station-trading pass (at most 4, rotating), and 2 of the pass's 16 books are kept for remote import regions.
// With imports off the window and cursor are exactly the old ones.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const imports = require("../src/_secondary/factionMarkets/imports");

const HOUR = 3_600_000;
const targets = Array.from({ length: 40 }, (_, i) => ({ factionID: 500001, stationID: 60000000 + i, typeID: 34, i }));
const oldWindow = (start, n = targets.length) => {
  const review = targets.slice(start).concat(targets.slice(0, start)).slice(0, 16);
  return { review, nextStart: (start + review.length) % Math.max(1, n) };
};

test("no lasting target: exactly the old window and cursor (imports off path is the old code)", () => {
  for (const start of [0, 7, 30, 39]) {
    const window = imports.reviewWindow({ targets, start });
    const old = oldWindow(start);
    assert.deepEqual(window.review.map(t => t.i), old.review.map(t => t.i), `start ${start}`);
    assert.equal(window.nextStart, old.nextStart);
  }
  const few = targets.slice(0, 5);
  const window = imports.reviewWindow({ targets: few, start: 3 });
  assert.deepEqual(window.review.map(t => t.i), [3, 4, 0, 1, 2]);
  assert.equal(window.nextStart, 3, "a full lap returns to the same start, as before");
  assert.deepEqual(imports.reviewWindow({ targets: [], start: 0 }).review, []);
});

test("lasting targets first (<= 4, rotating across passes), then the normal window, no duplicates", () => {
  const lastingSet = new Set([5, 25, 26, 27, 28, 35]);
  const isLasting = t => lastingSet.has(t.i);
  let priority = 0, start = 0;
  const seenFirst = [];
  for (let pass = 0; pass < 3; pass++) {
    const window = imports.reviewWindow({ targets, start, isLasting, priorityStart: priority });
    const ids = window.review.map(t => t.i);
    assert.equal(ids.length, 16);
    assert.equal(new Set(ids).size, 16, "no target twice");
    assert.ok(ids.slice(0, 4).every(i => lastingSet.has(i)), "the first 4 are lasting targets");
    seenFirst.push(...ids.slice(0, 4));
    start = window.nextStart; priority = window.nextPriority;
  }
  assert.deepEqual([...new Set(seenFirst)].sort((a, b) => a - b), [...lastingSet].sort((a, b) => a - b),
    "every lasting target comes first within two passes (6 lasting, 4 per pass)");
});

test("a lasting target deep in a big region is reviewed in the very next pass (was: after ceil(n/16) visits)", () => {
  const big = Array.from({ length: 400 }, (_, i) => ({ factionID: 500001, stationID: 61000000 + i, typeID: 11399, i }));
  const window = imports.reviewWindow({ targets: big, start: 0, isLasting: t => t.i === 377 });
  assert.equal(window.review[0].i, 377);
  assert.equal(window.lastingCount, 1);
  assert.equal(window.nextStart, 15, "the normal cursor still advances by the 15 normal targets it took");
});

test("lasting(): read-only clock check; nothing is created", () => {
  const state = { factionMarkets: { importShortages: { "500001:1:2": { since: 0, seen: 0 }, "500001:1:3": { since: 10 * HOUR, seen: 10 * HOUR } } } };
  const imp = imports.createMarketImports({ state, onlineMs: 25 * HOUR, getFactionID: () => 500001, lastingMs: 24 * HOUR,
    reach: () => new Map() });
  assert.equal(imp.lasting("500001:1:2"), true);
  assert.equal(imp.lasting("500001:1:3"), false);
  assert.equal(imp.lasting("500001:1:4"), false);
  assert.deepEqual(Object.keys(state.factionMarkets.importShortages).sort(), ["500001:1:2", "500001:1:3"], "no clock created");
});

test("books: with imports on, 2 of the 16 per pass stay for remote regions", () => {
  assert.equal(imports.REMOTE_BOOKS, 2);
  assert.equal(imports.PRIORITY_PER_PASS, 4);
  // The stage applies them: home reads stop at 16 - REMOTE_BOOKS; a remote read may use all 16 (source check).
  const source = require("node:fs").readFileSync(require.resolve(
    "../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading"), "utf8");
  assert.match(source, /16 - require\("\.\.\/\.\.\/\.\.\/\.\.\/_secondary\/factionMarkets\/imports"\)\.REMOTE_BOOKS : 16/);
  assert.match(source, /books\.size < \(imports && !pirate && regionID !== station\.regionID \? 16 : homeBookLimit\)/);
  assert.match(source, /if \(books\.size >= homeBookLimit\) return null;/);
});

test("b27 merge note: a pirate corridor read (not an import) never uses the 2 books reserved for imports", () => {
  const source = require("node:fs").readFileSync(require.resolve(
    "../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading"), "utf8");
  // Only an empire import's remote read may go past the home limit.
  const line = source.split("\n").find(row => row.includes("books.size < (imports"));
  assert.ok(line && line.includes("!pirate"), line);
});
