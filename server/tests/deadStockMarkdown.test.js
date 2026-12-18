"use strict";
require("./helpers/testEnv")();
// b25 L1 (market later phase A): dead-stock markdown of faction surplus asks.
// Design: internal-docs/reviewers/market/DESIGN-b25-L1-hauler-imports-20261115.md section 5, with the market review's
// must-fixes (VERDICT-b25-L1-design-20261115): the markdown is a REFERENCE level that the normal pricing (buy-back
// test, deep-bid floor x 1.02, under-bid replace, band) runs on at every review; the cost-basis floor applies at every
// listing and reprice while the switch is on. Red-first: every ON case fails before L1 (no markdown parameter).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const pricing = require("../src/_secondary/factionMarkets/pricing");
const { skilledRates } = require("../src/_secondary/factionMarkets/fees");
const markdownModule = require("../src/_secondary/factionMarkets/markdown");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const DAY = 86_400_000;
const rates = skilledRates();
const keep = 1 - rates.broker - rates.tax;
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 } };
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: g => g?.category === "low_mineral" };
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const KEY = `${empire.factionID}:60003760:34`;
const QUANTITY = 99_950; // the surplus of the review below (100,000 available, 5/3 of the 30 sell floor kept)
// The normal ask at reference 10 with no other seller: the buy-back test on the reference itself, 10 / keep.
const P0 = pricing.desiredAsk({ reference: 10, buyBack: 10, rates, quantity: QUANTITY });

const openAsk = (extra = {}) => ({ kind: "sell", status: "open", corporationID: empire.corporationID, stationID: 60003760,
  typeID: 34, orderID: "o1", tradeID: "t1", price: P0, quantity: QUANTITY, remainingQuantity: QUANTITY, createdAtMs: 0,
  durationDays: 30, surplusAsk: true, ...extra });

function fixture({ rows = [openAsk()], buys = [], sells = [], account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 },
  state = {}, brokerBudgetPercent = 1, surplusAskFloorFactor = 0 } = {}) {
  const calls = [];
  let serial = 1;
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => {
      serial++;
      const row = { ...input, kind: "sell", status: "open", orderID: "o" + serial, tradeID: "t" + serial,
        remainingQuantity: input.quantity, createdAtMs: f.nowMs, brokerFeeISK: 100 };
      calls.push(["sell", input]); rows.push(row); onCreated?.(row); return row; },
    sellToBid: async () => ({ status: "rejected" }),
    cancel: async orderID => { calls.push(["cancel", orderID]);
      const row = rows.find(r => r.orderID === orderID); if (row) row.status = "cancelled"; return true; } };
  const f = { calls, rows, state, account, nowMs: 10 * DAY, on: true };
  f.review = async () => {
    const markdown = f.on ? markdownModule.createMarkdown({ state, nowMs: f.nowMs }) : null;
    const m = createFactionMarkets({ state, catalog, exchange, employers, nowMs: f.nowMs,
      access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
      surplusEnabled: true, balances: [], stations: [station], readBook: async () => ({ sells, buys }),
      surplusCategories: ["mineral"], brokerBudgetPercent, surplusAskFloorFactor, markdown });
    return m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
      stationID: 60003760, typeID: 34, quantity: 10 }, station, good: goods[34], valuation: 10,
    available: f.available ?? 100_000, mineral: { typeID: 34, sellFloor: 30 }, ready: f.available ?? 100_000, localFloor: 10 });
  };
  return f;
}
const cancels = f => f.calls.filter(([kind]) => kind === "cancel");
const listings = f => f.calls.filter(([kind]) => kind === "sell").map(([, input]) => input);
const markedP1 = pricing.desiredAsk({ reference: 9, buyBack: 9, rates, quantity: QUANTITY });

test("OFF: an ask idle for 10 days is left as it is and no markdown state is written", async () => {
  const f = fixture();
  f.on = false;
  await f.review();
  assert.equal(cancels(f).length, 0);
  assert.equal(f.state.factionMarkets.markdowns, undefined);
});

test("ON: an ask idle 7 days steps its reference 10% down: cancel now, relist through the normal pricing", async () => {
  const f = fixture();
  const outcome = await f.review();
  assert.equal(outcome.repriced, "markdown");
  assert.deepEqual(cancels(f), [["cancel", "o1"]]);
  assert.equal(f.state.factionMarkets.markdowns[KEY].level, 1);
  assert.equal(f.state.factionMarkets.markdowns[KEY].reference, 9);
  assert.equal(outcome.price, markedP1);
  await f.review(); // the next review relists
  assert.equal(listings(f).length, 1);
  assert.equal(listings(f)[0].price, markedP1, "reference 9 through desiredAsk (buy-back on the reference)");
  assert.ok(markedP1 < P0);
});

test("not idle yet (6 days) or sold in the last 7 days: no step", async () => {
  const young = fixture({ rows: [openAsk({ createdAtMs: 4 * DAY })] });
  await young.review();
  assert.equal(cancels(young).length, 0);
  const sold = fixture();
  sold.state.factionMarkets = { markdowns: { [KEY]: { tradeID: "t1", remaining: QUANTITY + 10, sinceMs: 0, level: 0, reference: 0, seenAtMs: 0 } } };
  await sold.review();
  assert.equal(cancels(sold).length, 0, "a fill restarts the idle clock");
  assert.equal(sold.state.factionMarkets.markdowns[KEY].sinceMs, 10 * DAY);
});

test("the daily upward reprice does not undo a markdown", async () => {
  const f = fixture();
  await f.review(); await f.review();
  f.nowMs = 12 * DAY; // past the daily reprice interval, not yet idle 7 days again
  await f.review();
  assert.equal(cancels(f).length, 1, "only the markdown cancel; no reprice back up to " + P0);
  f.on = false; // the same review without markdown would reprice up: proves the cap is what holds it
  await f.review();
  assert.equal(cancels(f).length, 2);
});

test("a deep bid above the marked-down price: the ask is replaced at bid x 1.02 (normal under-bid path)", async () => {
  const f = fixture();
  await f.review(); await f.review();
  const bidRows = [{ order_id: "b1", price: 10, vol_remaining: 1_000_000, station_id: 60008494, bid: true, source: "player" }];
  const g = fixture({ rows: f.rows, state: f.state, buys: bidRows });
  g.nowMs = 10 * DAY + 1;
  await g.review();
  assert.equal(cancels(g).length, 1, "under the bid: cancelled at once");
  await g.review();
  assert.equal(listings(g)[0].price, 10.2);
});

test("cost-basis floor at every listing: bought (imported) units never list below basis / (1 - broker - tax)", async () => {
  const account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0,
    ledger: { version: 1, basis: { "60003760:34": { units: 1000, costCents: 1000 * 1000 } } } }; // 10 ISK a unit
  const f = fixture({ rows: [], account });
  await f.review();
  const listed = listings(f)[0];
  assert.ok(listed.price * keep >= 10, "keeps at least the cost: " + listed.price);
  // And an idle ask already at that floor takes no further step.
  const g = fixture({ rows: [openAsk({ price: listed.price })], account });
  await g.review();
  assert.equal(cancels(g).length, 0);
});

test("floors: never below half the anchor; at most 5 steps", async () => {
  const atFloor = fixture();
  atFloor.state.factionMarkets = { markdowns: { [KEY]: { tradeID: "t1", remaining: QUANTITY, sinceMs: 0, level: 3, reference: 5, seenAtMs: 0 } } };
  atFloor.rows[0].price = pricing.desiredAsk({ reference: 5, buyBack: 5, rates, quantity: QUANTITY });
  await atFloor.review();
  assert.equal(cancels(atFloor).length, 0, "reference already at 0.5 x anchor");
  const capped = fixture();
  capped.state.factionMarkets = { markdowns: { [KEY]: { tradeID: "t1", remaining: QUANTITY, sinceMs: 0, level: 5, reference: 9, seenAtMs: 0 } } };
  capped.rows[0].price = markedP1;
  await capped.review();
  assert.equal(cancels(capped).length, 0, "level 5 is the last step");
});

test("a markdown pays its relist fee only from the daily broker budget", async () => {
  const f = fixture({ account: { factionID: empire.factionID, cashISK: 1000, escrowISK: 0 }, brokerBudgetPercent: 0.01 });
  const outcome = await f.review();
  assert.equal(cancels(f).length, 0);
  assert.equal(outcome.blocker, "BROKER_DAILY_BUDGET");
});

test("restart after the cancel: the stored level relists once, no second step", async () => {
  const f = fixture();
  await f.review();
  const saved = JSON.parse(JSON.stringify(f.state));
  const g = fixture({ rows: f.rows, state: saved });
  await g.review();
  assert.equal(listings(g)[0].price, markedP1);
  await g.review();
  assert.equal(cancels(g).length, 0, "the relisted ask has its own fresh idle clock");
  assert.equal(saved.factionMarkets.markdowns[KEY].level, 1);
});

test("sold out and nothing left to list: the entry is dropped, the next surplus lists at the normal price", async () => {
  const f = fixture();
  await f.review();
  f.available = 10;
  await f.review();
  assert.equal(f.state.factionMarkets.markdowns[KEY], undefined);
  f.available = undefined;
  await f.review();
  assert.equal(listings(f)[0].price, P0);
});

test("bounded: at most 512 entries, stale ones pruned 32 per run", () => {
  const state = { factionMarkets: { markdowns: Object.fromEntries(Array.from({ length: markdownModule.MAX_ENTRIES },
    (_, i) => ["k" + i, { tradeID: "x", remaining: 1, sinceMs: 0, level: 0, reference: 0, seenAtMs: 0 }])) } };
  const md = markdownModule.createMarkdown({ state, nowMs: 40 * DAY });
  assert.equal(md.observe("new", openAsk()), null);
  assert.equal(md.prune(), markdownModule.PRUNE_BATCH);
  assert.equal(Object.keys(state.factionMarkets.markdowns).length, markdownModule.MAX_ENTRIES - markdownModule.PRUNE_BATCH);
});

test("test-only idle minutes are honoured only in a source checkout", () => {
  markdownModule.resetForTests();
  const warns = [], env = { [markdownModule.TEST_ENV]: "60" };
  assert.equal(markdownModule.idleMs({ env, exists: () => false, warn: m => warns.push(m) }), markdownModule.IDLE_MS);
  markdownModule.resetForTests();
  assert.equal(markdownModule.idleMs({ env, exists: () => true, warn: m => warns.push(m) }), 60 * 60_000);
  markdownModule.resetForTests();
  assert.equal(markdownModule.idleMs({ env: { [markdownModule.TEST_ENV]: "0" }, warn: m => warns.push(m) }), markdownModule.IDLE_MS);
  markdownModule.resetForTests();
  assert.equal(warns.length, 3);
});
