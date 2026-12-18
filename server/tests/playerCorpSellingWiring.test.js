"use strict";

require("./helpers/testEnv")();

// Corp selling v2's small wiring pieces (LU): the lost-hull cost and its
// corpProvidedHull gate, the squeezed-product notes' bounds, and the Market
// page with a sale run whose lines are missing. Time is passed in.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createSqueezedNotes, recordHullCost } = require("../src/_secondary/playerCorporations/wiring");
const { createCostLedger } = require("../src/_secondary/playerCorporations/market/costLedger");
const { createMarketPage } = require("../src/_secondary/playerCorporations/market/marketPage");

const CORP = 98000001;
const MEMBER = 90000002;
const NOW = 1_800_000_000_000;
const HULL = 603;

const catalog = { getGood: (typeID) => (typeID === HULL ? { priceAnchor: 400_000 } : null) };
const member = (atMs = NOW - 1000) => ({ corporationID: CORP, characterID: MEMBER, lastLoss: { atMs } });

test("a lost corp-provided hull is a cost at its catalog price, once per loss; one the member brought is not", () => {
  const costs = createCostLedger({ now: () => NOW });
  assert.equal(recordHullCost({ costLedger: costs, catalog, member: member(), hull: { typeID: HULL, source: "issued" } }), true);
  assert.equal(recordHullCost({ costLedger: costs, catalog, member: member(), hull: { typeID: HULL, source: "issued" } }), false, "the same loss again");
  assert.equal(recordHullCost({ costLedger: costs, catalog, member: member(NOW - 500), hull: { typeID: HULL, source: "corp" } }), true);
  assert.equal(recordHullCost({ costLedger: costs, catalog, member: member(NOW - 200), hull: { typeID: HULL, source: "bought" } }), false, "the SRP's cost");
  assert.equal(recordHullCost({ costLedger: costs, catalog, member: member(NOW - 100), hull: null }), false);
  assert.deepEqual(costs.totals(CORP).byKind, { hull: 800_000 });
});

test("a catalog that throws records nothing and throws nothing, so the loss's other steps still run", () => {
  const warnings = [];
  const costs = createCostLedger({ now: () => NOW });
  const broken = { getGood: () => { throw new Error("catalog down"); } };
  assert.equal(recordHullCost({ costLedger: costs, catalog: broken, member: member(), hull: { typeID: HULL, source: "issued" }, log: { warn: (text) => warnings.push(text) } }), false);
  assert.equal(costs.totals(CORP).total, 0);
  assert.match(warnings[0], /lost hull not recorded: catalog down/);
  const throwingLedger = { record: () => { throw new Error("store down"); } };
  assert.equal(recordHullCost({ costLedger: throwingLedger, catalog, member: member(), hull: { typeID: HULL, source: "issued" } }), false);
});

test("squeezed notes: kept two hours, at most 100 types a corp (the oldest out) and 1,000 corps", () => {
  let nowMs = NOW;
  const notes = createSqueezedNotes({ now: () => nowMs });
  for (let typeID = 1; typeID <= 150; typeID += 1) notes.note(CORP, { typeID, units: 10, unitCost: 5 });
  const live = notes.live(CORP);
  assert.equal(live.length, 100);
  assert.equal(live[0][0], 51, "the first 50 noted went first");
  // Noting a type again moves it to the back.
  notes.note(CORP, { typeID: 51, units: 20, unitCost: 5 });
  notes.note(CORP, { typeID: 151, units: 10, unitCost: 5 });
  assert.deepEqual(notes.live(CORP).map(([typeID]) => typeID).slice(-2), [51, 151]);
  assert.equal(notes.live(CORP).some(([typeID]) => typeID === 52), false);
  notes.forget(CORP, 151);
  assert.equal(notes.live(CORP).length, 99);
  nowMs += 2 * 60 * 60 * 1000;
  assert.deepEqual(notes.live(CORP), [], "two hours on: gone");
  assert.equal(notes.size(), 0, "and the corp's map with them");
  const many = createSqueezedNotes({ now: () => nowMs, maxCorps: 3 });
  for (let corp = 1; corp <= 5; corp += 1) many.note(CORP + corp, { typeID: 1, units: 1 });
  assert.equal(many.size(), 3);
  assert.deepEqual(many.live(CORP + 1), [], "the first corps noted went first");
  assert.equal(many.live(CORP + 5).length, 1);
});

test("the Market page draws a sale run whose record has no lines", () => {
  const page = createMarketPage({
    surplus: { outbox: () => [], recentSales: () => [], blockedOf: () => [] },
    runs: { listRuns: () => [{ runID: "r1", stage: "taken", stationID: 60000001 }] },
    costs: { totals: () => ({ other: 0 }) },
    pressure: { ledger: () => ({ stations: {}, regions: {} }) },
    board: () => ({ building: [], skipped: [], pipeline: 0 }),
    now: () => NOW,
  });
  const selling = page.describe(CORP).cards.find((card) => card[0] === "Selling now")[1];
  assert.deepEqual(selling, [["Run to station 60000001", "0 lines, on the way"]]);
});
