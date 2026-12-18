"use strict";

require("./helpers/testEnv")();

// Kits at cost (corp economy step 3a, 2026-11-21; docs/plans/corp-economy.md
// E7; lib/market/memberPrices).

const test = require("node:test");
const assert = require("node:assert/strict");

const { WAGE_WINDOW_MS, createMemberPrices } = require("../src/_secondary/playerCorporations/market/memberPrices");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const DAY = 24 * 60 * 60 * 1000;

// Type 500 is built from 34 x 10 and 35 x 4 per run, 2 units a run; 600 from 34 and 999 (no value).
const BLUEPRINTS = {
  500: { activities: { manufacturing: { materials: [{ typeID: 34, quantity: 10 }, { typeID: 35, quantity: 4 }], products: [{ typeID: 500, quantity: 2 }] } } },
  600: { activities: { manufacturing: { materials: [{ typeID: 34, quantity: 1 }, { typeID: 999, quantity: 1 }], products: [{ typeID: 600, quantity: 1 }] } } },
};
const staticData = {
  getBlueprintForProduct: (typeID) => BLUEPRINTS[typeID] || null,
  manufacturingOutputPerRun: (_blueprint, typeID) => (BLUEPRINTS[typeID] ? BLUEPRINTS[typeID].activities.manufacturing.products[0].quantity : 1),
};

function setup({ averages = {}, estimates = {} } = {}) {
  const clock = { nowMs: 100 * DAY };
  const realMarket = {
    averageSeen: (typeID) => (averages[typeID] > 0 ? averages[typeID] : null),
    estimate: (typeID) => estimates[typeID] || 0,
  };
  const prices = createMemberPrices({ realMarket, staticData, now: () => clock.nowMs });
  return { prices, clock };
}

test("a built item costs its materials at market value over the units per run, plus the wage per unit", () => {
  const { prices } = setup({ averages: { 34: 5, 35: 20, 500: 9999 } });
  assert.deepEqual(prices.unitCost(CORP, 500), { isk: (10 * 5 + 4 * 20) / 2, priced: true }, "the item's own price is not used");
  prices.recordBuildWage(CORP, { key: "job:1", typeID: 500, units: 10, isk: 300 });
  assert.equal(prices.wagePerUnit(CORP, 500), 30);
  assert.deepEqual(prices.unitCost(CORP, 500), { isk: 65 + 30, priced: true });
  assert.equal(prices.unitCost(OTHER_CORP, 500).isk, 65, "another corp's wages are its own");
});

test("a material with no value: the item's own value, then the catalog estimate, else unpriced", () => {
  const own = setup({ averages: { 34: 5, 600: 70 } });
  assert.deepEqual(own.prices.unitCost(CORP, 600), { isk: 70, priced: true });
  const catalog = setup({ averages: { 34: 5 }, estimates: { 600: 55 } });
  assert.deepEqual(catalog.prices.unitCost(CORP, 600), { isk: 55, priced: true });
  const none = setup({ averages: { 34: 5 } });
  assert.deepEqual(none.prices.unitCost(CORP, 600), { isk: 0, priced: false });
  assert.deepEqual(none.prices.priceLines(CORP, [[34, 3], [600, 2], [0, 1], [34, 0]]), { isk: 15, unpriced: 1 });
  assert.deepEqual(none.prices.priceLines(CORP, new Map([[34, 2]])), { isk: 10, unpriced: 0 });
});

test("without a market or blueprints nothing is priced", () => {
  const prices = createMemberPrices({});
  assert.equal(prices.valueOf(34), 0);
  assert.deepEqual(prices.unitCost(CORP, 500), { isk: 0, priced: false });
  const broken = createMemberPrices({ realMarket: { averageSeen: () => { throw new Error("down"); }, estimate: () => 8 }, staticData: { getBlueprintForProduct: () => { throw new Error("x"); } } });
  assert.deepEqual(broken.unitCost(CORP, 34), { isk: 8, priced: true });
});

test("the build wage is a 7-day average weighted by units, each job once", () => {
  const { prices, clock } = setup();
  assert.equal(prices.recordBuildWage(CORP, { key: "job:1", typeID: 500, units: 10, isk: 100 }), true);
  assert.equal(prices.recordBuildWage(CORP, { key: "job:1", typeID: 500, units: 10, isk: 100 }), false, "a replay");
  assert.equal(prices.recordBuildWage(CORP, { key: "job:2", typeID: 500, units: 30, isk: 900 }), true);
  assert.equal(prices.wagePerUnit(CORP, 500), 25, "(100 + 900) / 40");
  assert.equal(prices.recordBuildWage(CORP, { key: "job:3", typeID: 500, units: 0, isk: 9 }), false, "no units");
  assert.equal(prices.recordBuildWage(CORP, { key: "", typeID: 500, units: 1, isk: 9 }), false, "no key");
  clock.nowMs += WAGE_WINDOW_MS;
  assert.equal(prices.wagePerUnit(CORP, 500), 0, "older than 7 days");
  prices.recordBuildWage(CORP, { key: "job:4", typeID: 500, units: 2, isk: 10 });
  assert.equal(prices.wagePerUnit(CORP, 500), 5);
  assert.equal(prices.wagePerUnit(CORP, 600), 0, "none recorded");
});

test("build wages are kept in the planning table per corp", () => {
  const rows = {};
  const repo = { read: (table, path) => ({ success: true, data: rows[path] }), write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; } };
  createMemberPrices({ repo, now: () => DAY }).recordBuildWage(CORP, { key: "job:1", typeID: 500, units: 4, isk: 40 });
  assert.deepEqual(Object.keys(rows), [`/buildWages/${CORP}`]);
  assert.equal(rows[`/buildWages/${CORP}`][500].perUnit, 10);
  assert.equal(createMemberPrices({ repo, now: () => DAY }).wagePerUnit(CORP, 500), 10, "read back");
  const failing = createMemberPrices({ repo: { read: () => { throw new Error("r"); }, write: () => { throw new Error("w"); } }, log: { warn: () => {} } });
  assert.equal(failing.recordBuildWage(CORP, { key: "job:1", typeID: 500, units: 4, isk: 40 }), false);
  assert.equal(failing.wagePerUnit(CORP, 500), 0);
});

// Review (N9): the row is bounded by what was built in the last 7 days. Each sample carries its job
// key; samples older than 7 days and the types left with none leave the row on the next write.
test("LU: /buildWages keeps only the types built in the last 7 days, and keys only for the samples kept", () => {
  const rows = {};
  const clock = { nowMs: 100 * DAY };
  const repo = { read: (table, path) => ({ success: true, data: rows[path] }), write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; } };
  const prices = createMemberPrices({ repo, now: () => clock.nowMs });
  for (let typeID = 1; typeID <= 40; typeID += 1) prices.recordBuildWage(CORP, { key: `job:${typeID}`, typeID, units: 1, isk: 100 });
  for (let job = 0; job < 80; job += 1) prices.recordBuildWage(CORP, { key: `job:x${job}`, typeID: 500, units: 1, isk: 10 });
  const row = () => rows[`/buildWages/${CORP}`];
  assert.equal(Object.keys(row()).length, 41);
  assert.equal(row()[500].samples.length, 50, "at most 50 samples a type");
  assert.equal(row()[500].keys, undefined, "the keys are the samples' own");
  assert.equal(prices.recordBuildWage(CORP, { key: "job:x79", typeID: 500, units: 1, isk: 10 }), false, "a kept job is recorded once");
  // A week on, one more job: the 40 types and the old samples leave the row.
  clock.nowMs += WAGE_WINDOW_MS;
  assert.equal(prices.recordBuildWage(CORP, { key: "job:new", typeID: 600, units: 2, isk: 40 }), true);
  assert.deepEqual(Object.keys(row()), ["600"]);
  assert.deepEqual(row()[600].samples.map((sample) => sample.key), ["job:new"]);
  assert.ok(JSON.stringify(row()).length < 200, `bounded: ${JSON.stringify(row()).length} bytes`);
  // A type saved before samples carried keys keeps as many keys as it has keyless samples.
  rows[`/buildWages/${CORP}`] = { 700: { perUnit: 5, units: 2, atMs: clock.nowMs, keys: ["old:1", "old:2", "old:3"], samples: [{ atMs: clock.nowMs, units: 2, isk: 10 }] } };
  assert.equal(prices.recordBuildWage(CORP, { key: "old:3", typeID: 700, units: 1, isk: 5 }), false, "the kept sample's key");
  assert.equal(prices.recordBuildWage(CORP, { key: "job:7", typeID: 700, units: 1, isk: 5 }), true);
  assert.deepEqual(row()[700].keys, ["old:3"]);
  assert.equal(row()[700].samples.length, 2);
});
