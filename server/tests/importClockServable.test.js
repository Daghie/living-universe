"use strict";
require("./helpers/testEnv")();
// b29 (DESIGN-b29-import-clock-servable-20261120): shortage clock rows go to shortages an import can serve.
// P1 no row for a station whose import area touches no other region; P2 a lasting row with no usable import offer on
// 3 visits is recycled at once; migration: saved rows without the reach mark are checked in batches.
const test = require("node:test"), assert = require("node:assert/strict");
const imports = require("../src/_secondary/factionMarkets/imports");

const HOUR = 3_600_000;
// Stations 60000000 + system; system s lies in region floor(s / 100). Systems ending in 1 are "border" systems: their
// own-territory reach includes a system of the next region. Every other system reaches only its own region.
const hooks = {
  stationSystemOf: station => Number(station) - 60000000,
  regionOf: system => Math.floor(Number(system) / 100),
  reach: (factionID, system) => new Map(system % 10 === 1 ? [[system, 0], [system + 100, 3]] : [[system, 0]]),
};
const key = (system, type = 34) => `500001:${60000000 + system}:${type}`;
const make = (state, onlineMs, extra = {}) => imports.createMarketImports({ state, onlineMs, getFactionID: () => 500001,
  lastingMs: 1 * HOUR, regionCount: 100, servableClocks: true, ...hooks, ...extra });

test("P1: a shortage no import can reach gets no clock row (noReach); a reachable one does", () => {
  const state = {}, m = make(state, 10);
  assert.deepEqual(m.noteTarget(key(202), true), { lasting: false, ageMs: 0, noReach: true });
  assert.equal(state.factionMarkets.importShortages[key(202)], undefined);
  const row = m.noteTarget(key(201), true);
  assert.equal(row.lasting, false); assert.equal(row.noReach, undefined);
  assert.deepEqual(state.factionMarkets.importShortages[key(201)], { since: 10, seen: 10 }, "row shape unchanged");
});

test("P1 off (option unset): old behaviour, the unreachable shortage still takes a row", () => {
  const state = {}, m = make(state, 10, { servableClocks: false });
  assert.equal(m.noteTarget(key(202), true).noReach, undefined);
  assert.ok(state.factionMarkets.importShortages[key(202)]);
});

test("P2: a lasting row with no usable offer on 3 visits is recycled at once for a new shortage of its region", () => {
  const state = {};
  // Fill region 2's quota (768 / 100 -> 7 rows) with reachable shortages at t=0.
  const first = [201, 211, 221, 231, 241, 251, 261];
  let m = make(state, 0);
  for (const s of first) assert.equal(m.noteTarget(key(s), true).full, undefined);
  m = make(state, 0);
  assert.equal(m.noteTarget(key(271), true).full, true, "region full");
  // 1 h later all are lasting; 281's row is missed on 2 visits only, 201's on 3.
  const at = 1 * HOUR + 1;
  m = make(state, at);
  for (const s of first) assert.equal(m.noteTarget(key(s), true).lasting, true);
  for (let i = 0; i < 3; i++) m.noteRemoteOffer?.(key(201), false);
  for (let i = 0; i < 2; i++) m.noteRemoteOffer?.(key(211), false);
  m = make(state, at + 1);
  assert.equal(m.noteTarget(key(271), true).full, undefined, "took the 3-miss row (not 2 x lasting old yet)");
  const clocks = state.factionMarkets.importShortages;
  assert.equal(clocks[key(201)], undefined, "the unserved row went");
  assert.ok(clocks[key(211)], "a 2-miss row stays");
  m = make(state, at + 2);
  assert.equal(m.noteTarget(key(281), true).full, true, "no other row qualifies yet");
});

test("P2: a visit that finds a usable offer clears the miss count; a served row is kept", () => {
  const state = {};
  let m = make(state, 0);
  m.noteTarget(key(201), true);
  m = make(state, HOUR + 1);
  m.noteRemoteOffer?.(key(201), false); m.noteRemoteOffer?.(key(201), false);
  m.noteRemoteOffer?.(key(201), true);
  assert.equal(state.factionMarkets.importShortages[key(201)].noOffer, undefined);
  m.noteRemoteOffer?.(key(201), false);
  assert.equal(state.factionMarkets.importShortages[key(201)].noOffer, 1);
});

test("migration: a b28-shaped table (no reach marks) loses its unreachable rows in batches; reachable rows keep their age", () => {
  const clocks = {};
  for (let i = 0; i < 100; i++) clocks[key(202 + 10 * (i % 9), 34 + i)] = { since: 5, seen: 5 };   // unreachable systems
  for (let i = 0; i < 20; i++) clocks[key(201, 500 + i)] = { since: 7, seen: 7 };                  // reachable
  const state = { factionMarkets: { importShortages: clocks } };
  make(state, 100);
  assert.equal(state.factionMarkets.importShortagesReachChecked, undefined, "64 per run: not done yet");
  make(state, 100);
  assert.equal(state.factionMarkets.importShortagesReachChecked, 1);
  const left = Object.entries(state.factionMarkets.importShortages);
  assert.equal(left.length, 20);
  assert.ok(left.every(([, row]) => row.since === 7 && !("reach" in row)), "reachable rows kept with their age, shape unchanged");
  assert.equal(state.factionMarkets.importShortagesReachPending, undefined, "the one-time list is gone");
  // Without the option nothing is checked or removed.
  const old = { factionMarkets: { importShortages: { [key(202)]: { since: 1, seen: 1 } } } };
  make(old, 100, { servableClocks: false });
  assert.ok(old.factionMarkets.importShortages[key(202)]);
});

test("R8 must 2: a full region answers full without any reach lookup; the reach answer is cached once", () => {
  const state = {};
  let m = make(state, 0);
  for (const s of [201, 211, 221, 231, 241, 251, 261]) m.noteTarget(key(s), true);   // region 2 quota full
  let calls = 0;
  const counting = { reach: (f, system) => { if (system === 292) calls++; return hooks.reach(f, system); } };
  m = make(state, 10, counting);
  assert.equal(m.noteTarget(key(292), true).full, true);
  assert.equal(calls, 0, "no reach lookup for a row that would not be created");
  const fresh = {};
  m = make(fresh, 10, counting);
  assert.equal(m.noteTarget(key(292), true).noReach, true);
  m = make(fresh, 20, counting);
  assert.equal(m.noteTarget(key(292, 35), true).noReach, true);
  assert.equal(calls, 1, "one lookup per faction:system, then the servable cache answers");
});

test("R8 code must 1: a visit with no offer whose import regions were not all read (book cap) is no miss", () => {
  const state = {};
  let m = make(state, 0);
  m.noteTarget(key(201), true);
  m = make(state, HOUR + 1);
  for (let i = 0; i < 5; i++) m.noteRemoteOffer?.(key(201), false, false);
  assert.equal(state.factionMarkets.importShortages[key(201)].noOffer, undefined, "unread regions: no evidence, no miss");
  m.noteRemoteOffer?.(key(201), false, true);
  assert.equal(state.factionMarkets.importShortages[key(201)].noOffer, 1, "all read, nothing usable: one miss");
  m.noteRemoteOffer?.(key(201), true, false);
  assert.equal(state.factionMarkets.importShortages[key(201)].noOffer, undefined, "an offer found always resets");
});

test("R8 code must 2: the servable answer is kept per injected reach - two reach maps never share an answer", () => {
  const none = { reach: (f, system) => new Map([[system, 0]]) };            // reaches nothing else
  const wide = { reach: (f, system) => new Map([[system, 0], [system + 100, 2]]) };
  const a = {}, b = {};
  assert.equal(make(a, 10, none).noteTarget(key(293), true).noReach, true);
  assert.equal(make(b, 10, wide).noteTarget(key(293), true).noReach, undefined, "the other reach answers for itself");
  assert.ok(b.factionMarkets.importShortages[key(293)]);
});

test("a station whose system cannot be read is never refused or dropped (cannot be judged)", () => {
  const state = {};
  const m = make(state, 10, { stationSystemOf: () => 0 });
  assert.equal(m.noteTarget("500001:1:34", true).noReach, undefined);
  assert.deepEqual(state.factionMarkets.importShortages["500001:1:34"], { since: 10, seen: 10 });
});
