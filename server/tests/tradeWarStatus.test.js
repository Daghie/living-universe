"use strict";

// Market lane C: the trade-war status projection (factionMarkets/warStatus.js) and the projection row the
// Monitor and /tradewars read. Pure: a literal state in, rows out -- no universe, no store, no clock.
//
// Rows are RED on dev before this lane: warStatus.js does not exist there, so this file cannot even load.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const warStatus = require("../src/_secondary/factionMarkets/warStatus");
const { summarizeFactionMarkets } = require("../src/_secondary/factionMarkets/projection");

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 200 * DAY;
const OPEN = "tw:500001:500002:10000002:1";
const CLOSED = "tw:500003:500004:10000033:2";
const TYPE_A = 34, TYPE_B = 35, TYPE_C = 36;

function state({ withWar = true } = {}) {
  const campaigns = withWar ? {
    [OPEN]: {
      id: OPEN, factionID: 500001, enemyFactionID: 500002, regionID: 10000002,
      basket: [{ typeID: TYPE_A, mode: "undercut" }, { typeID: TYPE_B, mode: "premium" }, { typeID: TYPE_C, mode: "premium" }],
      budgetCents: 1_000_000_00, spentCents: 250_000_00, counted: {},
      openedAtMs: NOW - 2 * DAY, endsAtMs: NOW + 5 * DAY, status: "open",
    },
    [CLOSED]: {
      id: CLOSED, factionID: 500003, enemyFactionID: 500004, regionID: 10000033,
      basket: [{ typeID: TYPE_A, mode: "undercut" }],
      budgetCents: 500_000_00, spentCents: 500_000_00, counted: {},
      openedAtMs: NOW - 9 * DAY, endsAtMs: NOW - 2 * DAY, status: "closed", closeReason: "BUDGET",
    },
  } : {};
  return {
    factionMarkets: { tradeWars: { checkedAtMs: NOW, campaigns } },
    stationTrades: {
      // A war ask half sold: quantity 100, 40 remain -> 60 units moved.
      t1: { tradeID: "t1", kind: "sell", typeID: TYPE_A, stationID: 60000001, quantity: 100, remainingQuantity: 40,
        price: 10, tradeWarCampaignID: OPEN, tradeWarPerUnitCents: 3 },
      // A book copy uses vol_remaining; already fully sold.
      t2: { tradeID: "t2", kind: "sell", typeID: TYPE_B, quantity: 20, vol_remaining: 0,
        price: 5, tradeWarCampaignID: OPEN, tradeWarPerUnitCents: 1 },
      // Not a war row: no campaign tag, and must not count anywhere.
      t3: { tradeID: "t3", kind: "sell", typeID: TYPE_A, quantity: 999, remainingQuantity: 0, price: 10 },
      // A buy row that happens to carry the campaign id is not a war ask.
      t4: { tradeID: "t4", kind: "buy", typeID: TYPE_A, quantity: 500, tradeWarCampaignID: OPEN },
      // A closed campaign's old ask still counts its fill.
      t5: { tradeID: "t5", kind: "sell", typeID: TYPE_A, quantity: 10, remainingQuantity: 6,
        price: 9, tradeWarCampaignID: CLOSED, tradeWarPerUnitCents: 2 },
    },
    procurement: { orders: {
      o1: { orderID: "o1", typeID: TYPE_B, remainingQuantity: 5, price: 100,
        tradeWar: { campaignID: OPEN, basePrice: 90 },
        fillReceipts: {
          r1: { state: "settled", quantity: 7, price: 104 },
          r2: { state: "prepared", quantity: 99, price: 104 },
          r3: { state: "settled", quantity: 2, price: 103 },
        } },
      o2: { orderID: "o2", typeID: TYPE_C, remainingQuantity: 5, price: 100,
        tradeWar: { campaignID: CLOSED, basePrice: 90 },
        fillReceipts: { r4: { state: "settled", quantity: 4, price: 105 } } },
      o3: { orderID: "o3", typeID: TYPE_C, remainingQuantity: 1, price: 100,
        fillReceipts: { r5: { state: "settled", quantity: 1000, price: 105 } } },
    } },
  };
}

test("C-status-1 one row per campaign: names, goods, budget percent, days left, status order", () => {
  const rows = warStatus.summarizeTradeWars(state(), NOW);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, OPEN, "open campaigns sort first");
  assert.equal(rows[0].factionName, "Caldari State");
  assert.equal(rows[0].enemyFactionName, "Minmatar Republic");
  assert.equal(rows[0].regionID, 10000002);
  assert.equal(rows[0].goods, 3);
  assert.equal(rows[0].budgetISK, 1_000_000);
  assert.equal(rows[0].spentISK, 250_000);
  assert.equal(rows[0].spentPercent, 25);
  assert.equal(rows[0].daysLeftMs, 5 * DAY);
  assert.equal(rows[1].status, "closed");
  assert.equal(rows[1].closeReason, "BUDGET");
  assert.equal(rows[1].daysLeftMs, 0, "a closed campaign has no days left");
  assert.equal(rows[1].spentPercent, 100);
});

test("C-status-2 war score counts units the market moved: sold war asks plus settled premium fills only", () => {
  const rows = warStatus.summarizeTradeWars(state(), NOW);
  const open = rows.find(row => row.id === OPEN);
  // 60 (t1) + 20 (t2) sold through asks; 7 + 2 settled premium units (the prepared receipt never counts).
  assert.deepEqual(open.score, { soldThroughAsks: 80, boughtThroughBids: 9, total: 89 });
  const closed = rows.find(row => row.id === CLOSED);
  // 4 units sold through the old ask (t5: 10 - 6) and 4 units of premium fill.
  assert.deepEqual(closed.score, { soldThroughAsks: 4, boughtThroughBids: 4, total: 8 });
});

test("C-status-3 top movers rank by units, are capped, and never include untagged rows", () => {
  const open = warStatus.summarizeTradeWars(state(), NOW).find(row => row.id === OPEN);
  assert.deepEqual(open.topMovers, [
    { typeID: TYPE_A, units: 60 },
    { typeID: TYPE_B, units: 29 },
  ]);
  assert.ok(!open.topMovers.some(row => row.typeID === TYPE_C), "the untagged order's 1000 units are not a war move");
});

test("C-status-4 no engine state (switch off) is an empty list, never a guess or a throw", () => {
  assert.deepEqual(warStatus.summarizeTradeWars({}, NOW), []);
  assert.deepEqual(warStatus.summarizeTradeWars(state({ withWar: false }), NOW), []);
  assert.deepEqual(warStatus.summarizeWarSpend({}), { warsOpen: 0, warGoods: 0, warSpendISK: 0, warBudgetISK: 0, warScoreUnits: 0 });
});

test("C-status-5 war spend summary counts open campaigns only", () => {
  const spend = warStatus.summarizeWarSpend(state());
  assert.deepEqual(spend, { warsOpen: 1, warGoods: 3, warSpendISK: 250_000, warBudgetISK: 1_000_000, warScoreUnits: 89 });
});

test("C-status-6 the Monitor projection carries the same rows (score and movers), not the old list", () => {
  const summary = summarizeFactionMarkets(state({ withWar: false }), NOW, { employerOf: () => null });
  assert.ok(Array.isArray(summary.tradeWars));
  // No campaigns: nothing to read. With campaigns, the row is the warStatus shape.
  const withWars = summarizeFactionMarkets(state(), NOW, { employerOf: () => null });
  const open = withWars.tradeWars.find(row => row.id === OPEN);
  assert.equal(open.factionName, "Caldari State");
  assert.equal(open.score.total, 89);
  assert.equal(open.topMovers[0].typeID, TYPE_A);
});

// The FINAL review (Opus, 8 Dec 2026) F1: the notice stage needs a per-pulse id -> status map that
// touches no station trade, and a one-campaign summary that is the same row the full walk emits.
test("C-status-7 the per-pulse status map and one-campaign summary match the full status walk", () => {
  const scene = state();
  const rows = warStatus.summarizeTradeWars(scene, NOW);
  assert.deepEqual([...warStatus.campaignStatuses(scene).entries()],
    rows.map(row => [row.id, row.status]),
    "same campaigns, same order, same statuses as summarizeTradeWars");
  assert.deepEqual(warStatus.summarizeCampaign(scene, OPEN, NOW), rows.find(row => row.id === OPEN),
    "open row: byte-identical to the full walk");
  assert.deepEqual(warStatus.summarizeCampaign(scene, CLOSED, NOW), rows.find(row => row.id === CLOSED),
    "closed row (score and top movers included): byte-identical to the full walk");
  assert.equal(warStatus.summarizeCampaign(scene, "tw:nope", NOW), null, "unknown campaign: no row, never a guess");
  assert.deepEqual([...warStatus.campaignStatuses({}).entries()], [], "no engine state: an empty map");
  assert.deepEqual([...warStatus.campaignStatuses(state({ withWar: false })).entries()], [],
    "no campaigns: an empty map");
});
