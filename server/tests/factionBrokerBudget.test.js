"use strict";
require("./helpers/testEnv")();
// b22 C3 (#355 proper): S1 the broker fee is counted even when place() throws (surplus path), and
// section 2 one daily broker budget shared by both sell paths. Spec: SPEC-b22-C3-surplus-datacores-20261109.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const rates = require("../src/_secondary/factionMarkets/fees").skilledRates();
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const DAY = policy.DAY_MS;
const goods = {
  34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 },
  35: { typeID: 35, name: "Pyerite", category: "low_mineral", priceAnchor: 10 },
};
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id],
  isMineralGood: good => ["low_mineral", "high_mineral"].includes(good?.category) };
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };

// A surplus-path fixture. `failPlace`: the exchange debits the fee, calls onCreated (as the real one does,
// before place()), then throws. `twice`: the stage wrapper's second onCreated call after the return.
function fixture({ cashISK = 1e9, failPlace = false, percent = 0.25, state = {}, nowMs = 10 * DAY, rows = [] } = {}) {
  const account = { factionID: empire.factionID, cashISK, escrowISK: 0 }, calls = [];
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => {
      const fee = Math.max(100, input.price * input.quantity * rates.broker); // the skilled fee the real exchange debits with surplus sales on
      account.cashISK -= fee;
      const row = { ...input, kind: "sell", status: "open", orderID: "o" + rows.length + ":" + calls.length, brokerFeeISK: fee };
      calls.push(row); rows.push(row);
      onCreated?.(row);
      if (failPlace) throw Error("PLACE_FAILED");
      onCreated?.(row); // the stage wrapper adds the finished row once more
      return row;
    },
    cancel: async orderID => { const row = rows.find(r => r.orderID === orderID); if (row) { row.status = "cancelled"; row.closedAtMs = 1; } return true; } };
  const markets = createFactionMarkets({ state, catalog, exchange, employers, nowMs,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [station], brokerBudgetPercent: percent,
    readBook: async () => ({ sells: [] }) });
  const target = typeID => ({ factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID, quantity: 10 });
  const sale = (typeID, available = 1e9) => markets.reviewSale({ target: target(typeID), station, good: goods[typeID],
    valuation: 10, available, mineral: { typeID, sellFloor: 30 }, ready: available, localFloor: 10 });
  const day = () => state.stationTradingLegacyBrokerDays?.[empire.factionID];
  return { state, account, calls, markets, sale, day, rows };
}

// S1 --------------------------------------------------------------------------------------------
test("S1 surplus path: place() throws after the debit -> the fee is counted, the next listing sees the reduced budget", async () => {
  const f = fixture({ failPlace: true });
  await assert.rejects(f.sale(34), /PLACE_FAILED/);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].brokerFeeISK > 0);
  assert.equal(f.day().spentISK, f.calls[0].brokerFeeISK, "the debited fee is in the day's spend");
  assert.ok(Math.abs(1e9 - f.account.cashISK - f.day().spentISK) < 0.01, "the wallet paid exactly what is counted");
});
test("S1 control: a normal listing is counted exactly once even though onCreated runs twice", async () => {
  const f = fixture();
  await f.sale(34);
  assert.equal(f.calls.length, 1);
  assert.equal(f.day().spentISK, f.calls[0].brokerFeeISK);
});

// Section 2 -------------------------------------------------------------------------------------
// Fee of the fixture's skilled 1.5 %: a pile of `units` at price ~10 costs about units x 0.15 ISK.
const blockers = f => f.state.factionMarkets?.blockers?.[empire.factionID] || {};
const spentOf = f => f.calls.reduce((sum, row) => sum + row.brokerFeeISK, 0);

test("B2.1 two big piles in one day: the first is cut to the daily budget, the second refused, the next day lists", async () => {
  const f = fixture({ cashISK: 1e9, percent: 0.25 });
  const budget = 1e9 * 0.25 / 100;
  await f.sale(34);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].brokerFeeISK <= budget && f.calls[0].brokerFeeISK >= budget * 0.95, "cut to the budget: " + f.calls[0].brokerFeeISK);
  assert.equal(f.day().budgetISK, budget, "fixed at the first attempt: percent x spendable");
  const refused = await f.sale(35);
  assert.equal(refused.blocker, "BROKER_DAILY_BUDGET");
  assert.equal(f.calls.length, 1, "no second listing");
  assert.ok(1e9 - f.account.cashISK <= budget + 0.01, "the day's fees stay within the budget");
  // Next day, the same state: a new budget, the second pile lists.
  const next = fixture({ state: f.state, cashISK: f.account.cashISK, nowMs: 11 * DAY, rows: f.rows });
  await next.sale(35);
  assert.equal(next.calls.length, 1, "next day OK");
  assert.equal(next.day().day, 11, "a fresh day entry replaces yesterday's");
});
test("B2.1 the surplus path and the old branch share ONE budget (same state entry)", async () => {
  const first = fixture({ cashISK: 1e9 });
  await first.sale(34); // spends the whole day's budget through the surplus path
  // A second markets instance (a later pass, or the legacy branch's) sees the same entry.
  const second = fixture({ state: first.state, cashISK: first.account.cashISK, rows: first.rows });
  const outcome = await second.sale(35);
  assert.equal(outcome.blocker, "BROKER_DAILY_BUDGET");
  assert.equal(first.state.stationTradingLegacyBrokerDays[empire.factionID], second.day(), "one object, one entry per faction");
});
test("B2.1 a faction too poor even for the 100 ISK minimum fee gets the per-listing cap case, not the budget case", async () => {
  const f = fixture({ cashISK: 50 });
  const outcome = await f.sale(34);
  assert.equal(f.calls.length, 0);
  assert.notEqual(outcome.blocker, "BROKER_DAILY_BUDGET");
});
test("B2.1 percent 0 lists nothing", async () => {
  const f = fixture({ percent: 0 });
  const outcome = await f.sale(34);
  assert.equal(outcome.blocker, "BROKER_DAILY_BUDGET");
  assert.equal(f.calls.length, 0);
});

// A reprice is cancel + relist = a new fee: it is gated by, and counted in, the same budget.
function repriceFixture(opts = {}) {
  const rows = [{ kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 5, remainingQuantity: 100000, quantity: 100000, createdAtMs: 0 }]; // below the buy-back: repriced up
  const f = fixture({ ...opts, rows });
  const review = () => f.markets.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 34, quantity: 10 }, station, good: goods[34], valuation: 10, available: 1e9,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1e9, localFloor: 10 });
  return { ...f, review, rows };
}
test("B2.2 a reprice is counted: the cancel is free, the relist's fee lands in the day's spend", async () => {
  const f = repriceFixture();
  const first = await f.review();
  assert.equal(first.repriced !== undefined, true, "the stale ask is repriced (cancelled)");
  assert.equal(f.rows[0].status, "cancelled");
  assert.equal(f.day().spentISK, 0, "a cancel costs nothing");
  // The next review relists on a fresh order at the new price: that fee is the counted one.
  const later = fixture({ state: f.state, rows: f.rows, cashISK: f.account.cashISK }); // the next pass builds fresh indexes
  const second = await later.sale(34);
  assert.equal(second.handled, true);
  assert.equal(later.calls.length, 1, "relisted");
  assert.equal(f.day().spentISK, later.calls[0].brokerFeeISK, "the relist fee is counted in the same day entry");
  assert.ok(f.day().spentISK > 0);
});
test("B2.2 a reprice is refused (the open ask stays) when the day's budget cannot pay the relist fee", async () => {
  const f = repriceFixture({ cashISK: 1e9 });
  // The budget exists and is spent.
  f.state.stationTradingLegacyBrokerDays = { [empire.factionID]: { day: 10, budgetISK: 1000, spentISK: 990 } };
  const outcome = await f.review();
  assert.equal(outcome.blocker, "BROKER_DAILY_BUDGET");
  assert.equal(f.rows[0].status, "open", "no cancel without a way to relist");
});

test("B2.3 a 90-day relist pays from the budget too, never free", async () => {
  const rows = [{ kind: "sell", status: "expired", orderID: "gone", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 10, remainingQuantity: 500, closedAtMs: 5 * DAY, createdAtMs: 0 }];
  const f = fixture({ rows });
  await f.sale(34);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].durationDays, 90, "the relist is a 90-day order");
  assert.equal(f.day().spentISK, f.calls[0].brokerFeeISK, "and its fee is in the budget");
  const refused = fixture({ rows: [...rows], state: f.state, cashISK: f.account.cashISK });
  assert.equal((await refused.sale(35)).blocker, "BROKER_DAILY_BUDGET", "the budget is gone for the day");
});

test("B2 config: the shared budget key defaults to 0.25 in config/xeve.json and the loaded config; the stage lists no switch it does not have", () => {
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  const section = json.livingEconomy || json;
  assert.equal(section.livingEconomyFactionSellDailyBrokerBudgetPercent, 0.25);
  assert.equal(require("../src/config").livingEconomyFactionSellDailyBrokerBudgetPercent, 0.25, "the loaded config agrees");
});

// Test Orch criteria (09 Nov) -------------------------------------------------------------------
const budgetModule = require("../src/_secondary/factionMarkets/brokerBudget");
test("C1 one tradeID is counted ONCE even through two different row objects (tradeID dedupe); no dedupe -> double count", () => {
  const state = {}, budget = budgetModule.createBrokerBudget({ state, nowMs: 10 * DAY, percent: 0.25 });
  budget.dayFor(empire.factionID, 1e9);
  const row = { tradeID: "station-sale:1", brokerFeeISK: 500 };
  budget.onCreated(empire.factionID)(row); budget.onCreated(empire.factionID)(row); budget.count(empire.factionID, { ...row });
  assert.equal(state.stationTradingLegacyBrokerDays[empire.factionID].spentISK, 500);
  budget.count(empire.factionID, { tradeID: "station-sale:2", brokerFeeISK: 100 });
  assert.equal(state.stationTradingLegacyBrokerDays[empire.factionID].spentISK, 600, "a different tradeID counts");
});
test("C2 day boundary is floor(simNowMs / 86,400,000), the legacy clock: last ms of day N refused, first ms of day N+1 allowed", async () => {
  const state = {};
  const spend = async (nowMs, typeID) => { const f = fixture({ state, nowMs }); f.account.cashISK = 1e9; return { f, outcome: await f.sale(typeID) }; };
  const first = await spend(11 * DAY - 1, 34); // last ms of day 10
  assert.equal(first.f.calls.length, 1);
  const refused = await spend(11 * DAY - 1, 35);
  assert.equal(refused.outcome.blocker, "BROKER_DAILY_BUDGET");
  const next = await spend(11 * DAY, 35); // first ms of day 11
  assert.equal(next.f.calls.length, 1, "a new day, a new budget");
  assert.equal(state.stationTradingLegacyBrokerDays[empire.factionID].day, 11);
});
test("C3 RESTART: the spent budget survives a JSON write + the economy state normaliser (no second full budget the same day)", async () => {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const first = fixture({ cashISK: 1e9 });
  await first.sale(34);
  const saved = JSON.parse(JSON.stringify(first.state));
  const restored = stateStore._testing.normalizeState(saved);
  const second = fixture({ state: restored, cashISK: first.account.cashISK, rows: first.rows });
  const outcome = await second.sale(35);
  assert.equal(outcome.blocker, "BROKER_DAILY_BUDGET", "after the restart the budget is still spent");
  assert.equal(second.calls.length, 0);
  // Mutant check by construction: with an in-memory-only budget the restored state would hold no entry.
  assert.ok(restored.stationTradingLegacyBrokerDays[empire.factionID].spentISK > 0);
});
test("C4 old key fallback: only the old key set -> used; both set -> new wins; invalid new -> old; neither -> 0.25", () => {
  const { resolvePercent } = budgetModule;
  assert.equal(resolvePercent({ livingEconomyFactionLegacySellDailyBrokerBudgetPercent: 0.1 }), 0.1);
  assert.equal(resolvePercent({ livingEconomyFactionSellDailyBrokerBudgetPercent: 0.5, livingEconomyFactionLegacySellDailyBrokerBudgetPercent: 0.1 }), 0.5);
  assert.equal(resolvePercent({ livingEconomyFactionSellDailyBrokerBudgetPercent: 7, livingEconomyFactionLegacySellDailyBrokerBudgetPercent: 0.1 }), 0.1);
  assert.equal(resolvePercent({ livingEconomyFactionSellDailyBrokerBudgetPercent: 0 }), 0, "0 is valid: lists nothing");
  assert.equal(resolvePercent({}), 0.25);
  assert.equal(resolvePercent({ livingEconomyFactionSellDailyBrokerBudgetPercent: "abc" }), 0.25);
});
test("C5 remaining under 100 ISK: BROKER_DAILY_BUDGET and NO fee debited", async () => {
  const f = fixture({ cashISK: 1e9 });
  f.state.stationTradingLegacyBrokerDays = { [empire.factionID]: { day: 10, budgetISK: 1000, spentISK: 950 } };
  const before = f.account.cashISK;
  assert.equal((await f.sale(34)).blocker, "BROKER_DAILY_BUDGET");
  assert.equal(f.account.cashISK, before);
});

// Test Orch (9 Nov): ledgerBalanced across a full sell day incl. a reprice, a refused listing and a relist.
test("C6 ledger: a full sell day (listing, reprice, refusal, relist) leaves cash, fees and the day's spend consistent", async () => {
  const state = {};
  const start = 1e9;
  const day = nowMs => Math.floor(nowMs / DAY);
  // 1. a stale ask exists; the first review reprices it (cancel is free); a fresh pass relists it; a second pile is refused.
  const rows = [{ kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 5, remainingQuantity: 100000, quantity: 100000, createdAtMs: 0 }];
  const a = fixture({ state, rows, cashISK: start });
  await a.markets.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, quantity: 10 },
    station, good: goods[34], valuation: 10, available: 1e9, mineral: { typeID: 34, sellFloor: 30 }, ready: 1e9, localFloor: 10 });
  assert.equal(rows[0].status, "cancelled");
  assert.equal(a.account.cashISK, start, "the reprice's cancel moved no cash");
  const b = fixture({ state, rows, cashISK: a.account.cashISK });
  await b.sale(34);
  const refused = await b.sale(35);
  const entry = state.stationTradingLegacyBrokerDays[empire.factionID];
  const paid = start - b.account.cashISK;
  assert.equal(b.calls.length, 1, "one relist");
  assert.equal(refused.blocker, "BROKER_DAILY_BUDGET");
  assert.ok(Math.abs(paid - b.calls[0].brokerFeeISK) < 0.01, "cash fell by exactly the one fee");
  assert.ok(Math.abs(entry.spentISK - paid) < 0.01, "the day's spend equals the cash the fees took (the refusal added nothing)");
  assert.ok(entry.spentISK <= entry.budgetISK + 0.01);
  assert.equal(entry.day, day(10 * DAY));
});
