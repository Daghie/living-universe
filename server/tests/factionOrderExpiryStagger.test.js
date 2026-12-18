"use strict";
require("./helpers/testEnv")();
// b24 B2 (owner 15 Nov): faction order expiry is ON by default since go1q 74 (owner 6 Dec 2026); OLD long faction bids
// run out spread over 7 days (after the existing 30-day grace), never in one pulse. A TEST-ONLY short duration lets a
// few-hour proof run watch expiries and relists; it is refused outside a source checkout.
const test = require("node:test");
const assert = require("node:assert/strict");
const orderDuration = require("../src/_secondary/factionMarkets/orderDuration");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const gates = require("../src/config/subsystemGates");

const DAY = 86_400_000, MIN = 60_000;
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");

// Run `fn` with the test duration decided as `minutes` (0 = off); always restores the real durations.
async function withTestMinutes(minutes, fn) {
  orderDuration.resetForTests();
  if (minutes) orderDuration.testMinutes({ env: { [orderDuration.TEST_ENV]: String(minutes) }, exists: () => true, warn: () => {} });
  else orderDuration.testMinutes({ env: {}, warn: () => {} });
  try { return await fn(); } finally { orderDuration.resetForTests(); orderDuration.testMinutes({ env: {} }); }
}

test("B2 named constants: 30-day grace + 7-day spread (owner option 1)", () => {
  assert.equal(orderDuration.GRACE_DAYS, 30); assert.equal(orderDuration.SPREAD_DAYS, 7);
  assert.equal(orderDuration.graceMs(), 30 * DAY);
});

test("B2 the switch is ON by default (go1q 74, owner 6 Dec 2026)", () => {
  assert.equal(gates.isEnabled("livingEconomy.factionOrderExpiry", {}), true);
  assert.equal(require("../../config/xeve.json").livingEconomy?.livingEconomyFactionOrderExpiryEnabled ?? false, true);
});

test("B2 spread: stable per order ID, always inside 0-7 days, and no day takes much more than 1/7 of 2,000 old bids", () => {
  const ids = Array.from({ length: 2000 }, (_, i) => String(1_000_000 + i * 7));
  const days = new Array(7).fill(0);
  for (const id of ids) {
    const spread = orderDuration.spreadMs(id);
    assert.ok(spread >= 0 && spread < 7 * DAY, id);
    assert.equal(orderDuration.spreadMs(id), spread, "stable");
    days[Math.floor(spread / DAY)]++;
  }
  assert.ok(Math.max(...days) <= Math.ceil(2000 / 7 * 1.2), "per-day share: " + days);
  assert.ok(Math.min(...days) > 0, "every day used: " + days);
});

function journalFixture() {
  let state = { procurement: { corporations: { 1: { cashISK: 0, escrowISK: 0 } }, orders: {} }, metrics: { procurementOrdersPlaced: 0 } };
  let disk = structuredClone(state), nextID = 1, cancels = 0;
  const remote = new Map();
  const call = async (method, args) => {
    if (method === "PlaceOrder") {
      const id = String(nextID++);
      remote.set(id, { state: "open", row: { vol_remaining: args.quantity, price: args.price } });
      return { order_id: id };
    }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "CancelOrder") { cancels++; remote.get(args.order_id).state = "cancelled"; }
    return structuredClone(remote.get(args.order_id));
  };
  let enabled = false;
  const build = () => createProcurementJournal({ state, call, orderExpiry: () => enabled,
    accountFor: (p, id) => p.corporations[id], checkpoint: () => { disk = structuredClone(state); } });
  return { get state() { return state; }, remote, build, get cancels() { return cancels; }, enable(value) { enabled = value; },
    restart() { state = structuredClone(disk); return build(); },
    async placeMany(count) {
      const journal = build();
      for (let i = 0; i < count; i++) {
        state.procurement.corporations[1].cashISK += 200;
        await journal.place({ owner_id: 1, station_id: 10, type_id: 34, bid: true, price: 10, quantity: 20 },
          { corporationID: 1, stationID: 10, typeID: 34, price: 10, remainingQuantity: 20, escrowISK: 200 });
      }
    } };
}
const ledger = f => { const c = f.state.procurement.corporations[1]; return Math.round((c.cashISK + c.escrowISK) * 100) / 100; };

test("B2 old long bids: 30-day grace + spread; they run out over a week, at most 8 per recovery, escrow back once each", async () => {
  const f = journalFixture();
  await f.placeMany(60);
  const total = ledger(f);
  f.enable(true);
  const upgrade = 10 * DAY;
  await f.build().recover(upgrade);
  const orders = Object.values(f.state.procurement.orders);
  const dues = orders.map(order => order.expiresAtMs - upgrade - 30 * DAY);
  assert.ok(dues.every(due => due >= 0 && due < 7 * DAY), "every first expiry inside days 30-37");
  assert.ok(new Set(dues.map(due => Math.floor(due / DAY))).size >= 5, "spread over the week, not one day");
  assert.ok(Math.max(...dues) - Math.min(...dues) > 4 * DAY);
  // Walk the week a day at a time (several recoveries per day): no single pulse expires more than 8, every bid ends once.
  let previous = 0;
  for (let t = upgrade + 30 * DAY; t <= upgrade + 38 * DAY; t += DAY / 4) {
    await f.restart().recover(t);
    const done = Object.values(f.state.procurement.orders).filter(order => order.state === "cancelled").length;
    assert.ok(done - previous <= 8, `one pulse expired ${done - previous}`);
    assert.ok(done - previous <= Math.ceil(60 / 7) + 8, "about 1/7 per day");
    previous = done;
  }
  assert.equal(previous, 60, "all old bids ran out by day 37 (+ bound)");
  assert.equal(f.cancels, 60, "one cancel per bid");
  const c = f.state.procurement.corporations[1];
  assert.deepEqual([c.escrowISK, ledger(f)], [0, total], "every escrow back to cash exactly once; cash + escrow unchanged");
});

test("B2 proof counters and log: procurementOrdersExpired / procurementOrderExpiryMigrated and one INFO line per pass", async () => {
  const log = require("../src/utils/logger"), lines = [], original = log.info;
  log.info = message => { lines.push(String(message)); };
  try {
    const f = journalFixture();
    await f.placeMany(10);
    f.enable(true);
    const journal = f.build();
    await journal.recover(0);
    assert.equal(f.state.metrics.procurementOrderExpiryMigrated, 10);
    assert.deepEqual(lines.filter(l => l.startsWith("[Procurement] expiry pass")), ["[Procurement] expiry pass ended=0 migrated=10 totalEnded=0"]);
    lines.length = 0;
    await journal.recover(38 * DAY); await journal.recover(38 * DAY + 1);
    assert.equal(f.state.metrics.procurementOrdersExpired, 10, "one per ended bid");
    assert.deepEqual(lines.filter(l => l.startsWith("[Procurement] expiry pass")),
      ["[Procurement] expiry pass ended=8 migrated=0 totalEnded=8", "[Procurement] expiry pass ended=2 migrated=0 totalEnded=10"]);
    await journal.recover(39 * DAY);
    assert.equal(lines.length, 2, "silent when nothing ended");
  } finally { log.info = original; }
});

test("B2 restart in the middle of an expiry burst: no double refund, no second cancel", async () => {
  const f = journalFixture();
  await f.placeMany(3);
  const total = ledger(f);
  f.enable(true);
  await f.build().recover(0);
  for (const order of Object.values(f.state.procurement.orders)) order.expiresAtMs = DAY; // all due together
  // Crash: the daemon call for the second bid's cancel fails after the first bid finished.
  let calls = 0;
  const journal = createProcurementJournal({ state: f.state, orderExpiry: () => true, accountFor: (p, id) => p.corporations[id],
    checkpoint: () => {}, call: async (method, args) => {
      if (method === "CancelOrder" && ++calls === 2) throw new Error("crash");
      if (method === "CancelOrder") f.remote.get(args.order_id).state = "cancelled";
      return method === "SweepExpiredOrders" ? {} : structuredClone(f.remote.get(args.order_id));
    } });
  await journal.recover(DAY);
  const states = Object.values(f.state.procurement.orders).map(order => order.state);
  assert.ok(states.includes("cancelling"), "a cancel intent is persisted: " + states);
  // Recovery (a fresh journal, as after a restart) finishes every bid once.
  const after = createProcurementJournal({ state: f.state, orderExpiry: () => true, accountFor: (p, id) => p.corporations[id],
    checkpoint: () => {}, call: async (method, args) => {
      if (method === "CancelOrder") f.remote.get(args.order_id).state = "cancelled";
      return method === "SweepExpiredOrders" ? {} : structuredClone(f.remote.get(args.order_id));
    } });
  await after.recover(DAY + 1); await after.recover(DAY + 2);
  assert.deepEqual(Object.values(f.state.procurement.orders).map(order => order.state), ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual([f.state.procurement.corporations[1].escrowISK, ledger(f)], [0, total]);
  assert.equal(f.state.metrics.procurementOrdersExpired, 3, "each bid counted once, the interrupted one when recovery finishes it");
});

test("B2 test duration: refused without a checkout or with a bad value (one WARN); honoured in a checkout", () => {
  const warnings = [];
  const decide = (env, exists) => { orderDuration.resetForTests(); return orderDuration.testMinutes({ env, exists: () => exists, warn: m => warnings.push(m) }); };
  try {
    assert.equal(decide({}, true), 0);
    assert.equal(warnings.length, 0, "no env, no log");
    assert.equal(decide({ [orderDuration.TEST_ENV]: "20" }, false), 0, "an install (no .git) refuses it");
    assert.match(warnings.pop(), /refused: test-only/);
    for (const bad of ["0", "-5", "2.5", "1441", "abc"]) {
      assert.equal(decide({ [orderDuration.TEST_ENV]: bad }, true), 0, bad);
      assert.match(warnings.pop(), /refused/);
    }
    assert.equal(decide({ [orderDuration.TEST_ENV]: "20" }, true), 20);
    assert.match(warnings.pop(), /TEST ONLY/);
    assert.equal(orderDuration.lifetimeMs(30), 20 * MIN);
    assert.equal(orderDuration.lifetimeMs(90), 60 * MIN);
    assert.equal(orderDuration.graceMs(), 20 * MIN, "the 30-day grace scales to 20 min");
    const spreads = Array.from({ length: 200 }, (_, i) => orderDuration.spreadMs(String(900 + i)));
    assert.ok(spreads.every(ms => ms >= 0 && ms < 20 * MIN * 7 / 30), "spread 0 to 4.67 min");
    assert.ok(Math.max(...spreads) - Math.min(...spreads) > 3 * MIN, "visible in a short run");
    assert.equal(orderDuration.testMinutes({ env: {} }), 20, "decided once per process");
  } finally { orderDuration.resetForTests(); orderDuration.testMinutes({ env: {} }); }
  assert.equal(orderDuration.lifetimeMs(30), 30 * DAY, "real durations restored");
});

test("B2 test duration: a new bid is due after 20 min and the economy cancels it at once (no 6 h fallback), escrow back once", async () => {
  await withTestMinutes(20, async () => {
    const f = journalFixture();
    f.enable(true);
    const journal = f.build();
    f.state.procurement.corporations[1].cashISK = 200;
    const order = { corporationID: 1, stationID: 10, typeID: 34, price: 10, remainingQuantity: 20, escrowISK: 200,
      expiresAtMs: 0 + orderDuration.lifetimeMs(30), testDuration: true }; // what placeOrder writes in a test-duration run
    await journal.place({ owner_id: 1, station_id: 10, type_id: 34, bid: true, price: 10, quantity: 20, duration_days: 30 }, order);
    await f.restart().recover(20 * MIN - 1);
    assert.equal(f.state.procurement.orders[1].state, "open");
    await f.restart().recover(20 * MIN);
    assert.equal(f.state.procurement.orders[1].state, "cancelled");
    assert.equal(f.state.procurement.orders[1].closeReason, "PROCUREMENT_ORDER_EXPIRED");
    await f.restart().recover(21 * MIN);
    assert.deepEqual([f.state.procurement.corporations[1].cashISK, f.state.procurement.corporations[1].escrowISK], [200, 0]);
    assert.equal(f.cancels, 1);
  });
});

function exchangeFixture({ expiry }) {
  const state = { stationTrades: {}, funds: { factionID: empire.factionID, cashISK: 1000, escrowISK: 0 } };
  const stock = new Map(), remote = new Map(), requests = [];
  let clock = 0;
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)), write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: empire.corporationID, stationID: 10, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  const market = async (method, request) => {
    requests.push(method);
    if (method === "PlaceOrder") { const id = String(remote.size + 1); remote.set(id, { state: "open", vol_remaining: request.quantity }); return { order_id: id }; }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    const row = remote.get(request.order_id);
    if (method === "CancelOrder" && row.state === "open") row.state = "cancelled";
    return structuredClone(row);
  };
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market, purchase: async () => null,
    accountFor: () => state.funds, canUseStation: () => true, now: () => clock, orderExpiry: () => expiry });
  return { state, pool, remote, requests, exchange, at(value) { clock = value; },
    available: () => pool.available(empire.factionID, 34, 10) };
}
const sale = { corporationID: empire.corporationID, stationID: 10, typeID: 34, quantity: 30, protectedQuantity: 70, price: 2, durationDays: 30 };

test("B2 owner fact: a surplus ask the daemon expired while the LU switch is OFF returns its units once (nothing stranded)", async () => {
  const f = exchangeFixture({ expiry: false });
  const row = await f.exchange.sell(sale);
  assert.equal(f.available(), 70);
  f.remote.get("1").state = "expired"; // the daemon's own 30-day clock (player-market sweeps) ran it out
  f.at(31 * DAY);
  await f.exchange.recover();
  assert.equal(row.status, "expired");
  assert.equal(f.available(), 100);
  await f.exchange.recover();
  assert.equal(f.available(), 100, "returned once");
  assert.equal(f.state.funds.cashISK, 1000, "no ISK moves on expiry");
  assert.equal(f.requests.includes("SweepExpiredOrders"), false, "the LU switch OFF asks for no sweep");
});

test("B2 test duration: a surplus ask is due after 20 min, cancelled by the economy at once, units back once, then relists on 90 days", async () => {
  await withTestMinutes(20, async () => {
    const f = exchangeFixture({ expiry: true });
    const row = await f.exchange.sell(sale);
    assert.equal(row.testDuration, true);
    assert.equal(row.expiresAtMs, 20 * MIN);
    f.at(20 * MIN - 1); await f.exchange.recover();
    assert.equal(row.status, "open");
    f.at(20 * MIN); await f.exchange.recover();
    assert.equal(row.status, "cancelled");
    assert.equal(row.closeReason, "expiry-fallback");
    assert.equal(f.available(), 100);
    await f.exchange.recover();
    assert.equal(f.available(), 100, "returned once");
    // The faction-markets review treats the expiry-fallback close as "ran out unsold": the relist is a 90-day order.
    const goods = { 99: { typeID: 99, name: "Datacore - Quantum Physics", category: "exotic", exoticLane: "datacore", priceAnchor: 29000 } };
    const closed = { ...row, typeID: 99, stationID: 60003760 };
    const calls = [];
    const m = markets.createFactionMarkets({ state: {}, catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: () => false },
      exchange: { list: () => [closed], sell: async input => { calls.push(input); return { ...input, kind: "sell", status: "open", orderID: "n1", brokerFeeISK: 100 }; } },
      employers, nowMs: 10 * policy.DAY_MS, access: { authorize: () => true, authorizeTransport: () => true },
      accountFor: () => ({ factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 }), treasuryEnabled: false, surplusEnabled: true,
      balances: [], stations: [], readBook: async () => ({ sells: [] }), surplusCategories: ["datacore"] });
    await m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID: 60003760, typeID: 99, quantity: 10 },
      station: { stationID: 60003760, regionID: 10000002, factionID: empire.factionID }, good: goods[99], valuation: 29000,
      available: 1000, mineral: null, ready: 0, localFloor: 10, salePile: 40 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].durationDays, 90, "an expiry-fallback close counts as expired unsold");
  });
});

test("B2 a manual cancel (not expiry) still relists on 30 days", async () => {
  const goods = { 99: { typeID: 99, name: "Datacore - Quantum Physics", category: "exotic", exoticLane: "datacore", priceAnchor: 29000 } };
  const closed = { kind: "sell", status: "cancelled", orderID: "c", corporationID: empire.corporationID, stationID: 60003760, typeID: 99,
    price: 30000, remainingQuantity: 4, closedAtMs: 1, createdAtMs: 0 };
  const calls = [];
  const m = markets.createFactionMarkets({ state: {}, catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: () => false },
    exchange: { list: () => [closed], sell: async input => { calls.push(input); return { ...input, kind: "sell", status: "open", orderID: "n1", brokerFeeISK: 100 }; } },
    employers, nowMs: 10 * policy.DAY_MS, access: { authorize: () => true, authorizeTransport: () => true },
    accountFor: () => ({ factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 }), treasuryEnabled: false, surplusEnabled: true,
    balances: [], stations: [], readBook: async () => ({ sells: [] }), surplusCategories: ["datacore"] });
  await m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID: 60003760, typeID: 99, quantity: 10 },
    station: { stationID: 60003760, regionID: 10000002, factionID: empire.factionID }, good: goods[99], valuation: 29000,
    available: 1000, mineral: null, ready: 0, localFloor: 10, salePile: 40 });
  assert.equal(calls[0].durationDays, 30);
});

test("B2 without the test duration, a placed ask keeps its real 30-day clock and the 6 h fallback", async () => {
  const f = exchangeFixture({ expiry: true });
  const row = await f.exchange.sell(sale);
  assert.equal(row.testDuration, undefined);
  assert.equal(row.expiresAtMs, 30 * DAY);
  f.at(30 * DAY + 3_600_000); await f.exchange.recover();
  assert.equal(row.status, "open", "inside the 6 h grace");
});
