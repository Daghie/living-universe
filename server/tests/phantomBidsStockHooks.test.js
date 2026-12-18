"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// Phantom bids: edits to stock code that need no new module (procurement price rule, snapshot schema).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const src = path.join(__dirname, "../src");
const procurement = require(path.join(src, "space/npc/ambientTraffic/livingEconomyProcurement"));
const { buildMarketSnapshot } = require(path.join(src, "_secondary/factionMarkets/snapshot"));
const T0 = 100 * 86_400_000;

test("procurement ignores phantom bids when it prices against the best other bid", () => {
  const compute = procurement._testing.computeCompetitivePrice;
  const good = { priceAnchor: 100 };
  const phantom = { source: "seed", price: 55, seed_source: "phantom" };
  const playerBid = { source: "player", price: 70 };
  const book = (buys) => ({ buys, sells: [{ price: 120 }] });
  assert.equal(compute(book([phantom]), good), compute(book([]), good), "a phantom bid alone changes nothing");
  assert.equal(compute(book([phantom, playerBid]), good), Math.round(70 * 1.0025 * 100) / 100, "player bids still count");
  assert.equal(compute(book([phantom]), good), 98.4, "falls back to 0.82 x ask, not 0.55");
});


test("a real (non-phantom) seed bid keeps its old effect on procurement pricing", () => {
  const compute = procurement._testing.computeCompetitivePrice;
  const out = compute({ buys: [{ source: "seed", price: 90 }], sells: [{ price: 120 }] }, { priceAnchor: 100 });
  assert.equal(out, Math.round(90 * 1.0025 * 100) / 100);
});


test("snapshot schema 3 carries the phantomBids block; without input it says so instead of faking zeros", () => {
  const withBlock = buildMarketSnapshot({ nowMs: T0, phantomBids: { enabled: true, state: "running", rowsLive: 12 } });
  assert.equal(withBlock.schemaVersion, 3);
  assert.deepEqual(withBlock.phantomBids, { enabled: true, state: "running", rowsLive: 12 });
  const without = buildMarketSnapshot({ nowMs: T0 });
  assert.equal(without.schemaVersion, 3);
  assert.equal(without.phantomBids, null);
});


test("schema 3 is schema 2 plus phantomBids: every schema-2 field is present and unchanged (golden taken from the pristine 8ea0856a module)", () => {
  const golden = require("./fixtures/phantomBidsSnapshotSchema2.golden.json");
  const input = require("./fixtures/phantomBidsSnapshotInput.js");
  const block = { enabled: true, state: "running", rowsLive: 3 };
  const withBlock = JSON.parse(JSON.stringify(buildMarketSnapshot({ ...input(), phantomBids: block })));
  const without = JSON.parse(JSON.stringify(buildMarketSnapshot(input())));
  assert.equal(golden.schemaVersion, 2);
  assert.equal(withBlock.schemaVersion, 3);
  // b27 L6b added `freight` (paid haulers) the same way: a Monitor read-model block computed on each call from
  // trade rows and accounts; the snapshot itself is never persisted, so no stored schema-3 snapshot exists to migrate.
  assert.deepEqual(Object.keys(withBlock).filter((key) => !(key in golden)), ["brokerBudgets", "datacoreSalePiles", "freight", "phantomBids"], "only phantomBids, the b22 C3 brokerBudgets / datacoreSalePiles rows and the b27 L6b freight rows were added");
  assert.deepEqual(Object.keys(golden).filter((key) => !(key in withBlock)), [], "no schema-2 field went missing");
  // b22 C3 added brokerBudgets, 3b datacoreSalePiles (Monitor rows); b23 C2 added buyingGuards...skipped.seedReserve (always 0 here).
  const strip = ({ schemaVersion, phantomBids, brokerBudgets, datacoreSalePiles, freight, ...rest }) => {
    const copy = JSON.parse(JSON.stringify(rest));
    for (const faction of (copy.buyingGuards && copy.buyingGuards.factions) || []) {
      if (faction.skipped && faction.skipped.seedReserve === 0) delete faction.skipped.seedReserve;
    }
    return copy;
  };
  assert.deepEqual(strip(withBlock), strip(golden), "every schema-2 field is unchanged");
  assert.deepEqual(strip(without), strip(golden), "also without a phantom block");
  assert.deepEqual(withBlock.phantomBids, block);
  assert.equal(without.phantomBids, null);
  // A world from before b27 L6b (trade rows without freight fields, accounts without freightDay) reads as no freight.
  assert.deepEqual(withBlock.freight, []);
  assert.deepEqual(without.freight, []);
});

test("b27 L6b: freight rows on trades do not change any schema-2 field", () => {
  const golden = require("./fixtures/phantomBidsSnapshotSchema2.golden.json");
  const input = require("./fixtures/phantomBidsSnapshotInput.js");
  const base = input();
  const trades = Object.values(base.stationTrades || {});
  const buy = trades.find((row) => row && row.kind === "buy");
  if (buy) Object.assign(buy, { freightFeeCents: 12_345, freightFeeFullCents: 20_000, freightJumps: 3, freightM3: 10 });
  const result = JSON.parse(JSON.stringify(buildMarketSnapshot(base)));
  const strip = ({ schemaVersion, phantomBids, brokerBudgets, datacoreSalePiles, freight, ...rest }) => {
    const copy = JSON.parse(JSON.stringify(rest));
    for (const faction of (copy.buyingGuards && copy.buyingGuards.factions) || []) {
      if (faction.skipped && faction.skipped.seedReserve === 0) delete faction.skipped.seedReserve;
    }
    return copy;
  };
  assert.deepEqual(strip(result), strip(golden), "schema-2 fields unchanged with freight rows present");
  if (buy) assert.equal(result.freight.reduce((sum, row) => sum + row.trips, 0), 1);
});
