"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const starter = require("../src/_secondary/factionMarkets/starterVendor");
const { createLocalPricer } = require("../src/_secondary/factionMarkets/localPricing");
const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const other = employers.EMPLOYERS.find(row => !row.pirate && row.factionID !== owner.factionID);
function fixture({ typeID = 34, anchor = 100, target = 1000, history = [], security = 0.7 } = {}) {
  const station = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, security };
  const good = { typeID, name: "Fixture good", priceAnchor: anchor, volume: 0.01, category: "low_mineral" };
  const state = { jobs: {}, stationTrades: Object.fromEntries(history.map((row, index) => [index, row])) };
  const buys = [], reads = [], quotes = [];
  const publicStock = new Map();
  const pool = { listBalances: () => [], available: () => 0 };
  const catalog = { CATEGORY: { ORE: "ore", LOW_MINERAL: "low_mineral" }, STATIONS: [station],
    GOODS: [good], PROCUREMENT_INPUT_GOODS: [good], getGood: () => good,
    getTargetQuantity: () => target, getProductionMultiplier: () => 1,
    getFactionIndustryStation: row => row, isMineralGood: () => true };
  const pricer = createLocalPricer({ catalog, classify: status => status >= 0.45 ? "highsec" : status > 0 ? "lowsec" : "nullsec" });
  const exchange = { recover: async () => {}, list: () => Object.values(state.stationTrades),
    buy: async (input, onCreated) => {
      const row = { ...input, tradeID: String(buys.length), kind: "buy", status: "purchasing" };
      state.stationTrades["new:" + buys.length] = row;
      onCreated?.(row);
      row.status = "settled"; row.settledAtMs = 1;
      buys.push(row); return row;
    }, sell: async () => { throw Error("Unexpected sale"); } };
  const port = { runtimeState: state, catalog, stationTradingEnabled: () => true,
    getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: {
      active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true } }),
    getStockRow: (map, stationID, typeID) => map?.get(stationID + ":" + typeID) || { quantity: 0 },
    computePrice: (item, destination, quantity) => {
      quotes.push({ item, destination, quantity });
      return Math.round(pricer.price(item, destination, quantity) * 100) / 100;
    },
    createFactionSupply: () => ({ stations: subset => subset || [station] }),
    listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => ({ cashISK: 1e9 }), listOpenOrders: () => [] },
    stationCollection: { reserve: input => ({ jobID: "synthetic-collection", quantity: input.quantity }) },
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false,
    accountFor: () => ({ cashISK: 1e9 }), commitFactionSource: () => {},
    reportFailure: (_stage, _id, error) => { throw error; } };
  async function run(offers) {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async (method, input) => { reads.push([method, input]); return { sells: offers }; };
    try { await stage.run({ port, pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }], ["stockMap", publicStock]]),
      livingState: { actors: {} }, nowMs: 1 }); }
    finally { marketDaemonClient.call = original; }
  }
  return { port, state, station, good, buys, reads, quotes, publicStock, run };
}
const offer = (stationID, quantity, price = 1, source = "seed", initial) => ({
  order_id: "fixture:" + stationID, station_id: stationID, source, price, vol_remaining: quantity,
  ...(initial === undefined ? {} : { vol_entered: initial }) });
const trade = (stationID, value, corporationID = owner.corporationID, status = "settled") => ({
  kind: "buy", status, corporationID, stationID, destinationStationID: 60003760,
  typeID: 34, quantity: value, price: 1, settledAtMs: 1 });

for (const initial of [24, 2, 1]) test("starter pile " + initial + " keeps ceil(quantity/4) for players", async () => {
  const item = starter.getItems().find(row => !row.isBlueprint && row.quantity === initial);
  assert.ok(item, "real starter item for pile " + initial);
  const f = fixture({ typeID: item.typeID }), row = offer(60003760, initial);
  await f.run([row]);
  const bought = f.buys.reduce((sum, buy) => sum + buy.quantity, 0);
  assert.equal(bought, initial - Math.ceil(initial / 4));
  assert.equal(row.vol_remaining, Math.ceil(initial / 4));
});
test("a player-reduced shop pile at or below its reserve stops faction buys and counts skips", async () => {
  const item = starter.getItems().find(row => !row.isBlueprint && row.quantity === 24);
  const f = fixture({ typeID: item.typeID });
  await f.run([offer(60003760, 6)]); await f.run([offer(60003760, 4)]);
  assert.equal(f.buys.length, 0);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 2);
});
test("non-shop seed goods at a shop station and shop goods elsewhere are unrestricted", async () => {
  const a = fixture({ typeID: 34 }); await a.run([offer(60003760, 24)]);
  assert.equal(a.buys[0].quantity, 24);
  const item = starter.getItems().find(row => !row.isBlueprint && row.quantity === 24);
  const b = fixture({ typeID: item.typeID }); await b.run([offer(60003761, 24)]);
  assert.equal(b.buys[0].quantity, 24);
});
test("player sell orders for a shop type do not inherit the seed-pile reserve", async () => {
  const item = starter.getItems().find(row => !row.isBlueprint && row.quantity === 1);
  const f = fixture({ typeID: item.typeID }); await f.run([offer(60003760, 1, 1, "player")]);
  assert.equal(f.buys[0].quantity, 1);
});
test("destination local price rejects above it, accepts equality, and quotes once per target", async () => {
  const f = fixture({ target: 10, security: 0.3 });
  await f.run([offer(60003761, 1, 141.76, "player")]);
  assert.equal(f.buys.length, 0, "lowsec destination quote is 100 * 1.05 * 1.35 = 141.75");
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].buyLimit, 1);
  await f.run([offer(60003761, 1, 141.75, "player")]);
  assert.equal(f.buys[0].price, 141.75);
  assert.equal(f.quotes.length, 2);
  assert.equal(f.quotes[0].destination.stationID, f.station.stationID);
});
test("a 300000 ISK player listing cannot exploit a #338-priced T1 gun", async () => {
  const gun = require("../src/space/npc/ambientTraffic/factionProductionGoods.json")
    .find(row => row.name === "Gatling Pulse Laser I");
  assert.equal(gun.priceAnchor, 5044);
  const f = fixture({ typeID: gun.typeID, anchor: gun.priceAnchor });
  await f.run([offer(60003760, 1, 300000, "player")]);
  assert.equal(f.buys.length, 0);
});
test("busy source cuts to the largest integer quantity that fits one third", async () => {
  const f = fixture({ history: [trade(10, 100), trade(20, 400), trade(30, 400)] });
  await f.run([offer(10, 1000)]);
  assert.equal(f.buys[0].quantity, 300);
  assert.ok(3 * (100 + 300) <= 900 + 300);
  assert.ok(3 * (100 + 301) > 900 + 301, "the next unit would exceed one third");
});
test("busy source skip is counted from the fourth kept purchase", async () => {
  const f = fixture({ history: [trade(10, 100), trade(20, 100), trade(30, 100)] });
  await f.run([offer(10, 1000)]);
  assert.equal(f.buys.length, 0);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].busyStationCap, 1);
});
test("first three kept purchases warm up, later sequence holds the source share cap", async () => {
  const f = fixture({ target: 5 });
  for (const source of [10, 20, 30, 40, 10, 20, 30, 40, 10]) {
    await f.run([offer(source, 5)]);
    if (f.buys.length >= 4) {
      const total = f.buys.reduce((sum, row) => sum + row.quantity * row.price, 0);
      for (const id of [10, 20, 30, 40]) {
        const value = f.buys.filter(row => row.stationID === id).reduce((sum, row) => sum + row.quantity * row.price, 0);
        assert.ok(3 * value <= total, id + " respects one third after buy " + f.buys.length);
      }
    }
  }
  assert.equal(f.buys.length, 9);
});
test("retention-pruned history leaves the share, other faction records never enter it", async () => {
  const old = trade(10, 700);
  const f = fixture({ history: [old, trade(20, 100), trade(30, 100), trade(40, 100), trade(20, 1e9, other.corporationID)] });
  await f.run([offer(10, 1000)]); assert.equal(f.buys.length, 0);
  delete f.state.stationTrades[0]; // the existing retention owner removed this record
  await f.run([offer(10, 1000)]); assert.equal(f.buys[0].quantity, 150);
});
test("pending purchase commitments cannot bypass share admission, rejected ones do not count", async () => {
  const f = fixture({ history: [trade(10, 100), trade(20, 100), trade(30, 100, owner.corporationID, "purchasing"),
    trade(20, 1e9, owner.corporationID, "rejected")] });
  await f.run([offer(10, 1000)]); assert.equal(f.buys.length, 0);
});


test("pending commitments for other goods occupy source share without counting rejected rows", async () => {
  const pending = { ...trade(30, 100, owner.corporationID, "purchasing"), typeID: 999 };
  const f = fixture({ history: [trade(10, 100), trade(20, 100), pending,
    trade(20, 1e9, owner.corporationID, "rejected")] });
  await f.run([offer(10, 1000)]);
  assert.equal(f.buys.length, 0);
  pending.status = "rejected";
  await f.run([offer(10, 1000)]);
  assert.equal(f.buys[0].quantity, 1000, "two kept buys return to warm-up after rejection");
});

test("sixteen targets with unrelated history keep one review index and at most sixteen books", async t => {
  let visits = 0;
  const history = Array.from({ length: 10000 }, () => {
    const row = { ...trade(20, 1, other.corporationID), typeID: 999 };
    Object.defineProperty(row, "status", { get() { visits++; return "settled"; } });
    return row;
  });
  const f = fixture({ history });
  const goods = Array.from({ length: 16 }, (_, index) => ({ ...f.good, typeID: 34 + index }));
  f.port.catalog.GOODS = goods; f.port.catalog.PROCUREMENT_INPUT_GOODS = goods;
  const byID = new Map(goods.map(good => [good.typeID, good]));
  f.port.catalog.getGood = id => byID.get(id);
  await f.run([]);
  assert.equal(f.reads.length, 16);
  assert.equal(f.quotes.length, 16);
  assert.ok(visits <= 30000, "kept history is not revisited per target or offer: " + visits);
  t.diagnostic(JSON.stringify({ books: f.reads.length, targets: f.quotes.length, historyRows: history.length, statusReads: visits }));
});

test("runtime local-pricing OFF quote preserves its original numeric stock path", () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyLocalPricing: "off", livingEconomyEnabled: false } });
  const station = { stationID: 1, demand: { low_mineral: 1 } };
  const good = { typeID: 34, category: "low_mineral", priceAnchor: 100, targetQuantity: 100 };
  assert.equal(runtime._testing.computePrice(good, station, 0), 135);
  assert.equal(runtime._testing.computePrice(good, station, 100), 100);
  assert.equal(runtime._testing.computePrice(good, station, 1000), 80);
});


test("destination quote uses public stock even when faction custody is empty", async () => {
  const f = fixture({ target: 100 });
  f.publicStock.set(f.station.stationID + ":34", { quantity: 100 });
  await f.run([offer(60003761, 1, 100.01, "player")]);
  assert.equal(f.buys.length, 0, "Phase 1 quote is 100 at full public target, not 135 for empty private custody");
  assert.equal(f.quotes[0].quantity, 100);
  await f.run([offer(60003761, 1, 100, "player")]);
  assert.equal(f.buys[0].price, 100);
});


test("runtime retention prunes purchase share through its owner and preserves protected records", async () => {
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const { createTradeReview } = require("../src/_secondary/factionMarkets/tradeReview");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const day = 86400000, nowMs = 40 * day;
  const row = (name, source, value, fields = {}) => ({ ...trade(source, value), tradeID: name,
    createdAtMs: 1, settledAtMs: nowMs, ...fields });
  state.stationTrades = {
    expired: row("expired", 10, 700, { settledAtMs: 1 }),
    freshA: row("freshA", 20, 100), freshB: row("freshB", 30, 100), freshC: row("freshC", 40, 100),
    held: row("held", 20, 1, { settledAtMs: 1, holdReason: "unsettled-fill" }),
    uncollected: row("uncollected", 30, 1, { settledAtMs: 1, status: "awaiting_collection" }),
    jobOpen: row("jobOpen", 40, 1, { settledAtMs: 1, collection: { jobID: "open-collection" } }),
    boundary: row("boundary", 20, 1, { settledAtMs: nowMs - 31 * day }),
    pending: row("pending", 50, 1, { settledAtMs: 1, status: "purchasing" }),
  };
  state.jobs["open-collection"] = { jobID: "open-collection", status: "in_transit", stationCollection: true,
    collectionClosed: false, completedAtMs: 1 };
  const runtime = createLivingEconomyRuntime({ config: { ...require("../src/config"),
    livingEconomyEnabled: false, xEveEnabled: false } });
  runtime._testing.setRuntimeStateForTest(state, nowMs);
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => ({ factionID: owner.factionID }),
    pool: {}, canUseStation: () => true });
  const review = createTradeReview(exchange, employers.getEmployer);
  try {
    assert.equal(review.purchases.summary(owner.factionID).valueISK, 1005);
    assert.equal(review.purchases.quantityLimit(owner.factionID, 10, 1), 0);
    await runtime._testing.pruneOldState(nowMs);
    assert.equal(state.stationTrades.expired, undefined);
    assert.deepEqual(Object.keys(state.stationTrades).sort(),
      ["freshA", "freshB", "freshC", "held", "uncollected", "jobOpen", "boundary", "pending"].sort());
    assert.ok(state.jobs["open-collection"], "the existing active collection job remains");
    assert.equal(review.purchases.summary(owner.factionID).valueISK, 305,
      "the live index lost the pruned value without rebuilding or manually deleting a row");
    assert.equal(review.purchases.quantityLimit(owner.factionID, 10, 1), 152);
  } finally { review.dispose(); }
});


// The review sees a book snapshot; the real exchange owns funded intents and replay.
function freshShopExchangeFixture({ source = "seed", shop = true, shopStation = true,
  playerFill = 0, remote = false, loseReply = false, completedSaga = false, rowSource = false } = {}) {
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const { createPurchaseIndex } = require("../src/_secondary/factionMarkets/tradeReview");
  const item = starter.getItems().find(row => !row.isBlueprint && row.quantity === 24);
  const f = fixture({ typeID: shop ? item.typeID : 34 });
  const sourceStationID = shopStation ? 60003760 : 60003761;
  f.station.stationID = remote ? 60003761 : sourceStationID;
  const funds = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 };
  const failures = [], fills = [], purchaseCalls = [], credits = [], pointReads = [], checkpoints = [];
  const receipts = new Map(), credited = new Set();
  let remaining = 24, interleaved = false, lookupError = false;
  const ledger = f.port.getCorporationStockLedger();
  ledger.factionResources.credit = input => {
    if (!credited.has(input.token)) { credited.add(input.token); credits.push(input); }
    return { success: true };
  };
  const quote = f.port.computePrice;
  f.port.computePrice = (...args) => {
    const value = quote(...args);
    if (!interleaved) { if (playerFill) remaining -= playerFill; interleaved = true; }
    return value;
  };
  f.port.procurement.ensureCorporation = () => funds;
  f.port.accountFor = () => funds;
  f.port.factionTreasuryEnabled = () => true;
  f.port.reportFailure = (_stage, _item, error) => failures.push(error.message);
  f.port.stationCollection.reserve = input => {
    const jobID = "fresh-collection";
    f.state.jobs[jobID] = { jobID, sourceStationID: input.destinationStationID,
      destinationStationID: input.stationID, corporationID: input.corporationID,
      quantity: input.quantity, status: "reserving" };
    return { jobID, quantity: input.quantity };
  };
  const exchange = createStationExchange({ state: f.state, pool: ledger.factionResources,
    accountFor: () => funds, canUseStation: () => true, now: () => 1,
    checkpoint: id => checkpoints.push({ id, cash: funds.cashISK, escrow: funds.escrowISK }),
    reportFailure: f.port.reportFailure,
    market: async (method, input) => {
      assert.equal(method, "GetOrder", "freshness uses one order point read, never a new book");
      pointReads.push(input.order_id);
      if (lookupError) throw Error("fresh quote offline");
      const data = { station_id: sourceStationID, type_id: f.good.typeID, price: 1, vol_entered: 24,
        ...(remaining === undefined ? {} : { vol_remaining: remaining }), ...(rowSource ? { source } : {}) };
      return { state: "open", ...(rowSource ? {} : { source }), row: data };
    },
    purchase: async row => {
      purchaseCalls.push(row.tradeID);
      if (!receipts.has(row.tradeID)) {
        assert.ok(remaining >= row.quantity);
        remaining -= row.quantity;
        fills.push({ tradeID: row.tradeID, quantity: row.quantity });
        receipts.set(row.tradeID, { quantity: row.quantity, price: row.price });
        exchange.savePurchaseSaga(row.tradeID, { orderSource: source, factionCompleted: completedSaga,
          fillResponse: { filled_quantity: row.quantity, price: row.price } });
        if (loseReply) throw Error("purchase reply lost");
      }
      return receipts.get(row.tradeID);
    } });
  f.port.getStationExchange = () => exchange;
  return { ...f, exchange, funds, failures, fills, purchaseCalls, credits, pointReads, checkpoints, sourceStationID,
    get remaining() { return remaining; }, setRemaining: value => { remaining = value; },
    lookupOffline: value => { lookupError = value; },
    offer: () => offer(sourceStationID, 24, 1, source, 24),
    paid() {
      const paid = createPurchaseIndex(employers.getEmployer);
      for (const row of exchange.list()) paid.update(row);
      return paid.summary(owner.factionID);
    } };
}

test("fresh shop quote control: actual review and exchange buy 18 from 24 and keep 6", async () => {
  const f = freshShopExchangeFixture();
  await f.run([f.offer()]);
  assert.equal(f.fills.length, 1);
  assert.equal(f.fills[0].quantity, 18);
  assert.equal(f.remaining, 6);
  assert.equal(f.funds.cashISK, 982); assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.funds.spentISK, 18);
  assert.equal(f.paid().count, 1); assert.equal(f.paid().valueISK, 18);
});

for (const rowSource of [false, true]) test("fresh shop quote refuses stale 24/6/18 after player buys 4; source in " +
  (rowSource ? "row" : "response"), async t => {
  const f = freshShopExchangeFixture({ playerFill: 4, rowSource });
  await f.run([f.offer()]);
  t.diagnostic(JSON.stringify({ book: 24, playerFill: 4, reserve: 6,
    planned: f.exchange.list()[0]?.quantity, filled: f.fills.reduce((sum, row) => sum + row.quantity, 0),
    remaining: f.remaining }));
  assert.equal(f.fills.length, 0, "the purchase adapter must not run against fresh20/planned18/reserve6");
  assert.equal(f.remaining, 20);
  const [row] = f.exchange.list();
  assert.equal(row.quantity, 18, "a funded quantity is refused whole, never shrunk");
  assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
  assert.equal(row.marketSaga, undefined);
  assert.equal(f.funds.cashISK, 1000); assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.funds.spentISK, 0); assert.equal(f.funds.ledger.paymentsCents, 0);
  assert.deepEqual(f.funds.ledger.basis, {});
  assert.equal(f.funds.ledger.contributions.rows.length, 0, "no purchase/custody accounting event");
  assert.equal(row.treasuryDebit.refunded, true);
  assert.equal(require("../src/_secondary/factionMarkets/treasury").balance(f.funds).balanced, true);
  assert.equal(f.credits.length, 0);
  assert.equal(f.paid().count, 0); assert.equal(f.paid().valueISK, 0);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 1);
  assert.deepEqual(f.failures, ["TRADING_QUOTE_CHANGED"]);
  assert.equal(f.pointReads.length, 1);
  assert.ok(f.checkpoints.some(row => row.cash === 982 && row.escrow === 18), "cash was funded before refusal");
  await f.exchange.recover(8);
  assert.equal(f.funds.cashISK, 1000); assert.equal(f.pointReads.length, 1, "no rejected-intent replay/refund");
});

// b23 C2 S1/S3: a seed offer that is not a shop key keeps ceil(initial / 4) too; the fresh re-check reads it.
for (const options of [{ shop: false }, { shopStation: false }]) {
  test("S1: a non-shop seed pile keeps ceil(initial / 4) for players " + JSON.stringify(options), async () => {
    const f = freshShopExchangeFixture(options);
    await f.run([f.offer()]);
    assert.equal(f.fills.length, 1); assert.equal(f.fills[0].quantity, 18);
    assert.equal(f.remaining, 6);
    assert.equal(f.pointReads.length, 1, "the seed offer is re-read once before the fill");
  });
  test("S3: the exchange re-check refuses a non-shop seed row that fell under qty + reserve " + JSON.stringify(options), async () => {
    const f = freshShopExchangeFixture({ ...options, playerFill: 2 });
    await f.run([f.offer()]);
    assert.equal(f.fills.length, 0);
    const [row] = f.exchange.list();
    assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
    assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].seedReserve, 1, "counted as seedReserve");
    assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 0);
  });
}
for (const initial of [1, 8]) test("S4: initial " + initial + " -> factions buy at most " + (initial - Math.ceil(initial / 4)), async () => {
  const f = fixture({ typeID: 34 }), row = offer(60003760, initial, 1, "seed", initial);
  await f.run([row]);
  const bought = f.buys.reduce((sum, buy) => sum + buy.quantity, 0);
  assert.equal(bought, initial - Math.ceil(initial / 4));
  if (initial === 1) assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].seedReserve, 1);
  else assert.equal(f.buys[0].seedOffer, true, "the purchase is marked for the fresh re-check");
});
test("S5: player and faction offers keep no reserve", async () => {
  for (const source of ["player", "living_station"]) {
    const f = fixture({ typeID: 34 }); await f.run([offer(60003760, 8, 1, source, 8)]);
    assert.equal(f.buys[0].quantity, 8);
    assert.equal(f.buys[0].seedOffer, undefined);
  }
});
for (const options of [{ source: "player" }]) {
  test("fresh shop check preserves unrestricted " + JSON.stringify(options), async () => {
    const f = freshShopExchangeFixture(options);
    await f.run([f.offer()]);
    assert.equal(f.fills.length, 1); assert.equal(f.fills[0].quantity, 24);
    assert.equal(f.remaining, 0);
    assert.equal(f.state.stationTradingBuyingSkips?.[owner.factionID]?.shopReserve || 0, 0);
    assert.equal(f.pointReads.length, options.source === "player" ? 1 : 0,
      "only a shop station/type key needs authoritative source classification");
  });
}

test("collection waits without a quote read, then refuses fresh shop stock at collection-ready", async () => {
  const f = freshShopExchangeFixture({ remote: true });
  await f.run([f.offer()]);
  const [row] = f.exchange.list();
  assert.equal(row.quantity, 18); assert.equal(row.status, "purchasing");
  assert.equal(f.fills.length, 0); assert.equal(f.pointReads.length, 0);
  assert.equal(f.funds.cashISK, 982); assert.equal(f.funds.escrowISK, 18);
  assert.equal(f.paid().count, 0);
  f.setRemaining(20);
  await f.exchange.recover(8);
  assert.equal(f.pointReads.length, 0, "departure/recovery must not quote before arrival");
  row.collection.ready = true;
  await f.exchange.recover(8);
  assert.equal(f.fills.length, 0); assert.equal(f.pointReads.length, 1);
  assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
  assert.equal(f.funds.cashISK, 1000); assert.equal(f.funds.escrowISK, 0);
  assert.equal(row.treasuryDebit.refunded, true);
  assert.equal(f.paid().count, 0); assert.equal(f.credits.length, 0);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 1);
});

for (const completedSaga of [false, true]) test("later stock cannot reject/refund " +
  (completedSaga ? "committed" : "ambiguous") + " existing purchase saga", async () => {
  const f = freshShopExchangeFixture({ loseReply: true, completedSaga });
  await f.run([f.offer()]);
  const [row] = f.exchange.list(), reads = f.pointReads.length;
  assert.equal(row.status, "purchasing"); assert.ok(row.marketSaga);
  assert.equal(f.fills.length, 1); assert.equal(f.funds.escrowISK, 18);
  f.setRemaining(2); // a later player fill does not invalidate an earlier faction receipt
  await f.exchange.recover(8); await f.exchange.recover(8);
  assert.equal(f.pointReads.length, reads, "existing saga replay never re-quotes remaining stock");
  assert.equal(f.fills.length, 1); assert.equal(f.remaining, 2);
  assert.equal(row.status, "settled"); assert.equal(row.quantity, 18);
  assert.equal(f.funds.cashISK, 982); assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.funds.spentISK, 18); assert.equal(f.funds.unitsBought, 18);
  assert.equal(row.treasuryDebit.refunded, false);
  assert.equal(f.credits.length, 1); assert.equal(f.paid().count, 1);
  assert.equal(f.state.stationTradingBuyingSkips?.[owner.factionID]?.shopReserve || 0, 0);
});

test("an unavailable fresh shop quote holds escrow and retries before starting a saga", async () => {
  const f = freshShopExchangeFixture(); f.lookupOffline(true);
  await f.run([f.offer()]);
  const [row] = f.exchange.list();
  assert.equal(f.fills.length, 0); assert.equal(row.status, "purchasing");
  assert.equal(row.marketSaga, undefined);
  assert.equal(f.funds.cashISK, 982); assert.equal(f.funds.escrowISK, 18);
  assert.equal(f.paid().count, 0);
  assert.equal(f.state.stationTradingBuyingSkips?.[owner.factionID]?.shopReserve || 0, 0,
    "a lookup outage is unknown, not a reserve refusal");
  assert.deepEqual(f.failures, ["fresh quote offline"]);
  f.lookupOffline(false);
  await f.exchange.recover(8);
  assert.equal(row.status, "settled"); assert.equal(f.pointReads.length, 2);
  assert.equal(f.fills.length, 1); assert.equal(f.remaining, 6);
  assert.equal(f.funds.cashISK, 982); assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.funds.spentISK, 18);
});


for (const [label, quantity] of [["missing", undefined], ["NaN", NaN], ["infinite", Infinity], ["fractional", 24.5]]) {
  test("fresh seed shop quote with " + label + " quantity refuses before purchase", async () => {
    const f = freshShopExchangeFixture(); f.setRemaining(quantity);
    await f.run([f.offer()]);
    assert.equal(f.purchaseCalls.length, 0, "only a valid finite integer quote can authorize a new saga");
    const [row] = f.exchange.list();
    assert.equal(row.quantity, 18); assert.equal(row.status, "rejected");
    assert.equal(row.reason, "TRADING_QUOTE_CHANGED"); assert.equal(row.marketSaga, undefined);
    assert.equal(f.funds.cashISK, 1000); assert.equal(f.funds.escrowISK, 0);
    assert.equal(f.funds.spentISK, 0); assert.equal(f.funds.ledger.paymentsCents, 0);
    assert.equal(f.credits.length, 0); assert.equal(f.paid().count, 0);
    assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 1);
    assert.deepEqual(f.failures, ["TRADING_QUOTE_CHANGED"]);
    await f.exchange.recover(8);
    assert.equal(f.purchaseCalls.length, 0); assert.equal(f.pointReads.length, 1);
    assert.equal(f.funds.cashISK, 1000);
  });
}

test("fresh shop point reads stay within 128 review attempts plus eight recovery rows", async t => {
  const f = freshShopExchangeFixture({ playerFill: 4 });
  const goods = starter.getItems().filter(row => !row.isBlueprint && row.quantity === 24).slice(0, 16)
    .map(item => ({ ...f.good, typeID: item.typeID }));
  assert.equal(goods.length, 16);
  const byID = new Map(goods.map(good => [good.typeID, good]));
  f.port.catalog.GOODS = goods; f.port.catalog.PROCUREMENT_INPUT_GOODS = goods;
  f.port.catalog.getGood = id => byID.get(id);
  await f.run(Array.from({ length: 8 }, (_, i) => ({ ...f.offer(), order_id: "fresh:" + i })));
  assert.equal(f.fills.length, 0);
  assert.equal(f.reads.length, 16, "the sixteen regional book cap stays unchanged");
  assert.equal(f.pointReads.length, 128, "one point read per attempted new shop purchase");
  assert.equal(f.funds.cashISK, 1000); assert.equal(f.funds.escrowISK, 0);
  for (let i = 0; i < 8; i++) {
    const tradeID = "pending-fresh:" + i;
    f.state.stationTrades[tradeID] = { corporationID: owner.corporationID, stationID: f.sourceStationID,
      typeID: f.good.typeID, tradeID, kind: "buy", status: "purchasing", orderID: "pending:" + i,
      quantity: 18, price: 1 };
  }
  f.funds.cashISK -= 144; f.funds.escrowISK += 144;
  await f.exchange.recover(8);
  assert.equal(f.pointReads.length, 136, "at most eight eligible recovery rows add one each");
  assert.equal(f.funds.cashISK, 1000); assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.paid().count, 0);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].shopReserve, 136);
  t.diagnostic(JSON.stringify({ books: f.reads.length, reviewPointReads: 128, recoveryPointReads: 8,
    totalPointReads: f.pointReads.length, fills: f.fills.length }));
});

// b28 lane A item 8: a seed offer already down to its players' quarter is dropped before the 8-offer window, so
// eight cheaper offers at their floor no longer hide a dearer offer that still has stock.
test("b28: offers at their seed reserve floor do not crowd the 8-offer window", async () => {
  const f = fixture({ typeID: 34 });
  const floor = Array.from({ length: 8 }, (_, i) => ({ ...offer(60003761 + i, 2, 1, "seed", 8), order_id: "floor:" + i }));
  const stocked = { ...offer(60003770, 8, 2, "seed", 8), order_id: "stocked" };
  await f.run([...floor, stocked]);
  assert.equal(f.buys.length, 1, "the stocked offer behind eight floor offers is bought");
  assert.equal(f.buys[0].orderID, "stocked");
  assert.equal(f.buys[0].quantity, 6, "and it keeps its own quarter");
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].seedReserve, 8, "each floor offer counted once");
});

// b29 tidy (no behaviour change): the floor filter runs over the whole book, so the counter is one per depleted seed
// row, not capped at the 8-offer window; the code comment and docs say so.
test("b28 counter: seedReserve counts every floor offer in the book, not only eight", async () => {
  const f = fixture({ typeID: 34 });
  const floor = Array.from({ length: 20 }, (_, i) => ({ ...offer(60003761 + i, 2, 1, "seed", 8), order_id: "floor:" + i }));
  const stocked = { ...offer(60003790, 8, 2, "seed", 8), order_id: "stocked" };
  await f.run([...floor, stocked]);
  assert.equal(f.buys.length, 1);
  assert.equal(f.state.stationTradingBuyingSkips[owner.factionID].seedReserve, 20, "one per floor row in the whole book");
});
