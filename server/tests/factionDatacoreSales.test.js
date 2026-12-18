"use strict";
require("./helpers/testEnv")();
// b22 C3 section 3c (#253): datacores in faction surplus selling. classify, the keep rule (bill stock is never
// listed), the datacore reference anchor and the phantom anti-loop table. Spec: SPEC-b22-C3-surplus-datacores-20261109.
const test = require("node:test");
const assert = require("node:assert/strict");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const references = require("../src/_secondary/exoticMaterials/datacoreReferencePrices");
const { loadUniverse } = require("../src/_secondary/phantomBids/universe");
const path = require("node:path");

const UNIVERSE = loadUniverse(path.join(__dirname, "../src/_secondary/phantomBids/phantomBidUniverse.json"));
const RAW = require("../src/_secondary/phantomBids/phantomBidUniverse.json").ranges.find(range => range.rangeID === 333).items; // the file as shipped
const DATACORE_ROWS = UNIVERSE.rangeByID.get(333).items; // group 333 as the universe serves it (bids clamped to 0.75 x base, Market R1)
const RAW_BASE = new Map(RAW.map(row => [row.typeID, row.base]));
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const NAMES = exoticCatalog.DATACORES;
// A catalog the way production builds it: the 17 names resolve to the phantom universe's own type IDs.
const IDS = DATACORE_ROWS.map(row => row.typeID);
const exotic = exoticCatalog.createExoticCatalog({ resolveName: name => IDS[NAMES.indexOf(name)] || 0,
  resolveType: typeID => ({ groupID: 333, volume: 0.1, basePrice: 0, name: String(typeID) }) });
const goods = exoticCatalog.createGoodLookup(() => exotic);
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods.getGood(id), isMineralGood: () => false };

function fixture({ cashISK = 1e12, phantom = false } = {}) {
  const state = {}, calls = [], rows = [], account = { factionID: empire.factionID, cashISK, escrowISK: 0 };
  const exchange = { list: () => rows,
    sell: async (input, onCreated) => {
      const fee = Math.max(100, input.price * input.quantity * 0.0158);
      account.cashISK -= fee;
      const row = { ...input, kind: "sell", status: "open", orderID: "o" + calls.length, brokerFeeISK: fee };
      calls.push(row); rows.push(row); onCreated?.(row); return row;
    },
    cancel: async orderID => { calls.push({ cancel: orderID }); return true; } };
  const m = markets.createFactionMarkets({ state, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [station],
    surplusAskFloorFactor: phantom ? 0.8 : 0,
    readBook: async () => ({ sells: [] }) });
  const sale = (typeID, { available = 100, salePile = 0, valuation } = {}) => {
    const good = goods.getGood(typeID);
    return m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID,
      stationID: station.stationID, typeID, quantity: 10 }, station, good, valuation: valuation ?? good.priceAnchor,
      available, ready: 0, localFloor: 0, salePile });
  };
  return { m, calls, sale, account, state, rows };
}
const QUANTUM = IDS[NAMES.indexOf("Datacore - Quantum Physics")];

test("3c classify: a datacore is 'datacore'; decryptors, relic loot and unknown goods stay unlisted", () => {
  const f = fixture();
  assert.equal(f.m.classify(goods.getGood(QUANTUM)), "datacore");
  assert.equal(markets.classify({ category: "exotic", exoticLane: "decryptor" }, catalog), null);
  assert.equal(markets.classify({ category: "exotic", exoticLane: "relicLoot" }, catalog), null);
  assert.equal(markets.classify({ category: "exotic" }, catalog), null);
});

test("3c keep rule: with no sale pile, bill stock is NEVER listed however much the faction holds", async () => {
  const f = fixture();
  const outcome = await f.sale(QUANTUM, { available: 500, salePile: 0 });
  assert.equal(outcome.handled, false);
  assert.deepEqual(f.calls, []);
  const missing = await f.sale(QUANTUM, { available: 500 });
  assert.deepEqual(f.calls, [], "a missing sale pile means none");
  assert.equal(missing.handled, false);
});
test("3c keep rule: only the sale pile is listed; the rest is protected for bills", async () => {
  const f = fixture();
  await f.sale(QUANTUM, { available: 100, salePile: 30 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].quantity, 30);
  assert.equal(f.calls[0].protectedQuantity, 70);
  assert.equal(f.calls[0].typeID, QUANTUM);
});
test("3c keep rule: a sale pile larger than what is on hand lists only what is on hand (bills may have used the rest)", async () => {
  const f = fixture();
  await f.sale(QUANTUM, { available: 12, salePile: 30 });
  assert.equal(f.calls[0].quantity, 12);
  assert.equal(f.calls[0].protectedQuantity, 0);
});
test("3c an open datacore ask is not cancelled just because the unreserved stock is 0 (the order holds it)", async () => {
  const f = fixture();
  await f.sale(QUANTUM, { available: 20, salePile: 20 });
  const later = fixture({});
  later.rows.push(f.calls[0]);
  const outcome = await later.sale(QUANTUM, { available: 0, salePile: 0 });
  assert.equal(later.calls.filter(call => call.cancel).length, 0, "no cancel");
  assert.equal(outcome.handled, true);
});

// Anchor ---------------------------------------------------------------------------------------
test("3c the datacore anchor is the reference market price (the phantom universe's own base), not the 10,000 default", () => {
  for (const row of DATACORE_ROWS) {
    assert.equal(references.priceOf(row.typeID), Math.round(RAW_BASE.get(row.typeID)), "reference row for " + row.typeID);
    assert.equal(goods.getGood(row.typeID).priceAnchor, Math.round(RAW_BASE.get(row.typeID)), "the economy good carries it");
  }
  assert.equal(references.priceOf(1), 0, "an unknown type has no reference row");
  assert.equal(DATACORE_ROWS.length, 17);
});
test("3c a datacore with a real SDE basePrice keeps it; only a missing price takes the reference row", () => {
  const withBase = exoticCatalog.createExoticCatalog({ resolveName: name => IDS[NAMES.indexOf(name)] || 0,
    resolveType: () => ({ groupID: 333, volume: 0.1, basePrice: 777, name: "x" }) });
  assert.equal(withBase.datacores[0].priceAnchor, 777);
});

// Phantom anti-loop (Market R1): bids for group 333 are clamped to 0.75 x base, strictly below the 0.8 x anchor ask floor.
test("3e phantom anti-loop: for EVERY datacore the phantom bid ceiling is below 0.8 x anchor, and no bid can exceed 0.75 x base", () => {
  let checked = 0;
  for (const row of RAW) {
    const good = goods.getGood(row.typeID);
    const ceiling = UNIVERSE.ceilingOf(row.typeID);
    assert.ok(good, "a catalog good for " + row.typeID);
    assert.ok(ceiling < 0.8 * good.priceAnchor, `type ${row.typeID}: phantom ceiling ${ceiling} must be below the ask floor ${0.8 * good.priceAnchor}`);
    assert.ok(ceiling <= 0.75 * row.base + 1e-9, `type ${row.typeID}: ceiling ${ceiling} is above 0.75 x base ${row.base}`);
    const served = DATACORE_ROWS.find(item => item.typeID === row.typeID);
    assert.ok(served.base <= served.ceiling, "bids centre below the clamp, not on it");
    checked++;
  }
  assert.equal(checked, 17);
});
test("3e the clamp is for group 333 only: other phantom ranges keep their shipped ceilings", () => {
  const raw = require("../src/_secondary/phantomBids/phantomBidUniverse.json");
  const other = raw.ranges.find(range => range.rangeID !== 333 && range.items.length);
  const item = other.items[0];
  assert.equal(UNIVERSE.ceilingOf(item.typeID), item.ceiling);
});
test("3e the ask with phantom ON stays near market for EVERY datacore (the ask floor is 0.8 x anchor, valuation = anchor), and above the clamped ceiling", async () => {
  for (const row of RAW) {
    const f = fixture({ phantom: true });
    await f.sale(row.typeID, { available: 100, salePile: 100 });
    assert.equal(f.calls.length, 1, "listed with phantom ON for " + row.typeID);
    const price = f.calls[0].price;
    assert.ok(price >= row.base && price <= row.base * 1.2, `type ${row.typeID}: ask ${price} vs market ${row.base}`);
    assert.ok(price > UNIVERSE.ceilingOf(row.typeID), "a player can never profit: ask above the phantom ceiling");
  }
});
test("3e phantom OFF: the ask stays near the reference market price (neither 10x cheap nor capped out)", async () => {
  for (const row of RAW) {
    const f = fixture({ phantom: false });
    await f.sale(row.typeID, { available: 100, salePile: 100 });
    const price = f.calls[0].price;
    assert.ok(price >= row.base && price <= row.base * 1.2, `type ${row.typeID}: ask ${price} vs reference ${row.base}`);
  }
});
test("3e the universe exposes a datacore's ceiling and none for an unknown type", () => {
  assert.ok(UNIVERSE.ceilingOf(QUANTUM) > 0);
  assert.equal(UNIVERSE.ceilingOf(1), 0);
});
test("3e control: an ordinary mineral keeps today's 0.8 x anchor floor (the datacore rule does not leak)", async () => {
  const mineralGood = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 100 };
  const mineralCatalog = { CATEGORY: { ORE: "ore" }, getGood: () => mineralGood, isMineralGood: g => g.category === "low_mineral" };
  const calls = [];
  const m = markets.createFactionMarkets({ state: {}, catalog: mineralCatalog, employers, nowMs: 10 * policy.DAY_MS,
    exchange: { list: () => [], sell: async input => { calls.push(input); return { ...input, kind: "sell", status: "open", brokerFeeISK: 1 }; }, cancel: async () => true },
    access: { authorize: () => true, authorizeTransport: () => true },
    accountFor: () => ({ factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 }), treasuryEnabled: false, surplusEnabled: true,
    balances: [], stations: [station], surplusAskFloorFactor: 0.8, surplusCategories: ["mineral"], readBook: async () => ({ sells: [] }) });
  await m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, quantity: 10 },
    station, good: mineralGood, valuation: 50, available: 1000, mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  assert.ok(calls[0].price >= 80 && calls[0].price < 1000, "floor 0.8 x 100, not the datacore ceiling: " + calls[0].price);
});

// Stage wiring: the real station-trading stage with surplus ON reads the sale pile from the exotic source row.
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
function stageFixture({ saleHeld, sourceStationID = station.stationID, available = 100, categories }) {
  const state = { jobs: {} }, funds = { cashISK: 1e12 }, rows = [], sells = [];
  const good = goods.getGood(QUANTUM);
  const exchange = { list: () => rows, recover: async () => {}, saleCosts: () => ({ broker: 100, tax: 0 }),
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", orderID: "o" + rows.length, brokerFeeISK: 100 };
      funds.cashISK -= 100; rows.push(row); sells.push(row); onCreated?.(row); return row; },
    buy: async () => { throw Error("no purchase expected"); }, cancel: async () => {} };
  const pool = { listBalances: () => [{ factionID: empire.factionID, stationID: station.stationID, typeID: QUANTUM, available }],
    available: () => available,
    readExoticSource: id => id === `${empire.factionID}:datacore` ? { stationID: sourceStationID, saleHeld } : null };
  const full = { ...empire, ...station };
  const access = { active: () => true, stations: () => [full], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: state, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: item => item.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [full], GOODS: [good], PROCUREMENT_INPUT_GOODS: [good], getGood: () => good,
      isMineralGood: () => false, getFactionIndustryStation: s => ({ ...s, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: error => { throw error; }, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => true,
    factionLegacySurplusSalesEnabled: () => false, accountFor: () => funds,
    ...(categories === undefined ? {} : { factionSurplusCategories: () => categories }),
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource }) };
  const pass = new Map([["planningShard", { regionID: station.regionID, stations: [full] }], ["stockMap", new Map()]]);
  const run = async () => {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async () => ({ sells: [], buys: [] });
    try { await stage.run({ port, pass, livingState: { actors: {} }, nowMs: 10 * policy.DAY_MS }); }
    finally { marketDaemonClient.call = original; }
  };
  return { run, sells, state, dump: () => JSON.stringify([state.factionMarkets, state.stageFailures]) };
}
test("3c stage: the sale pile on the source row is listed, nothing else", async () => {
  const f = stageFixture({ saleHeld: { [QUANTUM]: 25 } });
  await f.run();
  assert.equal(f.sells.length, 1, f.dump());
  assert.equal(f.sells[0].quantity, 25);
  assert.equal(f.sells[0].protectedQuantity, 75);
});
test("3c stage: no saleHeld, or a pile held at another station, lists nothing (bill stock is never sold)", async () => {
  for (const options of [{ saleHeld: undefined }, { saleHeld: { [QUANTUM]: 25 }, sourceStationID: 99 }, { saleHeld: { 1: 25 } }]) {
    const f = stageFixture(options);
    await f.run();
    assert.deepEqual(f.sells, [], JSON.stringify(options));
  }
});
test("4 stage: the port's category list gates the datacore sale pile too (without 'datacore' nothing lists)", async () => {
  const off = stageFixture({ saleHeld: { [QUANTUM]: 25 }, categories: ["mineral"] });
  await off.run();
  assert.deepEqual(off.sells, []);
  const on = stageFixture({ saleHeld: { [QUANTUM]: 25 }, categories: ["datacore"] });
  await on.run();
  assert.equal(on.sells.length, 1);
});
