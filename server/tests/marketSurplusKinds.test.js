"use strict";

// Lane A (markets, owner order 7 Dec 2026, items 1+2): the surplus sell review also lists the faction's spare gas,
// salvage and planetary (PI) goods. Surplus only (owner Q6): gas keeps twice the faction's own gas need at that base
// (gasHarvestingDemand factory-input plans plus usage/burst reserves), salvage and planetary keep their own
// factory-input need. Each kind still needs its allowlist entry and (in the runtime) its own switch.
// No reference data needed.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const goods = {
  25268: { typeID: 25268, name: "Amber Cytoserocin", category: "raw_gas", priceAnchor: 39_741 },
  25595: { typeID: 25595, name: "Alloyed Tritanium Bar", category: "salvage", priceAnchor: 1_000 },
  2268: { typeID: 2268, name: "Aqueous Liquids", category: "planetary", priceAnchor: 3 },
  2454: { typeID: 2454, name: "Hobgoblin I", category: "drone", priceAnchor: 3_000 },
};
const catalog = { CATEGORY: { ORE: "ore", RAW_GAS: "raw_gas" }, getGood: id => goods[id],
  isMineralGood: g => g?.category === "low_mineral" };

function fixture(categories, rows = []) {
  const calls = [], account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 };
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", orderID: "o" + calls.length, brokerFeeISK: 100 };
      calls.push(row); rows.push(row); onCreated?.(row); return row; },
    cancel: async orderID => { calls.push({ cancel: orderID }); const row = rows.find(r => r.orderID === orderID); if (row) row.status = "cancelled"; return true; } };
  const m = markets.createFactionMarkets({ state: {}, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
    surplusEnabled: true, balances: [], stations: [station], readBook: async () => ({ sells: [] }),
    surplusCategories: categories });
  const review = (typeID, extra = {}) => m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
    stationID: station.stationID, typeID, quantity: 10 }, station, good: goods[typeID], valuation: goods[typeID].priceAnchor,
    available: 1000, mineral: null, ready: 0, localFloor: 10, ...extra });
  return { m, calls, review, rows };
}

test("A-class: classify knows the three new kinds and the known-category list accepts them", () => {
  assert.equal(markets.classify(goods[25268], catalog), "gas");
  assert.equal(markets.classify(goods[25595], catalog), "salvage");
  assert.equal(markets.classify(goods[2268], catalog), "planetary");
  for (const kind of ["gas", "salvage", "planetary"]) {
    assert.ok(markets.SURPLUS_CATEGORIES.includes(kind), kind + " is a known surplus kind");
    assert.deepEqual(markets.surplusCategories([kind]), [kind], kind + " survives the allowlist parser");
  }
  // The eight kinds still parse together.
  assert.deepEqual(markets.surplusCategories(["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]),
    ["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]);
});

test("A-gates: the runtime list filter drops gas and PI/salvage while their switches are off", () => {
  const all = ["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"];
  const allOff = () => false;
  assert.deepEqual(markets.surplusCategories(all, allOff), ["datacore", "mineral", "ice", "moon", "finished"]);
  const gasOnly = id => id === "livingEconomy.marketGasSurplus";
  assert.deepEqual(markets.surplusCategories(all, gasOnly), ["datacore", "mineral", "ice", "gas", "moon", "finished"]);
  assert.deepEqual(markets.surplusCategories(all, () => true), all);
  // No gate reader (reporting/unit callers) keeps the old parse.
  assert.deepEqual(markets.surplusCategories(all), all);
});

test("A-gas-need: gasNeedTargets keeps the own need when the base is stocked; gasShortfalls still reports the gap", () => {
  const gas = require("../src/_secondary/gasHarvestingDemand");
  const requirement = { corporationID: empire.corporationID, stationID: station.stationID, typeID: 25268,
    remainingQuantity: 400, demandKind: "production_input" };
  const deps = (available) => ({ inputs: new Set([25268]), requirements: [requirement], policy: null,
    employer: () => ({ factionID: empire.factionID }), authorized: () => true,
    available: () => available, inbound: () => 0 });
  const stocked = gas.gasNeedTargets(deps(1000));
  assert.deepEqual(stocked.map(row => [row.factionID, row.stationID, row.typeID, row.targetQuantity]),
    [[empire.factionID, station.stationID, 25268, 400]], "the keep survives a stocked base");
  assert.deepEqual(gas.gasShortfalls(deps(1000)), [], "no shortfall while stocked");
  assert.deepEqual(gas.gasShortfalls(deps(100)).map(row => row.requestedUnits), [300], "shortfall unchanged");
});

test("A-gas: surplus only - a gas balance lists above TWICE the faction's own need at that base", async () => {
  const f = fixture(["gas"]);
  // 1000 units, own need 100 -> keep 200, sell 800.
  const outcome = await f.review(25268, { available: 1000, ownUseNeed: 100, localFloor: 1 });
  assert.equal(outcome.handled, true);
  assert.equal(f.calls.length, 1, "one listing");
  assert.equal(f.calls[0].typeID, 25268);
  assert.equal(f.calls[0].quantity, 800, "1000 - 2 x 100");
  // The keep is the larger of 2 x need and the station floor band: 1000 available, need 100, floor 200 -> keep 334.
  const g = fixture(["gas"]);
  await g.review(25268, { available: 1000, ownUseNeed: 100, localFloor: 200 });
  assert.equal(g.calls[0].quantity, 1000 - Math.ceil(200 * 5 / 3), "floor band wins when larger");
});

test("A-gas: a base at or under twice its own need lists nothing; no own need keeps only the station floor", async () => {
  const under = fixture(["gas"]);
  const outcome = await under.review(25268, { available: 199, ownUseNeed: 100, localFloor: 1 });
  assert.equal(outcome.handled, false, "surplus only: nothing above the keep");
  assert.deepEqual(under.calls, [], "no listing, no fee");
  const none = fixture(["gas"]);
  await none.review(25268, { available: 1000, ownUseNeed: 0, localFloor: 1 });
  assert.equal(none.calls[0].quantity, 998, "keep = ceil(1 x 5/3) = 2");
});

test("A-gas: an open gas ask is cancelled (free) when the kind is not in the allowlist", async () => {
  const open = () => [{ kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 25268, price: 40_000, remainingQuantity: 100, createdAtMs: 0 }];
  const f = fixture(["finished"], open());
  const outcome = await f.review(25268);
  assert.deepEqual(f.calls, [{ cancel: "old" }], "cancel, no relist");
  assert.equal(outcome.handled, true);
});

test("A-keep: an open ask stays while stock sits between the band floor and the keep (broker-fee churn, final review C1)", async () => {
  const openSalvage = () => [{ kind: "sell", status: "open", orderID: "old", corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 25595, price: 1_000, remainingQuantity: 100, createdAtMs: 0 }];
  // localFloor 10 -> keep ceil(10 x 5/3) = 17. Stock 16 is above the floor (10) but under the keep: the ask must
  // stay. Before C1 the cancel floor WAS the keep, so the first unit consumed or hauled cancelled it and the next
  // pass relisted with a new broker fee (the b21 rule, 21-stationTrading.js:321-323).
  const f = fixture(["salvage"], openSalvage());
  const outcome = await f.review(25595, { available: 16, ownUseNeed: 0, localFloor: 10, valuation: 0 });
  assert.equal(outcome.handled, true);
  assert.deepEqual(f.calls, [], "no cancel, no new broker fee");
  // Control: under the band floor it still cancels (free).
  const g = fixture(["salvage"], openSalvage());
  await g.review(25595, { available: 9, ownUseNeed: 0, localFloor: 10, valuation: 0 });
  assert.deepEqual(g.calls, [{ cancel: "old" }], "below the band floor: cancel");
  // Gas keeps its [1x, 2x] need band as hysteresis: stock 150, need 100 (keep 200) - the ask stays above the 1x need.
  const openGas = () => [{ kind: "sell", status: "open", orderID: "gas", corporationID: empire.corporationID,
    stationID: station.stationID, typeID: 25268, price: 39_741, remainingQuantity: 100, createdAtMs: 0 }];
  const h = fixture(["gas"], openGas());
  await h.review(25268, { available: 150, ownUseNeed: 100, localFloor: 10, valuation: 0 });
  assert.deepEqual(h.calls, [], "between 1x and 2x the own need: the ask stays");
  const i = fixture(["gas"], openGas());
  await i.review(25268, { available: 99, ownUseNeed: 100, localFloor: 10, valuation: 0 });
  assert.deepEqual(i.calls, [{ cancel: "gas" }], "below the 1x own need: cancel");
});

test("A-pi-salvage: salvage and planetary goods keep their own factory-input need, then sell the rest", async () => {
  const f = fixture(["salvage", "planetary"]);
  const salvage = await f.review(25595, { available: 1000, ownUseNeed: 300, localFloor: 100 });
  assert.equal(salvage.handled, true);
  assert.equal(f.calls[0].quantity, 700, "1000 - 300 (need beats the 167 floor band)");
  const planetary = await f.review(2268, { available: 1000, ownUseNeed: 0, localFloor: 50 });
  assert.equal(planetary.handled, true);
  assert.equal(f.calls[1].quantity, 1000 - Math.ceil(50 * 5 / 3), "keeps the station floor band only");
  // Under the own need: nothing lists (surplus only).
  const g = fixture(["salvage"]);
  const outcome = await g.review(25595, { available: 200, ownUseNeed: 300, localFloor: 10 });
  assert.equal(outcome.handled, false);
  assert.deepEqual(g.calls, []);
});

test("A-off: without the allowlist entries the new kinds behave like b30 (no listing, no fee)", async () => {
  const f = fixture(["datacore", "mineral", "ice", "moon", "finished"]);
  for (const typeID of [25268, 25595, 2268]) {
    const outcome = await f.review(typeID, { ownUseNeed: 0 });
    assert.equal(outcome.blocker, "CATEGORY_NOT_ENABLED", "type " + typeID);
    assert.equal(outcome.handled, false);
  }
  assert.deepEqual(f.calls, [], "nothing listed");
});
