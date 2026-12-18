"use strict";
require("./helpers/testEnv")();
// #451: turning the surplus master switch (livingEconomyFactionSurplusSalesEnabled) OFF also takes the open
// surplus asks off the market: at most 32 free cancels per pass, no relist, no broker fee, unsold units back in
// stock once. Legacy-branch asks (#254) and anything that is not a faction surplus ask are never touched.
const test = require("node:test");
const assert = require("node:assert/strict");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");

const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const station = { stationID: 60003760, regionID: 10000002, factionID: empire.factionID };
const goods = {
  34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 },
  99: { typeID: 99, name: "Datacore - Quantum Physics", category: "exotic", exoticLane: "datacore", priceAnchor: 29000 },
};
const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: g => g?.category === "low_mineral" };
const surplusAsk = (orderID, extra = {}) => ({ kind: "sell", status: "open", orderID, corporationID: empire.corporationID,
  stationID: station.stationID, typeID: 99, price: 30000, remainingQuantity: 4, createdAtMs: 0, durationDays: 30,
  surplusAsk: true, brokerFeeISK: 100, ...extra });

function fixture({ surplusEnabled = false, rows = [], state = {} } = {}) {
  const calls = [], account = { factionID: empire.factionID, cashISK: 1e9, escrowISK: 0 };
  let reads = 0;
  const exchange = { list: () => { reads++; return rows; },
    sell: async input => { calls.push({ sell: input }); throw new Error("no listing expected"); },
    cancel: async orderID => { calls.push({ cancel: orderID }); const row = rows.find(r => r.orderID === orderID); if (row) row.status = "cancelled"; return true; } };
  const m = markets.createFactionMarkets({ state, catalog, exchange, employers, nowMs: 10 * policy.DAY_MS,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
    surplusEnabled, balances: [], stations: [station], readBook: async () => ({ sells: [] }), surplusCategories: ["datacore"] });
  return { m, calls, rows, state, account, get reads() { return reads; } };
}

test("451 OFF cancels open surplus asks, at most 32 per pass, the next pass finishes; free, no relist", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => surplusAsk("s" + i));
  const state = { factionMarkets: { brokerBudgets: { [empire.factionID]: { day: 10, budgetISK: 5000, spentISK: 1200 } } } };
  const before = structuredClone(state);
  const first = fixture({ rows, state });
  const out = await first.m.sweepSwitchedOff();
  assert.equal(out.cancelled, 32, "bounded per pass");
  assert.equal(out.remaining, 8);
  assert.equal(first.calls.every(call => call.cancel), true, "cancels only: no listing, no relist");
  assert.equal(first.account.cashISK, 1e9, "no ISK moves on cancel");
  assert.deepEqual(state.factionMarkets.brokerBudgets, before.factionMarkets.brokerBudgets, "0 change in the daily broker budget spentISK");
  // The next pass (fresh factory over the persisted rows, as after a restart) finishes the rest.
  const second = fixture({ rows: rows.map(row => ({ ...row })), state: {} });
  assert.equal((await second.m.sweepSwitchedOff()).cancelled, 8);
  assert.equal((await fixture({ rows: second.rows, state: {} }).m.sweepSwitchedOff()).cancelled, 0, "idempotent when clean");
});

test("451 OFF never touches legacy-branch asks, buys, bid fills, closed rows or non-faction sells", async () => {
  const legacy = { kind: "sell", status: "open", orderID: "legacy", corporationID: empire.corporationID, stationID: station.stationID,
    typeID: 34, price: 10, remainingQuantity: 50, createdAtMs: 0, protectedQuantity: 100 }; // #254 branch: no durationDays
  const rows = [legacy,
    { ...surplusAsk("buy"), kind: "buy" },
    { ...surplusAsk("fill"), kind: "bidfill" },
    surplusAsk("done", { status: "cancelled" }),
    surplusAsk("stranger", { corporationID: 1 }), // no faction employer
    surplusAsk("old", { surplusAsk: undefined }), // a surplus ask placed before b24 (durationDays only)
    surplusAsk("new")];
  const f = fixture({ rows });
  const out = await f.m.sweepSwitchedOff();
  assert.deepEqual(f.calls.map(call => call.cancel), ["old", "new"]);
  assert.equal(legacy.status, "open", "the legacy branch keeps its own maintenance");
  assert.equal(out.inspected, 2);
});

test("451 R2: an unowned surplus ask is not cancelled, is counted, and keeps the world from being marked clean", async () => {
  const state = {};
  const rows = [surplusAsk("stranger", { corporationID: 1 })];
  const first = fixture({ rows, state });
  const out = await first.m.sweepSwitchedOff();
  assert.deepEqual([out.cancelled, out.unowned, out.remaining], [0, 1, 0]);
  assert.equal(first.calls.length, 0, "only faction-owned rows are cancelled");
  const second = fixture({ rows, state });
  const again = await second.m.sweepSwitchedOff();
  assert.equal(again.clean, undefined, "not marked clean while it is listed");
  assert.equal(again.unowned, 1);
  rows[0].status = "cancelled"; // gone (for example cancelled by hand)
  await fixture({ rows, state }).m.sweepSwitchedOff();
  assert.equal((await fixture({ rows, state }).m.sweepSwitchedOff()).clean, true, "clean once it is gone");
});

test("451 ON: the switched-off sweep does nothing (the #445 sweep owns that case)", async () => {
  const f = fixture({ surplusEnabled: true, rows: [surplusAsk("a")] });
  assert.equal((await f.m.sweepSwitchedOff()).cancelled, 0);
  assert.equal(f.calls.length, 0);
});

test("451 in-flight rows: reserving/placing/cancelling are left to recovery and keep the sweep looking", async () => {
  const rows = [surplusAsk("p", { status: "placing", orderID: undefined }), surplusAsk("c", { status: "cancelling" })];
  const state = {};
  const f = fixture({ rows, state });
  const out = await f.m.sweepSwitchedOff();
  assert.equal(f.calls.length, 0, "a cancelling row is closed by recovery, not cancelled twice");
  assert.equal(out.remaining, 2);
  // Recovery placed the order: the next OFF pass cancels it (the world is not marked clean while rows are in flight).
  Object.assign(rows[0], { status: "open", orderID: "p" }); rows[1].status = "cancelled";
  const next = fixture({ rows, state });
  assert.deepEqual((await next.m.sweepSwitchedOff(), next.calls.map(call => call.cancel)), ["p"]);
});

test("451 cost: once a pass saw no surplus ask, later OFF passes read no rows until surplus is ON again", async () => {
  const state = {};
  const rows = [surplusAsk("a")];
  const first = fixture({ rows, state });
  assert.equal((await first.m.sweepSwitchedOff()).remaining, 0, "the cancel closed the last ask: nothing left in an active state");
  const third = fixture({ rows, state });
  assert.equal((await third.m.sweepSwitchedOff()).clean, true);
  assert.equal(third.reads, 0, "no row read on a known-clean world");
  // A pass with surplus ON forgets the clean mark; an ask listed then is cancelled on the next OFF pass.
  fixture({ surplusEnabled: true, rows, state });
  rows.push(surplusAsk("b"));
  const after = fixture({ rows, state });
  await after.m.sweepSwitchedOff();
  assert.deepEqual(after.calls.map(call => call.cancel), ["b"]);
});

test("451 a throwing cancel is reported, spends the bound, and the sweep goes on", async () => {
  const rows = [surplusAsk("bad"), surplusAsk("ok")];
  const f = fixture({ rows });
  const failures = [];
  const exchange = { list: () => rows, cancel: async id => { if (id === "bad") throw new Error("market down"); rows.find(r => r.orderID === id).status = "cancelled"; } };
  const m = markets.createFactionMarkets({ state: {}, catalog, exchange, employers, nowMs: 1,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => null, treasuryEnabled: false,
    surplusEnabled: false, balances: [], stations: [station], readBook: async () => ({ sells: [] }) });
  const out = await m.sweepSwitchedOff({ onError: (row, error) => failures.push([row.orderID, error.message]) });
  assert.deepEqual(failures, [["bad", "market down"]]);
  assert.equal(out.cancelled, 1); assert.equal(out.attempted, 2); assert.equal(out.remaining, 1, "the failed ask is retried next pass");
});

// Real exchange: the wallet and stock movements of listing then switching OFF, across a restart mid-cancel.
function exchangeFixture() {
  let state = { stationTrades: {}, factionMarkets: {}, funds: { factionID: empire.factionID, cashISK: 1000, escrowISK: 0, feesISK: 0 } };
  let disk = structuredClone(state), stock = new Map(), stockDisk = new Map(), offline = false, crashAfter = "";
  const remote = new Map(), requests = [];
  const poolOptions = { read: id => structuredClone(stock.get(id)), write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush: () => { stockDisk = structuredClone(stock); } };
  let pool = createFactionResources(poolOptions);
  pool.credit({ corporationID: empire.corporationID, stationID: station.stationID, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  const market = async (method, request) => {
    requests.push(method);
    if (method === "PlaceOrder") { const id = String(remote.size + 1); remote.set(id, { state: "open", vol_remaining: request.quantity }); return { order_id: id }; }
    if (method === "CancelOrder" && offline) throw new Error("offline");
    if (method === "GetOrder" && crashAfter === "CancelOrder") { crashAfter = ""; throw new Error("crash after daemon cancel"); }
    const row = remote.get(request.order_id);
    if (method === "CancelOrder") row.state = "cancelled";
    return structuredClone(row);
  };
  // A crash right after one write: the real write (and its flush) happens, then the process "dies" (throws).
  const crashing = () => new Proxy(pool, { get(target, name) {
    const value = target[name];
    if (typeof value !== "function") return value;
    return (...args) => { const result = value.apply(target, args);
      if (crashAfter === name) { crashAfter = ""; throw new Error("crash after " + name); } return result; };
  } });
  const make = () => createStationExchange({ state, checkpoint: () => {
    if (crashAfter === "settle" && Object.values(state.stationTrades).some(row => row.status === "cancelled")) { crashAfter = ""; throw new Error("crash before row save"); }
    disk = structuredClone(state); }, pool: crashing(), market,
    purchase: async () => null, accountFor: () => state.funds, canUseStation: () => true, now: () => 5,
    saleCosts: () => ({ broker: 7, tax: 0 }) });
  let exchange = make();
  const sweep = () => markets.createFactionMarkets({ state, catalog, exchange, employers, nowMs: 5,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => state.funds, treasuryEnabled: false,
    surplusEnabled: false, balances: [], stations: [station], readBook: async () => ({ sells: [] }) }).sweepSwitchedOff();
  return { get state() { return state; }, get pool() { return pool; }, get exchange() { return exchange; }, remote, requests, sweep,
    offline: value => { offline = value; }, crashAfter: value => { crashAfter = value; },
    restart() { state = structuredClone(disk); stock = structuredClone(stockDisk); pool = createFactionResources(poolOptions); exchange = make(); } };
}
const available = f => f.pool.available(empire.factionID, 34, station.stationID);

test("451 money and stock: the listing fee is paid once at listing, the OFF cancel moves no ISK and returns the units once", async () => {
  const f = exchangeFixture();
  await f.exchange.sell({ corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, quantity: 30,
    protectedQuantity: 70, price: 2, durationDays: 30, surplusAsk: true });
  assert.equal(f.state.funds.cashISK, 993, "broker fee 7 debited once at listing");
  assert.equal(available(f), 70, "30 units in custody of the open ask");
  const out = await f.sweep();
  assert.equal(out.cancelled, 1);
  assert.equal(f.remote.get("1").state, "cancelled");
  assert.equal(f.state.funds.cashISK, 993, "cancel: no refund, no new fee");
  assert.equal(f.state.funds.feesISK, 7);
  assert.equal(available(f), 100, "unsold units back in station stock");
  await f.sweep(); await f.exchange.recover();
  assert.equal(available(f), 100, "returned once"); assert.equal(f.requests.filter(m => m === "CancelOrder").length, 1);
});

test("451 restart mid-cancel: the cancelling row is finished by recovery once; no double return, no second cancel", async () => {
  const f = exchangeFixture();
  await f.exchange.sell({ corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, quantity: 30,
    protectedQuantity: 70, price: 2, durationDays: 30, surplusAsk: true });
  f.offline(true);
  const failed = await markets.createFactionMarkets({ state: f.state, catalog, exchange: f.exchange, employers, nowMs: 5,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => f.state.funds, treasuryEnabled: false,
    surplusEnabled: false, balances: [], stations: [station], readBook: async () => ({ sells: [] }) })
    .sweepSwitchedOff({ onError: () => {} });
  assert.equal(failed.cancelled, 0);
  f.restart(); f.offline(false);
  const row = Object.values(f.state.stationTrades)[0];
  assert.equal(row.status, "cancelling", "the cancel intent survived the restart");
  const after = await f.sweep();
  assert.equal(after.attempted, 0, "the sweep leaves a cancelling row to recovery");
  await f.exchange.recover();
  assert.equal(row.status, "cancelled");
  assert.equal(available(f), 100);
  await f.exchange.recover(); await f.sweep();
  assert.equal(available(f), 100, "units returned exactly once");
  assert.equal(f.state.funds.cashISK, 993, "only the listing fee ever left the wallet");
});

// (2) Order of writes in one cancel (livingStationExchange close()): row -> "cancelling" (saved) -> daemon CancelOrder
// (idempotent: an order no longer open is returned unchanged) -> GetOrder -> pool.consume(reservation token) ->
// pool.credit(units, token "<tradeID>:return") -> row "cancelled" (saved). Each pool write is its own flushed
// transaction keyed by token, so a crash at any step is finished by recovery with the same tokens: no unit lost, none doubled.
for (const [crash, label] of [["CancelOrder", "after the daemon cancelled, before any stock write"],
  ["consume", "after the reservation was consumed, before the units were credited back"],
  ["credit", "after the units were credited back, before the row was saved cancelled"],
  ["settle", "at the final row save"]]) {
  test(`451 crash ${label}: recovery finishes the cancel once, 100 units, wallet unchanged`, async () => {
    const f = exchangeFixture();
    await f.exchange.sell({ corporationID: empire.corporationID, stationID: station.stationID, typeID: 34, quantity: 30,
      protectedQuantity: 70, price: 2, durationDays: 30, surplusAsk: true });
    f.crashAfter(crash);
    const errors = [];
    await markets.createFactionMarkets({ state: f.state, catalog, exchange: f.exchange, employers, nowMs: 5,
      access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => f.state.funds, treasuryEnabled: false,
      surplusEnabled: false, balances: [], stations: [station], readBook: async () => ({ sells: [] }) })
      .sweepSwitchedOff({ onError: (_row, error) => errors.push(error.message) });
    assert.equal(errors.length, 1, "the crash happened: " + errors);
    f.restart();
    const row = Object.values(f.state.stationTrades)[0];
    assert.equal(row.status, "cancelling", "the disk still says cancelling");
    await f.sweep(); // the OFF sweep leaves it to recovery
    await f.exchange.recover();
    assert.equal(row.status, "cancelled");
    assert.equal(available(f), 100, "no unit lost, none doubled");
    await f.exchange.recover(); await f.sweep();
    assert.equal(available(f), 100, "stable after more passes");
    assert.equal(f.state.funds.cashISK, 993, "only the listing fee ever left the wallet");
    assert.equal(f.remote.get("1").state, "cancelled");
  });
}

// Stage wiring: deleting the #451 line in 21-stationTrading must fail here.
async function runStage({ surplusOn, rows, metrics }) {
  const owner = empire;
  const stationRow = { ...owner, stationID: 60003760, regionID: 10000002 };
  const stageGoods = [{ typeID: 34, name: "Fixture material", category: "low_mineral", priceAnchor: 10, volume: 0.01, targetQuantity: 10 }];
  const cancels = [];
  const exchange = { recover: async () => {}, list: () => rows,
    cancel: async id => { cancels.push(id); rows.find(r => r.orderID === id).status = "cancelled"; } };
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const pool = { listBalances: () => [], available: () => 0 };
  const access = { active: () => true, stations: () => [stationRow], authorize: () => true, authorizeTransport: () => true };
  const port = { runtimeState: { jobs: {}, ...(metrics ? { metrics } : {}) }, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: good => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [stationRow], GOODS: stageGoods, PROCUREMENT_INPUT_GOODS: stageGoods,
      getGood: id => stageGoods.find(row => row.typeID === id), isMineralGood: () => true,
      getFactionIndustryStation: row => ({ ...row, factionResourceAccess: true }), getTargetQuantity: () => 10 },
    reportFailure: () => {}, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false, factionLegacySurplusSalesEnabled: () => false,
    factionSurplusSalesEnabled: () => surplusOn, factionSurplusCategories: () => ["datacore", "mineral"], accountFor: () => funds,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async () => ({ buys: [], sells: [] });
  try {
    await stage.run({ port, pass: new Map([["planningShard", { regionID: stationRow.regionID, stations: [stationRow] }]]),
      livingState: { actors: {} }, nowMs: 1 });
  } finally { marketDaemonClient.call = original; }
  return cancels;
}

test("451 stage: proof counter metrics.factionSurplusOffCancels and one INFO line per pass that cancelled", async () => {
  const log = require("../src/utils/logger"), lines = [], original = log.info;
  log.info = message => { lines.push(String(message)); };
  try {
    const metrics = {};
    await runStage({ surplusOn: false, rows: [surplusAsk("s1", { typeID: 34 }), surplusAsk("s2", { typeID: 34 })], metrics });
    assert.equal(metrics.factionSurplusOffCancels, 2);
    assert.deepEqual(lines.filter(l => l.startsWith("[FactionMarkets] surplus OFF")), ["[FactionMarkets] surplus OFF sweep cancelled=2 remaining=0 region=10000002"]);
    lines.length = 0;
    await runStage({ surplusOn: false, rows: [], metrics });
    assert.equal(lines.filter(l => l.startsWith("[FactionMarkets] surplus OFF")).length, 0, "silent when nothing was cancelled");
  } finally { log.info = original; }
});

test("451 stage: surplus OFF + station trading ON cancels the open surplus ask in the pass, not the legacy ask", async () => {
  const legacy = { kind: "sell", status: "open", orderID: "legacy", corporationID: empire.corporationID, stationID: 60003760,
    typeID: 99999, price: 5, remainingQuantity: 3, createdAtMs: 0 };
  const cancels = await runStage({ surplusOn: false, rows: [legacy, surplusAsk("s1", { typeID: 34 })] });
  assert.deepEqual(cancels, ["s1"]);
});

test("451 R2 stage: one WARN per process for surplus asks without a faction employer", async () => {
  const log = require("../src/utils/logger"), lines = [], original = log.warn;
  log.warn = message => { lines.push(String(message)); };
  try {
    await runStage({ surplusOn: false, rows: [surplusAsk("x1", { corporationID: 1 })] });
    await runStage({ surplusOn: false, rows: [surplusAsk("x2", { corporationID: 1 })] });
    assert.deepEqual(lines.filter(l => l.includes("without a faction employer")),
      ["[FactionMarkets] surplus OFF sweep: 1 surplus ask(s) without a faction employer stay listed"]);
  } finally { log.warn = original; }
});
