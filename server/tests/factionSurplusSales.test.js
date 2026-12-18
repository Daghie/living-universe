"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const pricing = require("../src/_secondary/factionMarkets/pricing");
const { skilledRates } = require("../src/_secondary/factionMarkets/fees");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

// Items authored by name; the type IDs only key this fixture's fake catalog.
const goods = {
  34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 },
  2454: { typeID: 2454, name: "Hobgoblin I", category: "drone", priceAnchor: 3000 },
  16272: { typeID: 16272, name: "Heavy Water", category: "ice_product", priceAnchor: 50 },
  16633: { typeID: 16633, name: "Hydrocarbons", category: "moon_material", priceAnchor: 2 },
  1230: { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 15 },
};
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id],
  isMineralGood: good => ["low_mineral", "high_mineral"].includes(good?.category) };
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const pirate = employers.EMPLOYERS.find(row => row.pirate);

function fixture({ employer = empire, rows = [], asks = [], balances = [], treasuryEnabled = false, cashISK = 1e9,
  moonPrice = () => null, unreachable = new Set(), brokerFeeCapPercent, surplusAskFloorFactor,
  brokerBudgetPercent = 1 } = {}) { // b22 C3: 1 = the daily budget equals the per-listing cap, so these tests keep their numbers (budget: factionBrokerBudget.test.js)
  const state = {}, calls = [], account = { factionID: employer.factionID, cashISK, escrowISK: 0 };
  const exchange = { list: () => rows,
    sell: async input => { calls.push(["sell", input]);
      const fee = Math.max(100, Math.round(input.price * input.quantity * 1.5) / 100);
      if (input.treasuryBudget || input.budgetRegionID !== undefined) require("../src/_secondary/factionMarkets/treasury").spend(account, input.budgetRegionID, Math.round(fee * 100));
      account.cashISK -= fee;
      const row = { ...input, kind: "sell", status: "open", brokerFeeISK: fee };
      rows.push(row); return row; },
    cancel: async orderID => { calls.push(["cancel", orderID]); return true; } };
  const station = { stationID: 60003760, regionID: 10000002, factionID: employer.factionID };
  let reads = 0;
  const markets = createFactionMarkets({ state, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: (_faction, stationID) => !unreachable.has(stationID) },
    accountFor: () => account, treasuryEnabled, surplusEnabled: true, balances, stations: [station], moonPrice,
    brokerBudgetPercent,
    ...(brokerFeeCapPercent === undefined ? {} : { brokerFeeCapPercent }),
    ...(surplusAskFloorFactor === undefined ? {} : { surplusAskFloorFactor }),
    readBook: async () => { reads++; return { sells: asks }; } });
  const target = (typeID, extra = {}) => ({ factionID: employer.factionID, corporationID: employer.corporationID,
    stationID: station.stationID, typeID, quantity: 10, ...extra });
  return { state, calls, account, markets, station, target, get reads() { return reads; } };
}
const mineral = { typeID: 34, sellFloor: 30 };

test("an empire and a pirate faction list the same mineral surplus at the same price (D20)", async () => {
  const results = [];
  for (const employer of [empire, pirate]) {
    const f = fixture({ employer });
    const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
      valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
    assert.equal(outcome.handled, true);
    results.push(f.calls.map(([kind, input]) => [kind, input.quantity, input.price, input.protectedQuantity, input.durationDays]));
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], [["sell", 50, pricing.desiredAsk({ reference: 10, buyBack: 10, rates: skilledRates(), quantity: 50 }), 17, 30]]);
});

// Owner Q20, 4 Oct evening: ice products join the Phase 1 mineral rule.
test("ice products are allowlisted above their own floor, while ore is never offered", async () => {
  const f = fixture();
  const ice = await f.markets.reviewSale({ target: f.target(16272), station: f.station, good: goods[16272],
    valuation: 50, available: 1000, mineral: { typeID: 16272, sellFloor: 300 }, ready: 1000, localFloor: 10 });
  assert.equal(ice.handled, true);
  assert.equal(f.calls[0][1].quantity, 500);
  assert.equal(f.calls[0][1].protectedQuantity, 17);
  const ore = await f.markets.reviewSale({ target: f.target(1230), station: f.station, good: goods[1230],
    valuation: 15, available: 1000, ready: 0, localFloor: 10 });
  assert.equal(ore.handled, false);
  assert.equal(f.calls.length, 1, "the ore did not add an order");
});

// #255 owner Q14: finished goods above twice the spare-fit target.
test("finished goods keep twice their spare-fit target before any is listed", async () => {
  const f = fixture();
  await f.markets.reviewSale({ target: f.target(2454, { spareFitQuantity: 30 }), station: f.station, good: goods[2454],
    valuation: 3000, available: 100, ready: 0, localFloor: 10 });
  assert.equal(f.calls[0][1].protectedQuantity, 60);
  assert.equal(f.calls[0][1].quantity, 40);
  const short = fixture();
  const outcome = await short.markets.reviewSale({ target: short.target(2454, { spareFitQuantity: 60 }), station: short.station,
    good: goods[2454], valuation: 3000, available: 100, ready: 0, localFloor: 10 });
  assert.equal(outcome.handled, false); assert.deepEqual(short.calls, []);
});

// #255 owner Q11-Q13: moon materials sell above a faction-wide quota, at a
// reviewed snapshot price; unreachable stock does not count.
test("moon materials sell only above the faction quota and only once priced", async () => {
  const balances = [
    { factionID: empire.factionID, stationID: 60003760, typeID: 16633, available: 600 },
    { factionID: empire.factionID, stationID: 60003761, typeID: 16633, available: 9_900 },
    { factionID: empire.factionID, stationID: 60003762, typeID: 16633, available: 50_000 }];
  const unreachable = new Set([60003762]);
  const unpriced = fixture({ balances, unreachable });
  const blocked = await unpriced.markets.reviewSale({ target: unpriced.target(16633), station: unpriced.station,
    good: goods[16633], valuation: 2, available: 600, ready: 0, localFloor: 0 });
  assert.equal(blocked.blocker, "MOON_PRICE_UNREVIEWED");
  const priced = fixture({ balances, unreachable, moonPrice: name => (name === "Hydrocarbons" ? 400 : null) });
  await priced.markets.reviewSale({ target: priced.target(16633), station: priced.station,
    good: goods[16633], valuation: 2, available: 600, ready: 0, localFloor: 0 });
  // 10,500 reachable against a 10,000 quota: 500 surplus, all of it here.
  assert.equal(priced.calls[0][1].quantity, 500);
  assert.equal(priced.calls[0][1].protectedQuantity, 100);
  assert.ok(priced.calls[0][1].price >= 400);
});

test("moon offers at two stations cannot reserve the same faction surplus twice", async () => {
  const balances = [60003760, 60003761].map(stationID => ({ factionID: empire.factionID,
    stationID, typeID: 16633, available: 6_000 }));
  const available = new Map(balances.map(row => [row.stationID, row.available]));
  const rows = [], calls = [], state = {};
  const markets = createFactionMarkets({ state, catalog, employers, nowMs: policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true },
    pool: { available: (_faction, _type, stationID) => available.get(stationID) }, balances,
    accountFor: () => ({ factionID: empire.factionID, cashISK: 1e9, escrowISK: 0 }),
    treasuryEnabled: false, surplusEnabled: true, moonPrice: () => 400, stations: [],
    readBook: async () => ({ sells: [] }),
    exchange: { list: () => rows, sell: async input => {
      calls.push(input);
      available.set(input.stationID, available.get(input.stationID) - input.quantity);
      const row = { ...input, kind: "sell", status: "open" }; rows.push(row); return row;
    } } });
  for (const balance of balances) {
    const target = { ...balance, corporationID: empire.corporationID, quantity: 0 };
    await markets.reviewSale({ target, station: { stationID: balance.stationID, regionID: 10000002 },
      good: goods[16633], valuation: 2, available: available.get(balance.stationID), ready: 0, localFloor: 0 });
  }
  assert.equal(calls.reduce((sum, row) => sum + row.quantity, 0), 2_000);
  assert.equal([...available.values()].reduce((sum, value) => sum + value, 0), policy.MOON_QUOTA_BY_TIER.R4,
    "the full faction quota remains ready stock after both decisions");
});

// #255 owner Q8 and the seed answer: a seed ask is a real place to buy back.
test("a listing never undercuts the local buy-back price after fees", async () => {
  const f = fixture({ asks: [{ order_id: "9", source: "seed", station_id: 60003760, price: 12, vol_remaining: 1e6 }] });
  await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34], valuation: 10,
    available: 100, mineral, ready: 100, localFloor: 10 });
  const minimum = pricing.minimumAsk(12, skilledRates(), f.calls[0][1].quantity);
  assert.equal(f.calls[0][1].price, minimum);
  assert.ok(minimum * (1 - skilledRates().broker - skilledRates().tax) >= 12);
});

test("an offer below its floor is cancelled within one review", async () => {
  const rows = [{ kind: "sell", status: "open", orderID: "5", corporationID: empire.corporationID,
    stationID: 60003760, typeID: 34, price: 20, remainingQuantity: 50, createdAtMs: 0 }];
  const f = fixture({ rows });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 29, localFloor: 10 });
  assert.equal(outcome.changes, 1);
  assert.deepEqual(f.calls, [["cancel", "5"]]);
});

// #255 owner Q5: reprice at most daily and only when worth the relist fee.
test("two reviews with no meaningful price change relist nothing; a sub-buy-back ask is fixed", async () => {
  const open = price => [{ kind: "sell", status: "open", orderID: "5", corporationID: empire.corporationID,
    stationID: 60003760, typeID: 34, price, remainingQuantity: 50, createdAtMs: 9.5 * policy.DAY_MS }];
  // With no other ask, buy-back is the reference itself, so the listed price
  // is the reference grossed up for fees. A small valuation drift the next
  // review, inside the day, changes nothing.
  const listed = pricing.desiredAsk({ reference: 10.4, buyBack: 10.4, rates: skilledRates() });
  const steady = fixture({ rows: open(listed) });
  for (const valuation of [10.4, 10.45]) {
    await steady.markets.reviewSale({ target: steady.target(34), station: steady.station, good: goods[34],
      valuation: 10.4, available: 100, mineral, ready: 100, localFloor: 10 });
    await steady.markets.reviewSale({ target: steady.target(34), station: steady.station, good: goods[34],
      valuation, available: 100, mineral, ready: 100, localFloor: 10 });
  }
  assert.deepEqual(steady.calls, []);
  const cheapRows = open(5); cheapRows[0].createdAtMs = 9 * policy.DAY_MS;
  const cheap = fixture({ rows: cheapRows, asks: [{ order_id: "9", owner_id: 1, station_id: 60003760, price: 12, vol_remaining: 9 }] });
  const outcome = await cheap.markets.reviewSale({ target: cheap.target(34), station: cheap.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(outcome.repriced, "below-buyback");
  assert.deepEqual(cheap.calls, [["cancel", "5"]]);
});

// #255 owner Q17: unsold surplus keeps being relisted, on 90-day orders.
test("after an offer expires unsold, the relist uses a 90-day order", async () => {
  const rows = [{ kind: "sell", status: "expired", orderID: "4", corporationID: empire.corporationID, stationID: 60003760,
    typeID: 34, price: 11, remainingQuantity: 30, closedAtMs: 9 * policy.DAY_MS }];
  const f = fixture({ rows });
  await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34], valuation: 10,
    available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(f.calls[0][1].durationDays, 90);
  assert.equal(f.state.factionMarkets.relistDurations[`${empire.factionID}:60003760:34`], 90);
});

// #255 owner Q9: 128 open sell orders per faction.
test("a faction at its sell-order cap lists nothing more", async () => {
  const rows = Array.from({ length: policy.SELL_ORDER_CAP }, (_, index) => ({ kind: "sell", status: "open",
    orderID: String(index + 1), corporationID: empire.corporationID, stationID: 60009000 + index, typeID: 34 }));
  const f = fixture({ rows });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34], valuation: 10,
    available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(outcome.blocker, "SELL_ORDER_CAP");
  assert.deepEqual(f.calls, []);
});

// Owner Q15, 4 Oct evening: fees draw the shared wallet outside the emergency budget.
test("with the treasury on, a listing needs and spends available faction cash", async () => {
  const poor = fixture({ treasuryEnabled: true, cashISK: 1 });
  const blocked = await poor.markets.reviewSale({ target: poor.target(34), station: poor.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(blocked.blocker, "FACTION_CASH_UNAVAILABLE");
  const rich = fixture({ treasuryEnabled: true, cashISK: 1_000_000 });
  await rich.markets.reviewSale({ target: rich.target(34), station: rich.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  const shares = rich.account.ledger.treasury;
  const fee = Math.max(10_000, Math.round(rich.calls[0][1].price * 50 * 1.5));
  assert.equal(require("../src/_secondary/factionMarkets/treasury").spendable(rich.account, rich.station.regionID),
    Math.floor(1_000_000 * 100 * (1 - policy.EMERGENCY_SHARE)) - fee);
  assert.equal(shares.allocations, undefined);
});

// Bounded-work standing test: a large unrelated history is walked once per
// review to build indexes; each target then costs no history or balance scans.
test("a review walks trade history and balances once, however many targets it visits", async () => {
  let statusReads = 0, goodReads = 0;
  const other = employers.EMPLOYERS.find(row => row.factionID !== empire.factionID);
  const rows = Array.from({ length: 10_000 }, (_, index) => {
    const row = { kind: "sell", orderID: String(index + 1000), corporationID: other.corporationID, stationID: 60000000 + index,
      typeID: 34, closedAtMs: 1, remainingQuantity: 0 };
    Object.defineProperty(row, "status", { enumerable: true, get() { statusReads++; return "filled"; } });
    return row;
  });
  const balances = Array.from({ length: 5_000 }, (_, index) => ({ factionID: other.factionID, stationID: 60000000 + index,
    typeID: 16633, available: 10 }));
  const f = fixture({ rows, balances, moonPrice: () => 100 });
  assert.equal(statusReads, 0, "nothing is indexed before a sale decision");
  const realGetGood = catalog.getGood;
  catalog.getGood = id => { goodReads++; return realGetGood(id); };
  let walked = 0;
  try {
    for (let index = 0; index < 50; index++) {
      await f.markets.reviewSale({ target: f.target(16633), station: f.station, good: goods[16633],
        valuation: 2, available: 600, ready: 0, localFloor: 0 });
      if (index === 0) walked = statusReads;
    }
  } finally { catalog.getGood = realGetGood; }
  assert.ok(walked >= 10_000 && walked <= 20_000, "one pass to index the history");
  assert.equal(statusReads, walked, "later targets never rescan trade history");
  assert.equal(goodReads, 5_000, "faction moon totals come from one walk over balances");
  assert.ok(f.reads <= 50);
});

// #355 (Job3, 6 Nov): a surplus listing paid a broker fee on an absurd price.
// Fix A: when the lowest ask that still beats buy-back is more than twice the
// reference, do not list at all and charge nothing. Q8 stays whole: nothing is
// ever sold below buy-back, a listing is only refused at an absurd price.
const blockerOf = (f, code) => f.state.factionMarkets.blockers[empire.factionID]?.[code];
const outlier = price => [{ order_id: "9", source: "seed", station_id: 60003760, price, vol_remaining: 1e6 }];

test("#355 A: a buy-back floor at 1000x the reference lists nothing, charges no fee and records PRICE_ABOVE_BAND", async () => {
  const f = fixture({ asks: outlier(10_000) });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(outcome.blocker, "PRICE_ABOVE_BAND");
  assert.equal(outcome.changes, 0);
  assert.deepEqual(f.calls, []);
  assert.equal(f.account.cashISK, 1e9, "no broker fee was taken");
  assert.equal(blockerOf(f, "PRICE_ABOVE_BAND").count, 1);
});

test("#355 A: the band tests the price Q8 forces after fees, against twice the reference", async () => {
  const rates = skilledRates();
  assert.equal(pricing.PRICE_BAND_MULTIPLIER, 2);
  const inside = fixture({ asks: outlier(17) }), above = fixture({ asks: outlier(19.5) });
  assert.ok(pricing.minimumAsk(17, rates, 50) <= 20 && pricing.minimumAsk(19.5, rates, 50) > 20, "fixture straddles the band");
  for (const f of [inside, above]) await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(inside.calls.length, 1, "1.7x still lists, at the buy-back minimum");
  assert.equal(inside.calls[0][1].price, pricing.minimumAsk(17, rates, 50));
  assert.deepEqual(above.calls, [], "1.95x needs more than 2x after fees, so it is refused");
  assert.equal(blockerOf(above, "PRICE_ABOVE_BAND").count, 1);
  assert.equal(blockerOf(inside, "PRICE_ABOVE_BAND"), undefined);
});

test("#355 A: an open offer is left alone, with no relist fee, when buy-back rises above the band", async () => {
  const rows = [{ kind: "sell", status: "open", orderID: "5", corporationID: empire.corporationID,
    stationID: 60003760, typeID: 34, price: 10.6, remainingQuantity: 50, createdAtMs: 9 * policy.DAY_MS }];
  const f = fixture({ rows, asks: outlier(10_000) });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(outcome.changes, 0);
  assert.equal(outcome.handled, true);
  assert.deepEqual(f.calls, [], "no cancel, so no relist at the absurd price");
  assert.equal(blockerOf(f, "PRICE_ABOVE_BAND").count, 1);
});

// Fix B: one listing's broker fee may not exceed a share of the faction's
// spendable cash (config livingEconomyFactionSurplusBrokerFeeCapPercent, default 1).
const bigStock = { available: 100_000, mineral, ready: 100_000, localFloor: 10 };

test("#355 B: a large honest listing is shrunk until its broker fee fits 1% of spendable cash", async () => {
  const f = fixture({ cashISK: 1_000_000 });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, ...bigStock });
  assert.equal(f.calls.length, 1);
  const placed = f.calls[0][1], fee = Math.max(100, placed.price * placed.quantity * skilledRates().broker);
  assert.ok(placed.quantity < 99_950, "the full surplus would have cost about 15,800 ISK");
  assert.ok(placed.quantity > 60_000, "and the shrunk listing still uses most of the cap");
  assert.ok(fee <= 10_000 && fee > 9_990, `fee ${fee} fills the 1% cap of 10,000`);
  assert.equal(1_000_000 - f.account.cashISK <= 10_000, true, "cash taken is within the cap");
  assert.equal(placed.protectedQuantity, 17);
  assert.equal(outcome.changes, 1);
  assert.equal(blockerOf(f, "BROKER_FEE_CAP").count, 1);
});

test("#355 B: a listing whose minimum 100 ISK fee is already above the cap is refused", async () => {
  const f = fixture({ cashISK: 5_000 });
  const outcome = await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(outcome.blocker, "BROKER_FEE_CAP");
  assert.deepEqual(f.calls, []);
  assert.equal(f.account.cashISK, 5_000);
});

test("#355 B: the cap is a setting; 0.1 percent is honoured and an in-cap listing is untouched", async () => {
  const tight = fixture({ cashISK: 1_000_000, brokerFeeCapPercent: 0.1 }), loose = fixture({ cashISK: 1_000_000 });
  for (const f of [tight, loose]) await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
    valuation: 10, ...bigStock });
  assert.ok(1_000_000 - tight.account.cashISK <= 1_000, "0.1% of 1,000,000 is 1,000 ISK");
  assert.ok(tight.calls[0][1].quantity < loose.calls[0][1].quantity / 5);
  // A normal listing is not shrunk, not blocked, and pays the same fee as before.
  const normal = fixture();
  await normal.markets.reviewSale({ target: normal.target(34), station: normal.station, good: goods[34],
    valuation: 10, available: 100, mineral, ready: 100, localFloor: 10 });
  assert.equal(normal.calls[0][1].quantity, 50);
  assert.equal(1e9 - normal.account.cashISK, 100, "the market's 100 ISK minimum broker fee");
  assert.deepEqual(normal.state.factionMarkets.blockers, {});
});

test("#355 B: the cap setting defaults to 1 percent, accepts 0.1, and rejects 0 or more than 100", () => {
  const { createConfigManager } = require("../src/config/manager");
  const entry = require("../src/config/schema/xeve").find(row => row.key === "livingEconomyFactionSurplusBrokerFeeCapPercent");
  assert.ok(entry, "declared next to livingEconomyFactionSurplusSalesEnabled");
  assert.equal(entry.defaultValue, 1);
  assert.equal(entry.envVar, "EVEJS_LIVING_ECONOMY_FACTION_SURPLUS_BROKER_FEE_CAP_PERCENT");
  assert.equal(entry.envType, "number");
  const root = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "evejs-355-"));
  try {
    const config = createConfigManager({ rootDir: root, schemaDefinitions: [entry] });
    assert.equal(config.livingEconomyFactionSurplusBrokerFeeCapPercent, 1);
    const key = "livingEconomyFactionSurplusBrokerFeeCapPercent";
    assert.equal(config.buildValidatedConfigValues({ [key]: 0.1 })[key], 0.1);
    assert.equal(config.buildValidatedConfigValues({ [key]: 100 })[key], 100);
    for (const bad of [0, -1, 100.5, "abc"]) {
      assert.throws(() => config.buildValidatedConfigValues({ [key]: bad }), new RegExp(key), `${bad} is refused`);
    }
  } finally { require("node:fs").rmSync(root, { recursive: true, force: true }); }
});

test("with phantom bids on, a surplus ask never lists below 0.8 x the anchor; off, the valuation is untouched", async () => {
  const listed = async (surplusAskFloorFactor) => {
    const f = fixture({ surplusAskFloorFactor });
    await f.markets.reviewSale({ target: f.target(34), station: f.station, good: goods[34],
      valuation: 5, available: 100, mineral, ready: 100, localFloor: 10 });
    return f.calls.find(([kind]) => kind === "sell")[1];
  };
  const rates = skilledRates();
  const off = await listed(undefined);
  const on = await listed(0.8);
  // Valuation 5 is 0.5 x the anchor 10; the floor lifts the reference to 8.
  assert.equal(off.price, pricing.desiredAsk({ reference: 5, buyBack: 5, rates, quantity: off.quantity }));
  assert.equal(on.price, pricing.desiredAsk({ reference: 8, buyBack: 8, rates, quantity: on.quantity }));
  assert.ok(on.price >= 0.8 * goods[34].priceAnchor, "never below 0.8 x anchor");
  assert.ok(off.price < 0.8 * goods[34].priceAnchor, "without the option the ask can sit at 0.5 x anchor");
});
