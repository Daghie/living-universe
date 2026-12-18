"use strict";
require("./helpers/testEnv")();
// b24 hotfix (ANSWER-surplus-ask-vs-faction-bids-20261115, VERDICT-b23-surplus-resell-loop-20261115): a surplus ask
// never lists or reprices below the region's best NON-phantom bid x 1.02 (player, faction procurement incl. war
// premium, own); phantom bids are left out so they cannot push asks up. Otherwise a player buys the ask and
// sells straight into a standing bid (an empire bid placed when the region had no ask sits at anchor).
const test = require("node:test");
const assert = require("node:assert/strict");
const markets = require("../src/_secondary/factionMarkets");
const pricing = require("../src/_secondary/factionMarkets/pricing");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const other = employers.EMPLOYERS.find(row => !row.pirate && row.factionID !== empire.factionID);
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 } };
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: g => g?.category === "low_mineral" };
// Deep by default (value >= 1M ISK at these prices); the depth rows below use small volumes on purpose.
const bid = (price, extra = {}) => ({ order_id: "b" + price, price, vol_remaining: 1_000_000, station_id: 60008494, bid: true, source: "player", ...extra });

function fixture({ buys = [], sells = [], rows = [] } = {}) {
  const calls = [], account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 };
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", orderID: "o" + calls.length, brokerFeeISK: 100 };
      calls.push(input); rows.push(row); onCreated?.(row); return row; },
    sellToBid: async () => ({ status: "rejected" }),
    cancel: async orderID => { calls.push({ cancel: orderID }); const row = rows.find(r => r.orderID === orderID); if (row) row.status = "cancelled"; return true; } };
  const state = {};
  const m = markets.createFactionMarkets({ state, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
    surplusEnabled: true, balances: [], stations: [station], readBook: async () => ({ sells, buys }), surplusCategories: ["mineral"] });
  // The answer's case: valuation 0.8 x anchor (8), no asks in the region.
  const review = () => m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 34, quantity: 10 }, station, good: goods[34], valuation: 8,
    available: 1000, mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  return { m, calls, review, rows, state };
}
const listed = f => f.calls.find(call => call.price !== undefined);

test("no bids: the ask price is unchanged by the guard", async () => {
  const f = fixture();
  await f.review();
  const expected = pricing.desiredAsk({ reference: 8, buyBack: 8, rates: f.m.rates, quantity: listed(f).quantity });
  assert.equal(listed(f).price, expected);
  assert.ok(listed(f).price < 10, "below anchor without a bid: " + listed(f).price);
});

for (const [label, row] of [
  ["an empire faction procurement bid", bid(10, { source: "living_economy", owner_id: other.corporationID })],
  ["a PLAYER bid", bid(10, { source: "player", owner_id: 90000001 })],
  ["the selling faction's OWN bid", bid(10, { source: "living_economy", owner_id: empire.corporationID })]]) {
  test(`an ask that would list under ${label} at anchor is lifted to bid x 1.02`, async () => {
    const f = fixture({ buys: [row, bid(9.5, { order_id: "low" })] });
    await f.review();
    assert.equal(listed(f).price, 10.2);
  });
}

test("a phantom bid (seed row, seed_source phantom) is left out: the ask price is unchanged", async () => {
  const f = fixture({ buys: [bid(10, { source: "seed", seed_source: "phantom" })] });
  await f.review();
  const expected = pricing.desiredAsk({ reference: 8, buyBack: 8, rates: f.m.rates, quantity: listed(f).quantity });
  assert.equal(listed(f).price, expected);
});

test("a WAR-premium empire bid at 1.5 x anchor: the ask lists at 1.02 x that bid (15.30), inside the 2 x reference ceiling", async () => {
  const f = fixture({ buys: [bid(15, { source: "living_economy", owner_id: other.corporationID })] });
  await f.review();
  assert.equal(listed(f).price, 15.3);
});

test("a bid floor that is not a whole cent rounds UP to the cent", async () => {
  const f = fixture({ buys: [bid(10.01)] });
  await f.review();
  assert.equal(listed(f).price, 10.22); // 10.01 x 1.02 = 10.2102 -> 10.22
});

test("an empty or zero-volume bid does not count", async () => {
  const f = fixture({ buys: [bid(15, { vol_remaining: 0 }), bid(0), bid(-3)] });
  await f.review();
  assert.ok(listed(f).price < 10);
});

test("a bid floor above the ask ceiling (2 x reference): nothing lists, blocker BID_FLOOR_ABOVE_BAND", async () => {
  const f = fixture({ buys: [bid(17)] }); // 17 x 1.02 = 17.34 > 2 x 8
  const outcome = await f.review();
  assert.equal(listed(f), undefined, "no listing, no fee");
  assert.equal(outcome.blocker, "BID_FLOOR_ABOVE_BAND");
  assert.equal(f.state.factionMarkets.blockers[empire.factionID].BID_FLOOR_ABOVE_BAND.count, 1);
});

test("reprice path: an open ask below a bid is cancelled at once (no daily wait) for a relist at bid x 1.02", async () => {
  const open = { kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 8.5, remainingQuantity: 500, createdAtMs: 10 * policy.DAY_MS - 1000, brokerFeeISK: 100, durationDays: 30 };
  const f = fixture({ buys: [bid(10)], rows: [open] });
  const outcome = await f.review();
  assert.deepEqual(f.calls, [{ cancel: "old" }]);
  assert.equal(outcome.repriced, "below-bid");
  // The next review relists at the guarded price.
  const next = fixture({ buys: [bid(10)], rows: f.rows });
  await next.review();
  assert.equal(listed(next).price, 10.2);
});

test("reprice path: an open ask above the bid but below bid x 1.02 reprices only to >= the floor (never below)", async () => {
  const open = { kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 10.1, remainingQuantity: 500, createdAtMs: 0, brokerFeeISK: 100, durationDays: 30 };
  const f = fixture({ buys: [bid(10)], rows: [open] });
  const outcome = await f.review();
  // desired = max(desiredAsk(...), 10.2) >= 10.2: any reprice decision is computed against the guarded price.
  assert.ok(!outcome.repriced || outcome.repriced === "gain" || outcome.repriced === "below-buyback");
  assert.equal(f.calls.filter(call => call.price !== undefined).length, 0, "the reprice path never lists in the same review");
});

test("reprice path: no bids -> unchanged behaviour (a fresh ask is kept inside the daily interval)", async () => {
  const open = { kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 8.5, remainingQuantity: 500, createdAtMs: 10 * policy.DAY_MS - 1000, brokerFeeISK: 100, durationDays: 30 };
  const f = fixture({ rows: [open] });
  await f.review();
  assert.equal(f.calls.length, 0);
});

test("pricing.bidFloor: max positive open bid x 1.02, rounded up to a cent; 0 with no bid", () => {
  assert.equal(pricing.bidFloor([]), 0);
  assert.equal(pricing.bidFloor(undefined), 0);
  assert.equal(pricing.bidFloor([bid(3), bid(5), bid(4)]), 5.1);
  assert.equal(pricing.bidFloor([bid(1.005, { vol_remaining: 1e7 })]), 1.03);
  assert.equal(pricing.bidFloor([bid(9, { seed_source: "phantom", source: "seed" }), bid(3)]), 3.06, "phantom left out");
});

// Review FIX 1: an ask under a bid whose floor is above the band is cancelled (free), not left listed.
test("reprice path: ask 9 under a bid 19.9 (floor above 2 x reference 8) -> cancelled at once, blocker BID_FLOOR_ABOVE_BAND", async () => {
  const open = { kind: "sell", status: "open", orderID: "low", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 9, remainingQuantity: 500, createdAtMs: 10 * policy.DAY_MS - 1000, brokerFeeISK: 100, durationDays: 30 };
  const f = fixture({ buys: [bid(19.9)], rows: [open] });
  const outcome = await f.review();
  assert.deepEqual(f.calls, [{ cancel: "low" }], "cancelled, nothing relisted");
  assert.equal(open.status, "cancelled");
  assert.equal(outcome.blocker, "BID_FLOOR_ABOVE_BAND");
  // The next review lists nothing while that bid stands (the floor is above the band).
  const next = fixture({ buys: [bid(19.9)], rows: f.rows });
  assert.equal((await next.review()).blocker, "BID_FLOOR_ABOVE_BAND");
  assert.equal(listed(next), undefined);
});

// Review recommendation: minimum bid depth max(1M ISK, 5% of the ask's value).
test("depth: a tiny bid (value < 1M ISK) is ignored: price unchanged", async () => {
  const f = fixture({ buys: [bid(10, { vol_remaining: 1 }), bid(12, { vol_remaining: 83_000 })] }); // 10 ISK and 996k ISK
  await f.review();
  const expected = pricing.desiredAsk({ reference: 8, buyBack: 8, rates: f.m.rates, quantity: listed(f).quantity });
  assert.equal(listed(f).price, expected);
});
test("depth: a bid just over 1M ISK counts", async () => {
  const f = fixture({ buys: [bid(10, { vol_remaining: 100_000 })] }); // exactly 1,000,000 ISK
  await f.review();
  assert.equal(listed(f).price, 10.2);
  const under = fixture({ buys: [bid(10, { vol_remaining: 99_999 })] });
  await under.review();
  assert.ok(listed(under).price < 10, "999,990 ISK does not count");
});
test("depth: the 5% share applies to a big ask (bid worth 1M but < 5% of the ask's value is ignored)", () => {
  assert.equal(pricing.bidFloor([bid(10, { vol_remaining: 100_000 })], { askValueISK: 40_000_000 }), 0, "1M < 5% of 40M");
  assert.equal(pricing.bidFloor([bid(10, { vol_remaining: 200_000 })], { askValueISK: 40_000_000 }), 10.2, "2M = 5% of 40M");
  assert.equal(pricing.BID_FLOOR_MIN_DEPTH_ISK, 1_000_000); assert.equal(pricing.BID_FLOOR_MIN_DEPTH_SHARE, 0.05);
});
test("depth: a tiny bid under an open ask causes no cancel", async () => {
  const open = { kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 8.5, remainingQuantity: 500, createdAtMs: 10 * policy.DAY_MS - 1000, brokerFeeISK: 100, durationDays: 30 };
  const f = fixture({ buys: [bid(10, { vol_remaining: 5 })], rows: [open] });
  await f.review();
  assert.equal(f.calls.length, 0);
});
test("depth: stepping tiny bids up review after review causes 0 relists and 0 cancels (no broker-budget drain)", async () => {
  const open = { kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 8.5, remainingQuantity: 500, createdAtMs: 10 * policy.DAY_MS - 1000, brokerFeeISK: 100, durationDays: 30 };
  const rows = [open];
  let calls = 0;
  for (let price = 8.6; price < 16; price += 0.2) {
    const f = fixture({ buys: [bid(Math.round(price * 100) / 100, { vol_remaining: 1 })], rows });
    await f.review();
    calls += f.calls.length;
  }
  assert.equal(calls, 0);
  assert.equal(open.status, "open");
});
