"use strict";
require("./helpers/testEnv")();

// b22 R2: NPC seed-stock restock. The PURE rules (Market SPEC-b22-R2-npc-restock-20261109, sections 1-4, 6):
// scope, price, sources, shop lock, phantom guard, idempotent id, config. No daemon, no clock, no engine.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const rules = require("../src/_secondary/factionMarkets/npcRestock");
const starterVendor = require("../src/_secondary/factionMarkets/starterVendor");
const { loadUniverse } = require("../src/_secondary/phantomBids/universe");

const HOUR = 3_600_000;
const M = 0.05;
const base = { anchor: 100, previous: 100, bestAsk: null, bestBid: null, phantomCeil: 0, markup: M, walk: 0.1, seed: "60001:34:1" };

// CONTROL (green before and after): the fixtures below lean on these facts about the shop.
test("control: the two shop stations and their list prices exist", () => {
  assert.deepEqual(starterVendor.getStationIDs().sort(), [60000682, 60003760]);
  const item = starterVendor.getItems()[0];
  assert.equal(starterVendor.isShopKey(60003760, item.typeID), true);
  assert.equal(starterVendor.listPrice(item.typeID), item.priceISK);
});

test("C1 config: defaults, and every invalid or out-of-range key falls back to its documented default", () => {
  const d = rules.readConfig({});
  assert.deepEqual(
    [d.intervalMs, d.lines, d.books, d.pageRows, d.markup, d.walk],
    [48 * HOUR, 32, 8, 256, 0.05, 0.1],
  );
  const bad = rules.readConfig({
    livingEconomyNpcRestockIntervalHours: 3, livingEconomyNpcRestockLinesPerPulse: 500,
    livingEconomyNpcRestockBooksPerPulse: 0, livingEconomyNpcRestockScanPageRows: "x",
    livingEconomyNpcRestockMarkupPercent: 99, livingEconomyNpcRestockPriceWalkPercent: -1,
  });
  assert.deepEqual([bad.intervalMs, bad.lines, bad.books, bad.pageRows, bad.markup, bad.walk],
    [48 * HOUR, 32, 8, 256, 0.05, 0.1], "each invalid key resolves to its own default");
  const ok = rules.readConfig({
    livingEconomyNpcRestockIntervalHours: 12, livingEconomyNpcRestockLinesPerPulse: 128,
    livingEconomyNpcRestockBooksPerPulse: 16, livingEconomyNpcRestockScanPageRows: 1024,
    livingEconomyNpcRestockMarkupPercent: 25, livingEconomyNpcRestockPriceWalkPercent: 0,
  });
  assert.deepEqual([ok.intervalMs, ok.lines, ok.books, ok.pageRows, ok.markup, ok.walk],
    [12 * HOUR, 128, 16, 1024, 0.25, 0]);
});

test("R1/SC1/SC2 scope: sold-down non-economy lines with stock only", () => {
  const eco = new Set(["1:34"]);
  const isEco = (s, t) => eco.has(`${s}:${t}`);
  const row = (o) => ({ station_id: 1, type_id: 35, quantity: 5, initial_quantity: 10, price: 9, region_id: 7, ...o });
  assert.equal(rules.isRestockable(row({}), isEco), true);
  assert.equal(rules.isRestockable(row({ type_id: 34 }), isEco), false, "an economy key is faction production stock");
  assert.equal(rules.isRestockable(row({ quantity: 10 }), isEco), false, "a full line gets no write");
  assert.equal(rules.isRestockable(row({ quantity: 12 }), isEco), false, "over initial is never touched");
  assert.equal(rules.isRestockable(row({ initial_quantity: 0, quantity: 0 }), isEco), false, "unstocked rows are never created");
  assert.equal(rules.isRestockable(row({ quantity: 0 }), isEco), true, "a sold-out line restocks");
});

test("R2 due: a line restocks again only 48 h of sim time after its last restock", () => {
  const state = rules.newState(), lines = {};
  const iv = 48 * HOUR;
  assert.equal(rules.isDue(lines, "1:35", 1000, iv), true, "never restocked");
  rules.recordRestock(state, lines, "1:35", 1000);
  assert.equal(rules.isDue(lines, "1:35", 1000 + iv - 1, iv), false);
  assert.equal(rules.isDue(lines, "1:35", 1000 + iv, iv), true);
});

test("P1 price formula: one row per dominant term, exact values", () => {
  const p = (o) => rules.priceLine({ ...base, ...o });
  assert.equal(p({ bestAsk: 80, bestBid: 50 }).price, 84, "bestAsk x 1.05");
  assert.equal(p({ bestAsk: 80, bestBid: 50 }).term, "ask");
  assert.equal(p({ bestAsk: 70, bestBid: 82 }).price, 86.1, "bestBid x 1.05");
  assert.equal(p({ bestAsk: 70, bestBid: 82 }).term, "bid");
  assert.equal(p({ bestAsk: 50, bestBid: 40, phantomCeil: 90 }).price, 94.5, "phantomCeiling x 1.05");
  assert.equal(p({ bestAsk: 50, bestBid: 40, phantomCeil: 90 }).term, "phantom");
  assert.equal(p({ bestAsk: 10 }).price, 80, "0.8 x anchor floor");
  assert.equal(p({ bestAsk: 10 }).term, "anchor");
  for (const o of [{ bestAsk: 80 }, { bestBid: 99 }, { phantomCeil: 99 }, { bestAsk: 99, bestBid: 99, phantomCeil: 99 }]) {
    const r = p(o);
    for (const v of [o.bestAsk, o.bestBid, o.phantomCeil]) if (v) assert.ok(r.price > v, `NPC ask ${r.price} must be above ${v}`);
  }
});

test("P2 no orders: the walk moves, stays inside [0.8, 1.25] x anchor over 1000 refreshes", () => {
  let previous = 100, lo = Infinity, hi = -Infinity, moved = 0;
  for (let i = 0; i < 1000; i++) {
    const r = rules.priceLine({ ...base, previous, seed: `60001:34:${i}` });
    assert.equal(r.action, "restock");
    assert.ok(r.price >= 80 - 1e-9 && r.price <= 125 + 1e-9, `price ${r.price} outside the band`);
    if (r.price !== previous) moved++;
    lo = Math.min(lo, r.price); hi = Math.max(hi, r.price); previous = r.price;
  }
  assert.ok(moved > 900, `prices must move (moved ${moved})`);
  assert.ok(hi > lo + 5, "the walk covers a range");
  assert.deepEqual(rules.priceLine({ ...base, seed: "x" }), rules.priceLine({ ...base, seed: "x" }), "deterministic per seed");
  assert.equal(rules.priceLine({ ...base, walk: 0 }).price, 100, "walk 0 = price kept");
});

test("P3 band: a floor above 2 x anchor is not restocked and says why", () => {
  const r = rules.priceLine({ ...base, bestAsk: 200 });
  assert.equal(r.action, "skip");
  assert.equal(r.blocker, "NPC_RESTOCK_PRICE_BAND");
  assert.equal(rules.priceLine({ ...base, bestAsk: 190 }).action, "restock", "190 x 1.05 = 199.5 is inside");
});

test("R5 sources: only player/living_station asks and player/living_economy bids count", () => {
  const o = (source, price, extra) => ({ source, price, vol_remaining: 1, ...extra });
  const book = {
    sells: [o("seed", 1), o("phantom", 2), o("npc", 3), o("living_economy", 4), o("player", 90), o("living_station", 95), o("player", 0)],
    buys: [o("seed", 500), o("phantom", 600), o("living_station", 700), o("player", 40), o("living_economy", 55)],
  };
  assert.deepEqual(rules.bestOrders(book), { bestAsk: 90, bestBid: 55 });
  assert.deepEqual(rules.bestOrders({ sells: [o("seed", 1)], buys: [] }), { bestAsk: null, bestBid: null });
  assert.deepEqual(rules.bestOrders(null), { bestAsk: null, bestBid: null });
});

test("R6/SH1 shop lock: the list price is kept, and the line is restocked only when it already clears the floor", () => {
  const keep = rules.priceLine({ ...base, shopPrice: 100, bestAsk: 90 });
  assert.equal(keep.action, "restock");
  assert.equal(keep.price, null, "null new_price = the daemon keeps the list price");
  const skipped = rules.priceLine({ ...base, shopPrice: 100, bestAsk: 99 });
  assert.equal(skipped.action, "skip");
  assert.equal(skipped.blocker, "NPC_RESTOCK_SHOP_LOCK");
  assert.equal(rules.priceLine({ ...base, shopPrice: 100, phantomCeil: 96 }).action, "skip", "list below phantom x 1.05");
  assert.equal(rules.priceLine({ ...base, shopPrice: 100 }).action, "restock", "no orders at all: the shop keeps its price");
  assert.equal(rules.priceLine({ ...base, shopPrice: 100 }).price, null);
});

test("R7/G1 guard table: every shop type with a phantom row is skipped or restocked above its ceiling", () => {
  const universe = loadUniverse(path.join(__dirname, "../src/_secondary/phantomBids/phantomBidUniverse.json"), {});
  const failures = [];
  let checked = 0, skipped = 0;
  for (const item of starterVendor.getItems()) {
    const ceiling = universe.ceilingOf(item.typeID);
    if (!(ceiling > 0)) continue;
    checked++;
    const r = rules.priceLine({ ...base, anchor: item.priceISK, previous: item.priceISK, shopPrice: item.priceISK, phantomCeil: ceiling });
    if (r.action === "skip") { skipped++; continue; }
    if (!(item.priceISK > ceiling)) failures.push(`${item.typeID} ${item.name}: list ${item.priceISK} <= phantom ceiling ${ceiling}`);
    // a non-shop line of the same type: P must be above the ceiling too
    const free = rules.priceLine({ ...base, anchor: item.priceISK, previous: item.priceISK, phantomCeil: ceiling });
    if (free.action === "restock" && !(free.price > ceiling)) failures.push(`${item.typeID} ${item.name}: NPC ask ${free.price} <= ceiling ${ceiling}`);
  }
  assert.ok(checked > 0, "the real phantom universe covers at least one shop type");
  assert.deepEqual(failures, [], `guard broken for: ${failures.join("; ")} (${checked} checked, ${skipped} skipped)`);
});

test("I1/R8 reseed id: one id per (line, 48-h window); the next window and other lines differ", () => {
  const iv = 48 * HOUR;
  const id = rules.reseedID(60003760, 34, 100 * HOUR, iv);
  assert.equal(id, `npc-restock:60003760:34:${Math.floor(100 * HOUR / iv)}`);
  assert.equal(rules.reseedID(60003760, 34, 100 * HOUR + 1000, iv), id, "a retry in the same window = the same id");
  assert.notEqual(rules.reseedID(60003760, 34, 144 * HOUR, iv), id, "the next window = a new id");
  assert.notEqual(rules.reseedID(60003760, 35, 100 * HOUR, iv), id);
});

test("T5/N10 lines: a time-ordered index prunes only entries at least 48 h old, oldest first, at most the batch", () => {
  const state = rules.newState(), lines = {};
  const iv = 48 * HOUR;
  for (let i = 0; i < 100; i++) rules.recordRestock(state, lines, `1:${i}`, i * HOUR);
  rules.recordRestock(state, lines, "1:3", 200 * HOUR); // restocked again: young
  const now = 100 * HOUR + iv; // entries restocked before hour 100 are >= 48 h old
  const removed = rules.prune(lines, now, iv, 32);
  assert.equal(removed.length, 32, "bounded by the batch");
  assert.deepEqual(removed.slice(0, 3), ["1:0", "1:1", "1:2"], "oldest first");
  assert.equal(lines["1:0"], undefined);
  const more = [...rules.prune(lines, now, iv, 32), ...rules.prune(lines, now, iv, 32), ...rules.prune(lines, now, iv, 32)];
  assert.ok(more.length > 0);
  assert.equal(lines["1:3"].atMs, 200 * HOUR, "an entry restocked again survives (its old queue entry is stale)");
  assert.equal(lines["1:99"], undefined);
  assert.deepEqual(rules.prune(lines, now, iv, 32), [], "nothing left to prune");
  assert.equal(rules.trackedCount(lines), Object.keys(lines).length, "the count stays exact");
  assert.deepEqual(lines["1:3"], { lineKey: "1:3", atMs: 200 * HOUR }, "plain {lineKey, atMs} row");
  const young = rules.newState(), youngLines = {};
  for (let i = 0; i < 50; i++) rules.recordRestock(young, youngLines, `2:${i}`, 1000 + i);
  assert.deepEqual(rules.prune(youngLines, 1000 + iv - 1, iv, 32), [], "nothing younger than 48 h is ever evicted");
});

test("T4 the flat row and the lines survive a save/reload round trip and junk is repaired", () => {
  const state = rules.newState(), lines = {};
  rules.recordRestock(state, lines, "1:35", 5 * HOUR);
  state.cursor = { station_id: 1, type_id: 35 };
  assert.deepEqual(rules.normalizeState(JSON.parse(JSON.stringify(state))), state);
  assert.deepEqual(rules.normalizeLines(JSON.parse(JSON.stringify(lines))), lines);
  assert.deepEqual(rules.normalizeState(null), rules.newState());
  assert.deepEqual(rules.normalizeLines({ "1:2": { lineKey: "1:2", atMs: "x" }, "3:4": { lineKey: "3:4", atMs: 7 }, "5:6": { lineKey: "other", atMs: 1 } }),
    { "3:4": { lineKey: "3:4", atMs: 7 } });
});

test("N8 prune never sweeps the whole map: no key enumeration of the lines while pruning", () => {
  const state = rules.newState();
  let enumerations = 0;
  const lines = new Proxy({}, { ownKeys(target) { enumerations++; return Reflect.ownKeys(target); } });
  for (let i = 0; i < 500; i++) rules.recordRestock(state, lines, `1:${i}`, i);
  enumerations = 0;
  const removed = rules.prune(lines, 200 * HOUR, 48 * HOUR, 32);
  assert.equal(removed.length, 32);
  assert.equal(enumerations, 0, "prune read the queue head, not the map");
});

test("N10 cap: 16,384 tracked lines; a table full of YOUNG lines is never evicted (the stage defers instead)", () => {
  assert.equal(rules.MAX_ENTRIES, 16384);
  const state = rules.newState(), lines = {};
  for (let i = 0; i < rules.MAX_ENTRIES + 100; i++) rules.recordRestock(state, lines, `1:${i}`, 1000 + i);
  assert.deepEqual(rules.prune(lines, 1000 + 10 * HOUR, 48 * HOUR, 32), []);
  assert.equal(rules.trackedCount(lines), rules.MAX_ENTRIES + 100);
  assert.equal(rules.prune(lines, 1000 + 49 * HOUR, 48 * HOUR, 32).length, 32, "once 48 h old they go, 32 per call, oldest first");
});
