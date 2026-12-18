"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// Phantom bids: the hooks into stock code (sale loop, procurement price, snapshot, gate, config)
// (plan sections 0.7, 0.10 items 4-6). No world, no real daemon.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const src = path.join(__dirname, "../src");
const base = path.join(src, "_secondary/phantomBids");
const { normalizePolicy, policyFromConfig } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const saleHook = require(path.join(base, "saleHook"));
const { buildPhantomBlock } = require(path.join(base, "snapshot"));

const T0 = 100 * DAY;
const silent = { info() {}, warn() {}, err() {}, debug() {} };

function service(overrides = {}, stationCount = 2) {
  const repo = makeMemoryRepo();
  const policy = normalizePolicy({ enabled: true, cohortStaggerMs: 60_000, playerDailyCapIsk: 1_000, worldDailyCapIsk: 1e12, ...overrides });
  const state = createPhantomState({ repo });
  if (stationCount <= 2) state.saveStation({ stationID: 60000001, class: "high", budgetIsk: 100_000, spentIsk: 0, cycleNo: 1 });
  const ledger = createBudgetLedger({ policy, state });
  const daemon = makeDaemon();
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent, universe: createUniverse(makeUniverse()),
    stations: makeStations(stationCount), hubStationIDs: new Set(), localRangeIDsFor: () => new Set() });
  return { policy, state, ledger, daemon, scheduler };
}

test("sale hook: non-phantom orders pass untouched; phantom orders are reserved, settled once and feed decay", () => {
  const svc = service();
  saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy });
  try {
    const plain = saleHook.beginSale({ buyOrder: { source: "seed", price: 10 }, characterID: 7, stationID: 60000001, typeID: 34, price: 10, quantity: 500, nowMs: T0 });
    assert.equal(plain.phantom, false);
    assert.equal(plain.allowedQuantity, 500);
    plain.finish(500);
    const sale = saleHook.beginSale({ buyOrder: { source: "seed", price: 10, seed_source: "phantom" }, characterID: 7, stationID: 60000001, typeID: 34, price: 10, quantity: 500, nowMs: T0 });
    assert.equal(sale.phantom, true);
    assert.equal(sale.allowedQuantity, 100, "1000 ISK personal cap / 10");
    assert.equal(sale.refusal, "player_cap");
    sale.finish(100);
    sale.finish(100);
    sale.abort();
    assert.equal(svc.state.getDaily().worldPaid, 1_000, "paid exactly once even if finish is called again or abort follows");
    assert.equal(svc.state.getDaily().playerPaid["7"], 1_000);
    const next = saleHook.beginSale({ buyOrder: { source: "seed", price: 10, seed_source: "phantom" }, characterID: 7, stationID: 60000001, typeID: 34, price: 10, quantity: 1, nowMs: T0 });
    assert.equal(next.allowedQuantity, 0);
    assert.equal(next.refusal, "player_cap");
    next.abort();
    assert.equal(svc.state.getDaily().refused.player_cap, 2, "refusals are counted for the Monitor");
  } finally {
    saleHook.setActive(null);
  }
});

test("sale hook: special-grade items reserve in the rare lane", () => {
  const svc = service();
  const seen = [];
  const ledger = { reserve(args) { seen.push(args); return { token: null, allowedQuantity: 0, refusal: "x" }; } };
  saleHook.setActive({ ledger, scheduler: svc.scheduler, policy: svc.policy,
    universe: createUniverse({ version: 1, ranges: [{ rangeID: 1, name: "A", kind: "module", items: [
      { typeID: 1, base: 10, ceiling: 20, grade: "common" }, { typeID: 2, base: 1000, ceiling: 2000, grade: "special" }] }] }) });
  try {
    saleHook.beginSale({ buyOrder: { source: "seed", seed_source: "phantom" }, characterID: 7, stationID: 60000001, typeID: 2, price: 1000, quantity: 1, nowMs: T0 });
    saleHook.beginSale({ buyOrder: { source: "seed", seed_source: "phantom" }, characterID: 7, stationID: 60000001, typeID: 1, price: 10, quantity: 1, nowMs: T0 });
    assert.deepEqual(seen.map((s) => s.lane), ["rare", "normal"]);
  } finally {
    saleHook.setActive(null);
  }
});

test("sale hook: a saga that threw is handed back only when it was compensated; an interrupted one stays counted", () => {
  const svc = service();
  saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy });
  try {
    const order = { source: "seed", seed_source: "phantom" };
    const one = () => saleHook.beginSale({ buyOrder: order, characterID: 7, stationID: 60000001, typeID: 34, price: 10, quantity: 40, nowMs: T0 });
    const compensated = one();
    compensated.failed({ status: "compensating" }, 40);
    assert.equal(svc.state.getDaily().worldPaid, 0, "daemon rejected the fill: nobody was paid, the hold is back");
    const interrupted = one();
    interrupted.failed({ status: "forward", sellerCredited: false }, 40);
    interrupted.failed({ status: "forward" }, 40);
    assert.equal(svc.state.getDaily().worldPaid, 400, "journaled and may still be paid by recovery: counted once");
  } finally {
    saleHook.setActive(null);
  }
});

test("sale hook: an abort (saga failed) returns the whole hold", () => {
  const svc = service();
  saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy });
  try {
    const sale = saleHook.beginSale({ buyOrder: { source: "seed", seed_source: "phantom" }, characterID: 7, stationID: 60000001, typeID: 34, price: 10, quantity: 100, nowMs: T0 });
    assert.equal(sale.allowedQuantity, 100);
    sale.abort();
    assert.equal(svc.state.getDaily().worldPaid, 0);
    assert.equal(svc.state.getDaily().playerPaid["7"] || 0, 0);
    assert.equal(svc.state.getStation(60000001).spentIsk, 0);
  } finally {
    saleHook.setActive(null);
  }
});

test("sale hook fails closed: a phantom order with no running service cannot be sold into", () => {
  saleHook.setActive(null);
  const sale = saleHook.beginSale({ buyOrder: { source: "seed", seed_source: "phantom" }, characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 5, nowMs: T0 });
  assert.equal(sale.phantom, true);
  assert.equal(sale.allowedQuantity, 0);
  assert.equal(sale.refusal, "service_off");
});

test("the seller loop in marketProxyService asks the phantom hook first and skips a refused bid before touching items or the daemon fill", async () => {
  const { marketDaemonClient } = require(path.join(src, "services/market/marketDaemonClient"));
  const proxy = require(path.join(src, "services/market/marketProxyService"));
  const original = marketDaemonClient.call;
  const calls = [];
  marketDaemonClient.call = async (method, request) => {
    calls.push(method);
    if (method === "GetOrders") {
      return { buys: [{ order_id: "9001", source: "seed", seed_source: "phantom", price: 10, vol_remaining: 50, min_volume: 1,
        station_id: 60000004, range: -1 }], sells: [] };
    }
    throw new Error(`unexpected daemon call ${method}`);
  };
  const reserved = [];
  const refusing = { ledger: { reserve(args) { reserved.push(args); return { token: null, allowedQuantity: 0, refusal: "player_cap" }; } },
    scheduler: { noteSale() { throw new Error("no sale happened"); } }, policy: {} };
  const ask = () => proxy.__testHooks.matchBuyOrdersForSeller({
    session: null, sellerCharacterID: 140000001, regionID: 10000033, stationID: 60000004, solarSystemID: 30002780,
    typeID: 34, minimumPrice: 1, requestedQuantity: 10, sourceItemID: 1 });
  try {
    saleHook.setActive(refusing);
    let result = await ask();
    assert.equal(reserved.length, 1, "the loop reached the phantom hook");
    assert.deepEqual({ characterID: reserved[0].characterID, stationID: reserved[0].stationID, typeID: reserved[0].typeID,
      price: reserved[0].price, quantity: reserved[0].quantity },
    { characterID: 140000001, stationID: 60000004, typeID: 34, price: 10, quantity: 10 });
    assert.equal(result.soldQuantity, 0);
    assert.equal(result.remainingQuantity, 10);
    saleHook.setActive(null);
    result = await ask();
    assert.equal(result.soldQuantity, 0, "no running service: fails closed");
    assert.deepEqual(calls, ["GetOrders", "GetOrders"], "no FillOrder, nothing consumed");
  } finally {
    saleHook.setActive(null);
    marketDaemonClient.call = original;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});

test("Monitor block: stations/systems now, rows live, next 10 rolls, budgets, red flags, skipped count, kill switch", async () => {
  const svc = service({ enabled: true, pActive: { high: 1, low: 1, null: 1 } }, 30);
  await svc.scheduler.initialize(T0);
  for (let i = 0; i < 40; i += 1) await svc.scheduler.tick(T0 + HOUR + i * 5_000);
  const hold = svc.ledger.reserve({ characterID: 7, stationID: svc.state.listStations()[0].stationID, typeID: 1000, price: 10, quantity: 50, nowMs: T0 + HOUR });
  svc.ledger.settle(hold.token, hold.allowedQuantity, T0 + HOUR);
  const block = buildPhantomBlock({ scheduler: svc.scheduler, ledger: svc.ledger, state: svc.state, policy: svc.policy,
    universe: createUniverse(makeUniverse()), nowMs: T0 + HOUR + 300_000 });
  assert.equal(block.enabled, true);
  assert.equal(block.state, "running");
  assert.ok(block.activeStations > 0 && block.activeSystems > 0 && block.activeSystems <= block.activeStations);
  assert.ok(block.rowsLive > 0);
  assert.equal(block.nextRolls.length, 10);
  assert.ok(block.nextRolls.every((r, i, all) => i === 0 || all[i - 1].atMs <= r.atMs), "sorted by time");
  assert.ok(block.nextRolls.every((r) => Number.isInteger(r.stationID) && r.atMs > 0));
  assert.equal(block.budget.worldPaidIsk, 500);
  assert.equal(block.budget.worldCapIsk, 1e12);
  assert.ok(block.classBudget.high.budgetIsk > 0);
  assert.equal(typeof block.skippedUnpriced, "number");
  assert.equal(block.killSwitch.engaged, false);
  assert.ok(block.stats.rolls >= 30, "roll counter since start");
  assert.equal(block.stats.failures, 0);
  assert.equal(block.sizes.stationRecords, 30);
  assert.ok(block.sizes.dailyRowBytes > 50 && block.sizes.dailyRowBytes < 2_000, "the daily ledger row is small with one seller");
  assert.ok(block.sizes.metaRowBytes > 20);
  assert.equal(block.red.serviceStoppedWithRows, false);
  const off = buildPhantomBlock({ scheduler: svc.scheduler, ledger: svc.ledger, state: svc.state, policy: normalizePolicy({ enabled: false }),
    universe: createUniverse(makeUniverse()), nowMs: T0 + HOUR + 300_000, serviceRunning: false });
  assert.equal(off.red.serviceStoppedWithRows, true, "rows still live while the service is stopped is red");
});

test("scheduler waits for its start gate (economy state loaded) before any daemon call", async () => {
  const svc = service({ pActive: { high: 1, low: 1, null: 1 } });
  let open = false;
  const gated = createScheduler({ sleep: async () => {}, policy: svc.policy, state: svc.state, ledger: svc.ledger, daemon: svc.daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations: makeStations(5), hubStationIDs: new Set(), localRangeIDsFor: () => new Set(),
    startGate: () => open });
  await gated.initialize(T0);
  await gated.tick(T0 + DAY);
  assert.equal(svc.daemon.calls.length, 0);
  assert.equal(gated.status().state, "waiting");
  open = true;
  await gated.tick(T0 + DAY + 5_000);
  assert.ok(svc.daemon.callsOf("ReplaceSeedBuyOrders").length > 0);
});

test("a tick does bounded work: station scans are not repeated every tick", async () => {
  const svc = service({ pActive: { high: 1, low: 1, null: 1 } });
  const stations = makeStations(5210);
  const counted = createScheduler({ sleep: async () => {}, policy: svc.policy, state: svc.state, ledger: svc.ledger, daemon: svc.daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(), localRangeIDsFor: () => new Set() });
  await counted.initialize(T0);
  const before = counted.stats().rollsGenerated;
  for (let i = 0; i < 100; i += 1) await counted.tick(T0 - 1 - i);
  assert.equal(counted.stats().rollsGenerated, before, "idle ticks generate nothing");
  assert.equal(counted.stats().recordsVisited, 0, "idle ticks visit no station record");
  await counted.tick(T0 + 10 * 60_000 * 24);
  assert.ok(counted.stats().rollsGenerated - before <= svc.policy.maxRollsPerTick, "a due tick generates at most one batch");
});

test("config: every key has a safe default (feature off), flows through policyFromConfig, and is declared in the schema", () => {
  const defaults = policyFromConfig({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.worldDailyCapIsk, 10_000_000_000);
  const custom = policyFromConfig({ phantomBidsEnabled: true, phantomBidsWorldDailyCapIsk: 7e9, phantomBidsPlayerDailyCapIsk: 123456,
    phantomBidsStationBudgetHubIsk: 9e6, phantomBidsMaxRollsPerTick: 3, phantomBidsRareDailyCapIsk: 1e9, phantomBidsPlayerRareDailyCapIsk: 5e8,
    phantomBidsRareStationShare: 0.5, phantomBidsRowVolumeCapM3: 1234, phantomBidsValueCapMidIsk: 777,
    phantomBidsRangesPerStationMin: 8, phantomBidsRangesPerStationMax: 12,
    phantomBidsRareSalesPerStationCycle: 2, phantomBidsRareSalesPerPlayerDay: 3 });
  assert.equal(custom.rareSalesPerStationCycle, 2);
  assert.equal(custom.rareSalesPerPlayerDay, 3);
  assert.equal(defaults.rareSalesPerStationCycle, 1);
  assert.equal(defaults.rollSpacingMs, 250);
  assert.equal(policyFromConfig({ phantomBidsRollSpacingMs: 40 }).rollSpacingMs, 40);
  assert.equal(defaults.rareSalesPerPlayerDay, 1);
  assert.equal(custom.rareDailyCapIsk, 1e9);
  assert.equal(custom.playerRareDailyCapIsk, 5e8);
  assert.equal(custom.rareStationShare, 0.5);
  assert.equal(custom.rowVolumeCapM3, 1234);
  assert.equal(custom.valueCapIsk.mid, 777);
  assert.deepEqual([...custom.rangesPerStation], [8, 12]);
  assert.deepEqual([...defaults.rangesPerStation], [12, 20]);
  assert.equal(defaults.rareDailyCapIsk, 2_000_000_000);
  assert.equal(custom.enabled, true);
  assert.equal(custom.worldDailyCapIsk, 7e9);
  assert.equal(custom.playerDailyCapIsk, 123456);
  assert.equal(custom.stationBudgetIsk.hub, 9e6);
  assert.equal(custom.maxRollsPerTick, 3);
  assert.equal(policyFromConfig({ phantomBidsWorldDailyCapIsk: -5 }).worldDailyCapIsk, 10_000_000_000, "garbage falls back");
  const schemaText = require("fs").readFileSync(path.join(src, "config/schema/xeve.js"), "utf8");
  for (const key of ["phantomBidsEnabled", "phantomBidsWorldDailyCapIsk", "phantomBidsPlayerDailyCapIsk", "phantomBidsMaxRollsPerTick",
    "phantomBidsRareDailyCapIsk", "phantomBidsPlayerRareDailyCapIsk", "phantomBidsRareSalesPerStationCycle", "phantomBidsRareSalesPerPlayerDay", "phantomBidsRareStationShare",
    "phantomBidsRowVolumeCapM3", "phantomBidsValueCapMidIsk", "phantomBidsRangesPerStationMin", "phantomBidsRangesPerStationMax", "phantomBidsRollSpacingMs"]) {
    assert.ok(schemaText.includes(`key: "${key}"`), `${key} declared`);
  }
  assert.ok(schemaText.includes('envVar: "EVEJS_PHANTOM_BIDS"'));
});

test("service wiring: the phantomBidState table is owned, writable and survives a new adapter; build() assembles a working scheduler", async () => {
  const phantomServer = require(path.join(base, "server"));
  const adapter = phantomServer._testing.createTableAdapter();
  assert.deepEqual(adapter.read("meta"), {} , "an empty table reads as no rows");
  assert.equal(adapter.writeRow("meta", "main", { salt: "abc", worldHalted: false }).success, true);
  assert.equal(adapter.writeRow("stations", "60000001", { stationID: 60000001, cycleNo: 3 }).success, true);
  assert.equal(adapter.writeGroup("daily", { current: { dayKey: 5, worldPaid: 12 } }).success, true);
  const again = phantomServer._testing.createTableAdapter();
  assert.equal(again.read("meta").main.salt, "abc");
  assert.equal(again.read("stations")["60000001"].cycleNo, 3);
  assert.equal(again.read("daily").current.worldPaid, 12);
  assert.equal(again.removeRow("stations", "60000001"), true);
  assert.deepEqual(again.read("stations"), {});

  const daemon = makeDaemon();
  const built = phantomServer._testing.build({
    policy: normalizePolicy({ enabled: true, cohortStaggerMs: 1_000, pActive: { high: 1, low: 1, null: 1 } }), repo: makeMemoryRepo(), daemon,
    universe: createUniverse(makeUniverse()), stations: makeStations(6), hubStationIDs: new Set(), startGate: () => true });
  await built.scheduler.initialize(T0);
  await built.scheduler.tick(T0 + HOUR);
  assert.ok(daemon.callsOf("ReplaceSeedBuyOrders").length > 0, "a built service rolls stations through the injected daemon");
  assert.equal(phantomServer.enabled, true, "the loader always starts it where this process owns the table (the OFF check needs it)");
});
