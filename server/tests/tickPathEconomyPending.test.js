"use strict";
// Synthetic memory fixtures only. Production owners, no world/market DB inspection.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const A = "../src/space/npc/ambientTraffic/";
const pending = () => Object.assign(Error("FLUSH_PENDING"), { pending: true, busy: true, timedOut: true });
const held = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(e => e.specialty === "industry");

function economy(overrides = {}) {
  const base = require(A + "livingEconomyState"), warnings = [], calls = [];
  let blocked = true, writes = 0;
  const store = Object.create(base);
  store.writeState = () => { writes++; return { success: true }; };
  store.flushDurably = options => { calls.push(options); return blocked ? held : { success: true }; };
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore: store,
    isShutdownInProgress: () => false,
    ...overrides,
    log: { info() {}, debug() {}, warn: m => warnings.push(m), error: m => warnings.push(m) } });
  const state = base.buildDefaultState();
  runtime._testing.setRuntimeStateForTest(state, 1800000000000);
  return { runtime, store, state, calls, warnings, get writes() { return writes; }, release() { blocked = false; } };
}

test("R6: a clean durable retry re-fences its owed receipt, including after a non-durable save", () => {
  const f = economy(), save = f.runtime._testing.persistStateForTest;
  assert.equal(save({ force: true, durable: true }), false);
  const writes = f.writes;
  assert.equal(save(), true, "ordinary pulse save may run while a receipt is owed");
  assert.equal(save({ durable: true }), false, "clean is not durable while the fence is owed");
  assert.equal(f.calls.length, 2, "the unchanged receipt is re-fenced");
  assert.equal(f.writes, writes, "pending retries do not restage unchanged rows");
  assert.deepEqual(f.warnings, [], "pending is not STALLED");
  f.release();
  assert.equal(save({ durable: true }), true);
  assert.equal(f.calls.length, 3);
});

test("R6: re-fencing an owed checkpoint stages newly dirty source rows before acknowledging them", () => {
  const f = economy(), save = f.runtime._testing.persistStateForTest;
  assert.equal(save({ force: true, durable: true }), false);
  const writes = f.writes;
  const job = { jobID: "new-source", status: "prepared" };
  f.state.jobs[job.jobID] = job;
  f.runtime._testing.buildPulsePort().markEconomyFullRewrite();
  f.release();
  assert.equal(save({ durable: true, refence: true }), true);
  assert.equal(f.writes, writes + 1, "a later dirty intent must be staged before the fence");
});

test("M2/R3: checkpoint pending stays tagged, blocks pool operations and does not split a batch", async () => {
  const { checkpoint } = require(A + "livingFactionCheckpoint");
  const { createFactionEconomy } = require(A + "livingFactionEconomy");
  let blocked = true, fences = 0, moves = 0;
  const commit = () => checkpoint({ markRecord() {}, markMeta() {}, markClocks() {},
    persist() { fences++; if (blocked) throw pending(); return true; } }, {});
  const pool = { transaction: run => run(), credit() { moves++; return { success: true }; }, available: () => 10 };
  const port = createFactionEconomy({ ledger: { factionResources: pool, factionAccess: {} },
    commitFactionSource: commit });
  const entry = id => ({ corporationID: owner.corporationID, station: { stationID: 10 },
    good: { typeID: 34, priceAnchor: 2 }, deltaQuantity: 3, adjustmentID: id });
  assert.equal((await port.adjustStock(entry("single-output"))).pending, true);
  assert.equal(moves, 0); fences = 0;
  const rows = await port.adjustStocks([entry("output"), entry("procurement")]);
  assert.ok(rows.every(r => r.pending === true && r.retryable === true));
  assert.equal(fences, 1, "pending checkpoint is not retried once per entry");
  assert.equal(moves, 0);
  blocked = false;
  assert.ok((await port.adjustStocks([entry("output"), entry("procurement")])).every(r => r.success));
  assert.equal(moves, 2);
});

test("M2: distinct adjustment owners sharing a source row cannot adopt each other's pending checkpoint", async () => {
  const f = economy(), snapshots = [], write = f.store.writeState;
  f.store.writeState = (state, options) => { snapshots.push(structuredClone(state.stationTrades.shared)); return write(state, options); };
  f.state.stationTrades = { shared: { tradeID: "shared", status: "prepared-A" } };
  const port = f.runtime._testing.buildPulsePort();
  const sourceRecords = [{ collection: "stationTrades", id: "shared" }];
  assert.throws(() => port.commitFactionSource({ adjustmentID: "A", sourceRecords }), e => e.pending);
  f.state.stationTrades.shared.status = "prepared-B";
  assert.throws(() => port.commitFactionSource({ adjustmentID: "B", sourceRecords }), e => e.pending);
  assert.throws(() => port.commitFactionSource({ adjustmentID: "C", sourceRecords }), e => e.pending);
  assert.deepEqual(snapshots.map(row => row.status), ["prepared-A", "prepared-B", "prepared-B"]);
  let batch;
  const pool = { transaction: run => run(), credit: () => ({ success: true }) };
  const stock = require(A + "livingFactionEconomy").createFactionEconomy({ ledger: { factionResources: pool, factionAccess: {} },
    commitFactionSource(details) { batch = details; throw pending(); } });
  await stock.adjustStocks(["A", "B"].map(adjustmentID => ({ corporationID: owner.corporationID,
    station: { stationID: 10 }, good: { typeID: 34 }, deltaQuantity: 3, adjustmentID, sourceRecords })));
  assert.deepEqual(batch.adjustmentIDs, ["A", "B"], "a batch preserves the identities of all its source owners");
});

test("M2c: an owed owner checkpoints an unmarked source-record change before its dependent effect", () => {
  const f = economy(), snapshots = [], write = f.store.writeState;
  f.store.writeState = (state, options) => { snapshots.push(structuredClone(state.stationTrades.intent)); return write(state, options); };
  f.state.stationTrades = { intent: { tradeID: "intent", status: "placing" } };
  const intent = { adjustmentID: "same-owner", sourceRecords: [{ collection: "stationTrades", id: "intent" }] };
  const commit = f.runtime._testing.buildPulsePort().commitFactionSource;
  assert.throws(() => commit(intent), e => e.pending);
  f.state.stationTrades.intent.status = "open";
  f.release(); commit(intent);
  assert.equal(snapshots.at(-1).status, "open", "the acknowledged source must match memory even without a dirty mark");
});

test("M2c: a missing listed row is staged before acknowledging its owed checkpoint", () => {
  const f = economy();
  f.state.stationTrades = { intent: { tradeID: "intent", status: "placing" } };
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "intent" }] };
  const commit = f.runtime._testing.buildPulsePort().commitFactionSource;
  assert.throws(() => commit(intent), e => e.pending);
  delete f.state.stationTrades.intent;
  const writes = f.writes;
  f.release(); commit(intent);
  assert.equal(f.writes, writes + 1, "a missing source row is persisted rather than acknowledged from the old image");
});

test("M2c: a large listed row keeps an unchanged retry cheap and detects an unmarked edit", t => {
  const f = economy();
  f.state.stationTrades = { large: { tradeID: "large", status: "placing", detail: "x".repeat(16384) } };
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "large" }] };
  const commit = f.runtime._testing.buildPulsePort().commitFactionSource;
  assert.throws(() => commit(intent), e => e.pending);
  let maximumRetryMs = 0;
  for (let n = 0; n < 30; n++) {
    const began = performance.now();
    assert.throws(() => commit(intent), e => e.pending);
    maximumRetryMs = Math.max(maximumRetryMs, performance.now() - began);
  }
  assert.equal(f.writes, 1);
  f.state.stationTrades.large.detail = "y" + f.state.stationTrades.large.detail.slice(1);
  f.release(); commit(intent);
  assert.equal(f.writes, 2, "the compact fingerprint still detects a same-length edit");
  t.diagnostic(JSON.stringify({ row: "M2c-large-fingerprint", maximumRetryMs,
    listedRowBytes: Buffer.byteLength(JSON.stringify(f.state.stationTrades.large)), pendingWrites: 1 }));
});

test("M2c: pending checkpoint identities are bounded, default to five seconds on overflow, and release abandoned owners", t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const f = economy(), commit = f.runtime._testing.buildPulsePort().commitFactionSource;
  f.state.stationTrades = {};
  const intent = id => ({ adjustmentID: id, sourceRecords: [{ collection: "stationTrades", id }] });
  const offer = id => {
    f.state.stationTrades[id] ||= { tradeID: id, status: "prepared" };
    assert.throws(() => commit(intent(id)), e => e.pending);
  };
  for (let n = 0; n < 4096; n++) offer(String(n));
  offer("overflow"); offer("overflow");
  assert.equal(f.calls.at(-1).syncWaitMs, undefined);
  assert.equal(f.calls.at(-1).caller, "economy.source-overflow-438");
  assert.equal(f.warnings.filter(line => line.includes("pending checkpoint identity limit")).length, 1);
  now += 60000; offer("overflow");
  const overflowWarnings = f.warnings.filter(line => line.includes("pending checkpoint identity limit"));
  assert.equal(overflowWarnings.length, 2); assert.match(overflowWarnings[1], /count=3/);
  const writes = f.writes;
  offer("0");
  assert.equal(f.writes, writes, "overflow never evicts a live pending identity");
  const flush = f.store.flushDurably;
  f.store.flushDurably = () => { throw Error("SQLITE_IOERR"); };
  assert.throws(() => commit(intent("0")), /FACTION_SOURCE_CHECKPOINT_FAILED/);
  f.store.flushDurably = flush;
  offer("after-hard-failure");
  assert.equal(f.calls.at(-1).syncWaitMs, 250, "a real failure releases the pending owner");
  f.release(); commit(intent("after-hard-failure"));
  f.store.flushDurably = options => { f.calls.push(options); return held; };
  offer("after-success");
  assert.equal(f.calls.at(-1).syncWaitMs, 250, "success releases the pending owner");
  for (const [id, row] of Object.entries(f.state.stationTrades)) if (/^\d+$/.test(id)) row.status = "cancelled";
  offer("after-abandon");
  assert.equal(f.calls.at(-1).syncWaitMs, 250, "an abandoned source owner releases capacity without evicting a live owner");
});

function resources(seed) {
  const cache = new Map(seed ? structuredClone([...seed]) : []), fences = [];
  let blocked = false;
  const copy = v => v == null ? v : structuredClone(v);
  const options = { read: id => copy(cache.get(id)),
    write: (id, v) => { cache.set(id, copy(v)); return true; },
    remove: id => { cache.delete(id); return true; }, authorize: () => true, now: () => 100,
    flush: context => { fences.push(context); if (blocked) throw pending(); } };
  return { cache, fences, pool: require(A + "livingFactionResources").createFactionResources(options),
    block() { blocked = true; }, release() { blocked = false; } };
}
const request = { corporationID: owner.corporationID, stationID: 10, token: "credit", items: [{ typeID: 34, quantity: 10 }] };

test("M3a/R2: stock pending preserves the after-state; same-token replay returns committed items and receipt", () => {
  const f = resources();
  f.block();
  assert.throws(() => f.pool.credit(request), e => e.pending);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 10, "queued after-state is retained");
  f.release();
  const result = f.pool.credit(request);
  assert.equal(result.replayed, true);
  assert.equal(result.status, "credited");
  assert.deepEqual(result.items, request.items);
  assert.match(result.receiptID, /^LFR-/);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 10);
  assert.equal([...f.cache.keys()].filter(k => k.startsWith("/factionReceiptsByID/")).length, 1);
  assert.throws(() => f.pool.credit({ ...request, items: [{ typeID: 34, quantity: 11 }] }), /TOKEN_COLLISION/);
});

test("M3a: reserve/consume and returned settlement retain committed quantities on replay", () => {
  const f = resources(); f.pool.credit(request);
  const debit = { ...request, token: "bill", items: [{ typeID: 34, quantity: 2 }] };
  f.block();
  assert.throws(() => f.pool.transaction(() => { f.pool.reserve(debit); return f.pool.consume(debit); }), e => e.pending);
  f.release();
  const consumed = f.pool.transaction(() => { f.pool.reserve(debit); return f.pool.consume(debit); });
  assert.deepEqual(consumed.items, debit.items);
  assert.equal(consumed.status, "consumed");
  const fit = { ...request, token: "fit", actorID: "pilot", shipTypeID: 34, items: [{ typeID: 34, quantity: 1 }] };
  f.pool.reserve(fit); f.pool.issue(fit); f.block();
  assert.throws(() => f.pool.returnFit({ ...fit, operationID: "return" }), e => e.pending);
  f.release();
  const returned = f.pool.returnFit({ ...fit, operationID: "return" });
  assert.equal(returned.replayed, true);
  assert.equal(returned.status, "returned");
  assert.deepEqual(returned.items, fit.items);
  assert.equal(returned.receiptID, returned.receipt.receiptID);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 8);
});

test("M3b: a default caller after a short-wait pending pre-fences without inheriting syncWaitMs", () => {
  const f = resources(); f.block();
  assert.throws(() => f.pool.transaction(() => f.pool.credit(request), { syncWaitMs: 250, caller: "stock.transaction" }), e => e.pending);
  assert.equal(f.fences[0]?.syncWaitMs, 250);
  f.release();
  f.pool.credit(request);
  assert.equal(f.fences[1]?.syncWaitMs, undefined, "next caller controls the pre-fence context");
});

test("M3/R2: stock adjustment retries the same token after pending and credits the output once", async () => {
  const f = resources(); f.block();
  const port = require(A + "livingFactionEconomy").createFactionEconomy({
    ledger: { factionResources: f.pool, factionAccess: {} }, commitFactionSource() {} });
  const entry = { corporationID: owner.corporationID, station: { stationID: 10 },
    good: { typeID: 34 }, deltaQuantity: 3, adjustmentID: "one-output", nowMs: 100 };
  assert.equal((await port.adjustStock(entry)).pending, true);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 3);
  f.release();
  const replay = await port.adjustStock(entry);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 3, "retry must not credit a second output");
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.items, [{ typeID: 34, quantity: 3 }]);
});

test("M1: pending sell/purchase checkpoints retain the same intent without fees, refunds or failure records", async () => {
  const f = resources(); f.pool.credit(request);
  const state = { stationTrades: {}, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 } };
  const budget = require("../src/_secondary/factionMarkets/brokerBudget").createBrokerBudget({ state, nowMs: 100 });
  budget.dayFor(owner.factionID, state.funds.cashISK);
  let blocked = true, orders = 0, buys = 0, failures = 0;
  const adapters = { state, pool: f.pool,
    accountFor: () => state.funds, canUseStation: () => true, now: () => 100,
    checkpoint() { if (blocked) throw pending(); }, reportFailure() { failures++; },
    saleCosts: () => ({ broker: 2, tax: 0 }),
    market: async method => { if (method === "PlaceOrder") { orders++; return { order_id: "1" }; } return { state: "open", vol_remaining: 3 }; },
    purchase: async row => { buys++; return { price: row.price, quantity: row.quantity }; } };
  const create = require(A + "livingStationExchange").createStationExchange;
  const exchange = create(adapters);
  const noDelayControl = () => {
    const stateCopy = structuredClone(state), poolCopy = resources(f.cache);
    const exchangeCopy = create({ ...adapters, state: stateCopy, pool: poolCopy.pool, accountFor: () => stateCopy.funds,
      checkpoint() {}, reportFailure() { assert.fail("control failure"); },
      market: async method => method === "PlaceOrder" ? { order_id: "1" } : { state: "open", vol_remaining: 3 },
      purchase: async row => ({ price: row.price, quantity: row.quantity }) });
    return { state: stateCopy, cache: poolCopy.cache, exchange: exchangeCopy };
  };
  const input = { corporationID: owner.corporationID, stationID: 10, typeID: 34, quantity: 3, price: 2, protectedQuantity: 0 };
  await assert.rejects(exchange.sell(input, budget.onCreated(owner.factionID)), e => e.pending);
  const sale = Object.values(state.stationTrades)[0], id = sale.tradeID;
  assert.equal(state.funds.cashISK, 998);
  assert.equal(state.stationTradingLegacyBrokerDays[owner.factionID].spentISK, 2);
  const saleControl = noDelayControl(); await saleControl.exchange.recover();
  await exchange.recover();
  assert.equal(failures, 0);
  assert.equal(sale.status, "reserving"); assert.equal(sale.tradeID, id); assert.equal(orders, 0);
  blocked = false; await exchange.recover();
  assert.equal(orders, 1); assert.equal(sale.status, "open"); assert.equal(state.funds.cashISK, 998);
  assert.equal(state.stationTradingLegacyBrokerDays[owner.factionID].spentISK, 2);
  assert.deepEqual(state, saleControl.state); assert.deepEqual([...f.cache], [...saleControl.cache]);
  blocked = true;
  await assert.rejects(exchange.buy({ ...input, orderID: "9" }), e => e.pending);
  const purchase = Object.values(state.stationTrades).find(r => r.kind === "buy");
  assert.equal(purchase.status, "purchasing"); assert.equal(state.funds.escrowISK, 6);
  const buyControl = noDelayControl(); await buyControl.exchange.recover();
  await exchange.recover(); assert.equal(buys, 0); assert.equal(failures, 0);
  blocked = false; await exchange.recover();
  assert.equal(buys, 1); assert.equal(purchase.status, "settled"); assert.equal(state.funds.escrowISK, 0);
  assert.equal(require("../src/_secondary/factionMarkets/treasury").balance(state.funds).balanced, true);
  assert.deepEqual(state, buyControl.state); assert.deepEqual([...f.cache], [...buyControl.cache]);
});

test("M4/R3: pending source prerequisite stays closed and retries the same generation without recovery", () => {
  const config = require("../src/config"), bridge = require("../src/services/xEve/xEveEventBridge");
  const previous = config.xEveEnabled; config.xEveEnabled = true;
  let prerequisite, blocked = true, recoveries = 0;
  const runtime = { registerDurabilityPrerequisite(_id, cb) { prerequisite = cb; return { success: true }; },
    unregisterDurabilityPrerequisite: () => ({ success: true }),
    ingestEvent: () => ({ success: true }), maintainPersistence: () => ({ success: true }) };
  const module = { getDefaultRuntime: () => runtime, ingestEvent: (...args) => runtime.ingestEvent(...args),
    getSnapshot: () => ({ started: true, scheduler: { persistenceHealthy: true, lastDurableHandoffAtMs: Date.now(), metrics: {} } }),
    recoverPersistence() { recoveries++; return { success: true }; } };
  bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule(module);
  try {
    const event = { eventID: "LEE-00000001", kind: "test", occurredAtMs: 100 };
    bridge.publishLivingUniverseEvent(event, { sourceEpochMs: 100,
      sourceCheckpoint: () => blocked ? held : { success: true } });
    const target = bridge.getStatus({ refresh: false }).sourceGeneration;
    assert.equal(prerequisite().pending, true);
    const waiting = bridge.getStatus({ refresh: false });
    assert.equal(waiting.state, "closed"); assert.equal(waiting.requiresReconciliation, false);
    assert.equal(waiting.metrics.sourceCheckpointFailures, 0);
    assert.equal(waiting.sourceDurableGeneration, 0);
    blocked = false; assert.equal(prerequisite().success, true);
    assert.equal(bridge.getStatus({ refresh: false }).sourceDurableGeneration, target);
    assert.equal(recoveries, 0);
  } finally { config.xEveEnabled = previous; bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule(null); }
});

test("R1/R3: X-Eve busy handoff stays pending beyond the old stall bound without a false durable timestamp", t => {
  const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
  const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
  const state = { ...createStateStore({ repo: createMemoryRepository() }) };
  let blocked = true, now = 1800000000000;
  state.requestDurableHandoff = () => blocked ? held : { success: true };
  const runtime = new XEveRuntime({ stateStore: state, clock: () => now,
    options: { enabled: true, durabilityIntervalMs: 2000, schedulerIntervalMs: 1000 } });
  assert.equal(runtime.start().success, true); t.after(() => runtime.stop());
  const durable = runtime.lastDurableHandoffAtMs;
  for (let i = 1; i <= 5; i++) {
    now += 2000;
    assert.equal(runtime.maintainPersistence(now).pending, true);
    assert.equal(runtime.persistenceHealthy, true); assert.equal(runtime.lastDurableHandoffAtMs, durable);
  }
  blocked = false; now += 2000;
  assert.equal(runtime.maintainPersistence(now).success, true);
  assert.equal(runtime.lastDurableHandoffAtMs, now);
  state.requestDurableHandoff = () => { throw pending(); };
  assert.equal(runtime.maintainPersistence(now + 2000, { force: true }).pending, true);
  assert.equal(runtime.persistenceHealthy, true);
  state.requestDurableHandoff = () => { throw Error("SQLITE_IOERR"); };
  assert.equal(runtime.maintainPersistence(now + 4000, { force: true }).success, false);
  assert.equal(runtime.persistenceHealthy, false, "real handoff error retains the health failure");
});

test("R1 source: tick checkpoints queue without synchronous fallback; foreground admin still fences", t => {
  const store = require("../src/gameStore"), state = require(A + "livingEconomyState");
  let sync = 0;
  const options = [];
  t.mock.method(store, "flushTableAsync", (_table, value) => {
    options.push(value); return { success: true, blocked: true, pendingDirty: true };
  });
  t.mock.method(store, "flushTableSync", () => { sync++; return { success: true }; });
  assert.equal(state.flushSourceJournalDurably({ background: true }).pending, true);
  assert.equal(state.flushSourceJournalDurably({ background: false, tick: true }).pending, true);
  assert.equal(sync, 0);
  assert.ok(options.every(o => o?.queue === true && o.syncFallback === false));
  assert.equal(state.flushSourceJournalDurably({ background: false }).success, true);
  assert.equal(sync, 1, "explicit admin force keeps its old fence");
});

test("R3: addEvent retries its frozen event ID rather than appending a new source event", () => {
  let blocked = true, appends = 0;
  const ids = [];
  const bridge = { publishLivingUniverseEvent(event) {
    ids.push(event.eventID); return blocked ? held : { success: true }; },
    reportLivingEconomyDurabilityFailure() { assert.fail("pending must not open the durability circuit"); } };
  const f = economy({ config: { ...require("../src/config"), xEveEnabled: true }, xEveEventBridge: bridge });
  f.store.appendSourceEvent = () => { appends++; return { success: true }; };
  f.store.flushSourceJournalDurably = () => blocked ? held : { success: true };
  const add = f.runtime._testing.buildPulsePort().addEvent;
  assert.throws(() => add("output", { jobID: "factory" }, { quantity: 3 }, 100), e => e.pending);
  assert.throws(() => add("output", { jobID: "factory" }, { quantity: 3 }, 101), e => e.pending);
  blocked = false;
  assert.equal(add("output", { jobID: "factory" }, { quantity: 3 }, 102).eventID, "LEE-00000001");
  assert.deepEqual(ids, ["LEE-00000001", "LEE-00000001", "LEE-00000001"]);
  assert.equal(appends, 1); assert.equal(f.state.nextEventNumber, 2); assert.equal(f.state.events.length, 1);
});

test("P1: source retries keep job identity, release frozen entries, and leave unscoped events distinct", () => {
  let result = held;
  const calls = [];
  const f = economy({ config: { ...require("../src/config"), xEveEnabled: true },
    xEveEventBridge: { publishLivingUniverseEvent: () => result, reportLivingEconomyDurabilityFailure() {} } });
  f.store.appendSourceEvent = () => ({ success: true });
  f.store.flushSourceJournalDurably = options => { calls.push(options); return result; };
  const add = f.runtime._testing.buildPulsePort().addEvent;
  const offer = job => add("output", job, { quantity: 3 }, 100);
  // b26 #438 option B: a jobless event is held for the S1e sweep and returned, never thrown as pending.
  assert.equal(offer(null).eventID, "LEE-00000001");
  assert.equal(offer(null).eventID, "LEE-00000002");
  assert.deepEqual(f.state.events.map(e => e.eventID), ["LEE-00000001", "LEE-00000002"]);
  assert.throws(() => offer({ jobID: "factory" }), e => e.pending);
  result = { success: true };
  assert.equal(offer({ jobID: "factory" }).eventID, "LEE-00000003");
  assert.equal(offer({ jobID: "factory" }).eventID, "LEE-00000004", "success releases the frozen entry");
  result = held;
  assert.throws(() => offer({ jobID: "failure" }), e => e.pending);
  result = { success: false, errorMsg: "SQLITE_IOERR" };
  assert.throws(() => offer({ jobID: "failure" }), /X_EVE_SOURCE_JOURNAL_FLUSH_FAILED/);
  result = { success: true };
  assert.equal(offer({ jobID: "failure" }).eventID, "LEE-00000006", "a hard failure releases the entry");
  // #438: an owned job identity queues (pending, 250 ms bucket); b26 option B: a jobless event queues too (held, then
  // swept). Only the 4096-entry overflow keeps the 5 s foreground fence (next test).
  assert.ok(calls.every(o => o.syncWaitMs === undefined && o.tick !== true &&
    o.background === true && o.caller === "economy.source-addEvent"), JSON.stringify(calls));
});

test("P1: frozen source owners are bounded, overflow keeps five seconds, and the economy epoch resets them", t => {
  let appends = 0, result = held, now = 100;
  let maximumKeyChars = 0, maximumKeyBytes = 0;
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", (value, ...args) => {
    const answer = stringify(value, ...args);
    if (Array.isArray(value) && value.length === 4 && typeof value[0] === "number" && typeof value[2] === "string") {
      maximumKeyChars = Math.max(maximumKeyChars, answer.length);
      maximumKeyBytes = Math.max(maximumKeyBytes, Buffer.byteLength(answer));
    }
    return answer;
  });
  const calls = [];
  t.mock.method(Date, "now", () => now);
  const f = economy({ config: { ...require("../src/config"), xEveEnabled: true },
    xEveEventBridge: { publishLivingUniverseEvent: (_event, options) => options.sourceCheckpoint(), reportLivingEconomyDurabilityFailure() {} } });
  f.store.appendSourceEvent = () => { appends++; return { success: true }; };
  f.store.flushSourceJournalDurably = options => { calls.push(options); return result; };
  const add = f.runtime._testing.buildPulsePort().addEvent;
  for (let n = 0; n < 4096; n++) assert.throws(() => add("output", { jobID: String(n) }, {}, 100), e => e.pending);
  assert.equal(appends, 4096);
  assert.throws(() => add("output", { jobID: "overflow" }, {}, 100), e => e.pending);
  assert.throws(() => add("output", { jobID: "overflow" }, {}, 100), e => e.pending);
  assert.equal(appends, 4098, "overflow adds no frozen owner and keeps the old five-second behavior");
  assert.equal(f.warnings.length, 1, "overflow warning is limited to once per minute");
  assert.match(f.warnings[0], /count=1/);
  now += 60000;
  assert.throws(() => add("output", { jobID: "overflow" }, {}, 100), e => e.pending);
  assert.equal(f.warnings.length, 2); assert.match(f.warnings[1], /count=3/);
  assert.ok(calls.every(o => o.syncWaitMs === undefined &&
    (o.background === true && o.caller === "economy.source-addEvent" || o.background === false && o.caller.endsWith("-438"))));
  assert.ok(calls.filter(o => o.background === false).length >= 3, "overflow events keep the 5 s foreground fence");
  result = { success: true };
  assert.equal(add("output", { jobID: "0" }, {}, 100).eventID, "LEE-00000001", "overflow never evicts a live pending identity");
  assert.equal(appends, 4099);
  result = held;
  f.state.createdAtMs++;
  assert.throws(() => add("output", { jobID: "new-world" }, {}, 100), e => e.pending);
  assert.equal(appends, 4100, "a new epoch discards the prior owners");
  t.diagnostic(stringify({ row: "P1-key-length", maximumKeyChars, maximumKeyBytes,
    note: "synthetic pending-key sample, not a maximum for arbitrary event details" }));
});

test("P1e/#438: an owned producer checkpoint queues on the shared bucket (no 5 s wait)", () => {
  const calls = [];
  const f = economy({ config: { ...require("../src/config"), xEveEnabled: true },
    xEveEventBridge: { publishLivingUniverseEvent: (_event, options) => options.sourceCheckpoint(),
      reportLivingEconomyDurabilityFailure() {} } });
  f.store.appendSourceEvent = () => ({ success: true });
  f.store.flushSourceJournalDurably = options => { calls.push(options); return held; };
  assert.throws(() => f.runtime._testing.buildPulsePort().addEvent("output", { jobID: "factory" }, {}, 100), e => e.pending);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(o => o.background === true && o.caller === "economy.source-addEvent" && o.syncWaitMs === undefined));
});

test("M2 procurement: a pending prepared receipt has no stock or escrow effect; release settles once", async () => {
  const procurement = require(A + "livingEconomyProcurement");
  const { createProcurementSettlement } = require(A + "livingProcurementSettlement");
  const run = async delayed => {
    const state = { procurement: { corporations: { 1: { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 } },
      orders: { 7: { orderID: "7", corporationID: 1, stationID: 10, typeID: 34, price: 10,
        state: "open", remainingQuantity: 20, escrowISK: 200 } } },
      metrics: { procurementUnitsBought: 0, procurementIskSpent: 0, procurementPlayerUnitsBought: 0, procurementPlayerIskSpent: 0 } };
    const f = resources(); let blocked = delayed;
    const settlement = createProcurementSettlement({ state, procurement,
      checkpoint() { if (blocked) throw pending(); },
      creditStock: async (_order, receipt, id) => f.pool.credit({ ...request, token: id, items: [{ typeID: 34, quantity: receipt.quantity }] }) });
    const fill = { orderID: "7", quantity: 6, price: 10, sellerKind: "player", idempotencyKey: "fill:one", nowMs: 100 };
    if (delayed) {
      await assert.rejects(settlement.settle(fill), e => e.pending);
      assert.equal(f.pool.available(owner.factionID, 34, 10), 0);
      assert.equal(state.procurement.corporations[1].escrowISK, 200);
    }
    blocked = false;
    await settlement.settle(fill); await settlement.settle(fill);
    return { state, stock: [...f.cache] };
  };
  assert.deepEqual(await run(true), await run(false), "cash, escrow, metrics and per-token stock receipts exactly match control");
});

test("WAITING: pulse continuation retains prior stage outputs and does not repeat completed stages", async () => {
  const { createPulseRegistry } = require(A + "livingEconomyPulseRegistry");
  const registry = createPulseRegistry({ portKeys: [] });
  let first = 0, blocked = true, effects = 0;
  registry.register({ id: "before", order: 1, produces: ["intent"], run({ pass }) { first++; pass.set("intent", { token: "frozen" }); } });
  registry.register({ id: "source", order: 2, consumes: ["intent"], run({ pass }) {
    assert.equal(pass.get("intent").token, "frozen"); if (blocked) throw pending(); effects++;
  } });
  const state = {}, context = { state, runStage: (_id, fn) => fn(), port: {}, nowMs: 100 };
  await assert.rejects(registry.run(context), e => e.pending);
  await assert.rejects(registry.run(context), e => e.pending);
  assert.equal(first, 1); assert.equal(effects, 0); assert.deepEqual(state.stageFailures, undefined);
  blocked = false; assert.deepEqual(await registry.run(context), []);
  assert.equal(first, 1); assert.equal(effects, 1);
});

test("R1/R6 cost: thirty pending source passes re-fence once each without restaging rows", () => {
  const f = economy(), port = f.runtime._testing.buildPulsePort();
  f.state.stationTrades ||= {};
  f.state.stationTrades.frozen = { tradeID: "frozen", status: "purchasing" };
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "frozen" }] };
  const started = process.threadCpuUsage();
  let maximumRetryMs = 0;
  for (let pass = 0; pass < 30; pass++) {
    const began = performance.now();
    assert.throws(() => port.commitFactionSource(intent), e => e.pending);
    if (pass > 0) maximumRetryMs = Math.max(maximumRetryMs, performance.now() - began);
  }
  const cpu = process.threadCpuUsage(started);
  assert.equal(f.writes, 1); assert.equal(f.calls.length, 30); assert.deepEqual(f.warnings, []);
  f.release(); port.commitFactionSource(intent);
  assert.equal(f.writes, 1); assert.equal(f.calls.length, 31);
  console.log("PENDING_COST " + JSON.stringify({ passes: 30, writes: f.writes, fences: 30,
    mainCpuMs: (cpu.user + cpu.system) / 1000, maximumRetryMs,
    listedRowBytes: Buffer.byteLength(JSON.stringify(f.state.stationTrades.frozen)) }));
});

test("R3 owner lifetime: a new economy epoch never adopts the prior world's pending source key", () => {
  const { checkpoint } = require(A + "livingFactionCheckpoint");
  let marks = 0, blocked = true;
  const persist = () => { if (blocked) throw pending(); return true; };
  const owner = { persist, markRecord() { marks++; }, markMeta() {}, markClocks() {}, epoch: 1,
    readRecord: () => ({ tradeID: "reused-id", status: "prepared" }) };
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "reused-id" }] };
  assert.throws(() => checkpoint(owner, intent), e => e.pending);
  assert.equal(marks, 1);
  blocked = false; owner.epoch = 2;
  checkpoint(owner, intent);
  assert.equal(marks, 2, "a new world's intent must be staged before its own fence");
});

test("R4: a real IO failure on an owed fence retains diagnostics and fail-closed boolean", () => {
  const f = economy(), save = f.runtime._testing.persistStateForTest;
  assert.equal(save({ force: true, durable: true }), false);
  f.store.flushDurably = () => { throw Error("SQLITE_IOERR"); };
  assert.equal(save({ durable: true }), false);
  assert.ok(f.warnings.some(line => line.includes("SQLITE_IOERR")));
});

test("M4 integration: source-prerequisite pending flags survive the real store handoff", async t => {
  const store = require("../src/gameStore");
  const { createStateStore } = require("../src/services/xEve/xEveState");
  const { createTableRepository } = require("../src/gameStore/tableRepository");
  const state = createStateStore({ repo: createTableRepository("service:x-eve", { store }) });
  state.ensureInitialized(100);
  assert.equal(state.flushDurably().success, true);
  state.registerDurabilityPrerequisite("430b-pending-source", () => held);
  t.after(() => state.unregisterDurabilityPrerequisite("430b-pending-source"));
  state.saveReceipt({ operationID: "430b-source", recordedAtMs: 100, marker: "same-source" });
  const result = state.requestDurableHandoff({ queue: true });
  assert.equal(result.success, false); assert.equal(result.pending, true); assert.equal(result.busy, true);
  state.unregisterDurabilityPrerequisite("430b-pending-source");
  assert.equal(state.flushDurably().success, true);
  state.registerDurabilityPrerequisite("430b-pending-source", () => ({ success: false, errorMsg: "SQLITE_IOERR" }));
  state.saveReceipt({ operationID: "430b-real-error", recordedAtMs: 100 });
  const failed = state.requestDurableHandoff({ queue: true });
  assert.equal(failed.success, false); assert.notEqual(failed.pending, true);
  assert.equal(failed.errorMsg, "SQLITE_IOERR", "pendingDirty alone must not hide a real prerequisite failure");
});

test("M4 batch handoff: pending does not open a circuit or request recovery at backpressure", () => {
  const config = require("../src/config"), bridge = require("../src/services/xEve/xEveEventBridge");
  const previous = config.xEveEnabled; config.xEveEnabled = true;
  let blocked = true, recoveries = 0;
  const ingested = new Set(), now = Date.now();
  const runtime = { registerDurabilityPrerequisite: () => ({ success: true }), unregisterDurabilityPrerequisite: () => ({ success: true }),
    maintainPersistence: () => blocked ? held : { success: true },
    ingestEvent(request) { const old = ingested.has(request.sourceEventID); ingested.add(request.sourceEventID); return { success: true, replayed: old }; } };
  bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule({ getDefaultRuntime: () => runtime,
    ingestEvent: (...args) => runtime.ingestEvent(...args),
    getSnapshot: () => ({ started: true, scheduler: { persistenceHealthy: true, lastDurableHandoffAtMs: now, metrics: {} } }),
    recoverPersistence() { recoveries++; return { success: true }; } });
  try {
    let last;
    for (let n = 1; n <= bridge.EVENT_HANDOFF_BATCH_SIZE; n++) {
      last = { eventID: `LEE-${String(n).padStart(8, "0")}`, kind: "output", occurredAtMs: now };
      bridge.publishLivingUniverseEvent(last, { nowMs: now, sourceEpochMs: now, sourceCheckpoint: () => blocked ? held : { success: true } });
    }
    const snapshot = bridge.getStatus({ refresh: false });
    assert.equal(snapshot.state, "closed"); assert.equal(snapshot.requiresReconciliation, false);
    assert.equal(snapshot.metrics.handoffFailures, 0); assert.equal(recoveries, 0);
    blocked = false;
    assert.equal(bridge.publishLivingUniverseEvent(last, { nowMs: now + 60000, sourceEpochMs: now,
      sourceCheckpoint: () => ({ success: true }) }).success, true);
    assert.equal(ingested.size, bridge.EVENT_HANDOFF_BATCH_SIZE);
  } finally { config.xEveEnabled = previous; bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule(null); }
});
