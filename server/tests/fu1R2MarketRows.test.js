"use strict";
require("./helpers/testEnv")({ persistenceDirect: true, budgetedDiffSliceBytes: 4096 });

// FU1 round 2 rows (1 Dec 2026), worker W67. Rows only: they pin the r39-r1 code in e49f79880 and must
// FAIL on c75d75a37, which has neither bootDefer.js nor livingCorporationStock in the budgeted diff set.
//
// R1: bootDefer.js arms on the first finite clock, defers until boot+10 min, and keeps the old
//     behaviour (run now) when the clock is not finite.
// R2: each call site does nothing on the first pulse or before boot+10 min, and runs at boot+10 min:
//     mainStationMove (run(nowMs)), nonMainStockMove (now() clock), sideSurplusFreight (nowMs).
// R3: livingCorporationStock's debounce diff runs on the sliced cursor (one slice bytes per turn, ONE
//     batch at cursor end, same rows as the one-shot diff); EVEJS_BUDGETED_DIFF=0 restores the one-shot.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const SRC = path.join(__dirname, "../src");
const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const ledger = require("../src/utils/mainThreadBlockLedger");

const BOOT = 10 * 60 * 1000;
const T0 = 1_000_000;

test("R1 bootDefer: the first finite call only arms; nothing before boot+10 min; work at and after it", () => {
  const { BOOT_DEFER_MS, createBootDefer } = require(path.join(SRC, "_secondary/factionMarkets/bootDefer"));
  assert.equal(BOOT_DEFER_MS, BOOT, "the deferral is 10 minutes");
  const defer = createBootDefer();
  assert.equal(defer(T0), true, "first finite call only arms");
  assert.equal(defer(T0 + 1), true, "1 ms after boot: still deferred");
  assert.equal(defer(T0 + BOOT - 1), true, "1 ms before boot+10 min: still deferred");
  assert.equal(defer(T0 + BOOT), false, "exactly boot+10 min: the work runs");
  assert.equal(defer(T0 + BOOT + 1), false, "after boot+10 min: the work keeps running");
});

test("R1 bootDefer: a non-finite clock keeps the old behaviour and does not arm", () => {
  const { createBootDefer } = require(path.join(SRC, "_secondary/factionMarkets/bootDefer"));
  for (const clock of [undefined, NaN, Infinity, -Infinity, "not-a-clock", {}]) {
    assert.equal(createBootDefer()(clock), false, `clock ${String(clock)} runs the work now`);
  }
  const defer = createBootDefer();
  assert.equal(defer(NaN), false, "a non-finite first call is not deferred");
  assert.equal(defer(T0), true, "the first finite clock after it still arms");
});

test("R2a mainStationMove: no plan and no daemon call on the first pulse or before boot+10 min", async () => {
  const { createMainStationMove } = require(path.join(SRC, "_secondary/factionMarkets/mainStationMove"));
  const calls = [], plans = [], logs = [];
  let stationReads = 0;
  const move = createMainStationMove({
    call: async (method, params) => { calls.push({ method, params }); return { moved: 3 }; },
    planMoves: (stations) => { plans.push(stations); return [{ fromStationID: 10, toStationID: 20 }]; },
    listStations: () => { stationReads += 1; return [10, 20]; },
    log: { info: line => logs.push(line), warn: line => logs.push(line), debug: () => {} },
  });
  assert.equal(await move.run(T0), null, "the first pulse only arms");
  assert.equal(await move.run(T0 + BOOT - 1), null, "still nothing 1 ms before boot+10 min");
  assert.deepEqual(calls, [], "no ConsolidateStations transaction before boot+10 min");
  assert.deepEqual(plans, [], "no move plan before boot+10 min");
  assert.equal(stationReads, 0, "the station list is not even read");
  assert.equal(move.isDone(), false, "nothing ended the move early");
  const answer = await move.run(T0 + BOOT);
  assert.deepEqual(calls.map(call => call.method), ["ConsolidateStations"]);
  assert.deepEqual(calls[0].params, { moves: [{ fromStationID: 10, toStationID: 20 }], dry_run: false });
  assert.deepEqual(answer, { moved: 3 });
  assert.equal(move.isDone(), true);
  assert.deepEqual(await move.run(T0 + BOOT + 1), { moved: 3 }, "done: no second transaction");
  assert.equal(calls.length, 1);
});

test("R2b nonMainStockMove: no cancel and no move on the first pass or before boot+10 min", async () => {
  const { createNonMainStockMove } = require(path.join(SRC, "_secondary/factionMarkets/nonMainStockMove"));
  const cancels = [], moves = [], logs = [];
  let clock = T0;
  const row = { tradeID: "t1", kind: "sell", corporationID: 500000, stationID: 10, typeID: 34,
    quantity: 50, remainingQuantity: 50, price: 5, status: "open", orderID: "7" };
  const state = { stationTrades: { t1: row } };
  const exchange = { list: () => [row], cancel: async (orderID) => { cancels.push(orderID); row.status = "cancelled"; } };
  const pool = { canMove: () => true, available: () => 50, moveStock: (request) => { moves.push(request); return { status: "committed" }; } };
  const sweep = createNonMainStockMove({ state, exchange, pool, employerOf: () => ({ factionID: 500002 }),
    isMainStation: () => false, mainStationIDOf: () => 20, save: async () => {}, log: { info: line => logs.push(line) },
    now: () => clock });
  const first = await sweep.run({});
  assert.equal(first.deferred, true, "the first pass only arms");
  assert.equal(first.attempted, 0, "no step was attempted");
  assert.equal(first.pending, 0);
  assert.equal(first.clean, false, "the sweep is not finished");
  clock += BOOT - 1;
  const before = await sweep.run({});
  assert.equal(before.deferred, true, "still deferred 1 ms before boot+10 min");
  assert.deepEqual(cancels, [], "no cancel through the exchange before boot+10 min");
  assert.deepEqual(moves, [], "no moveStock before boot+10 min");
  assert.deepEqual(logs, [], "no sweep summary line before the sweep ran");
  clock += 1;
  const after = await sweep.run({});
  assert.notEqual(after.deferred, true, "boot+10 min: the sweep runs");
  assert.deepEqual(cancels, ["7"], "the old ask is cancelled through the exchange");
  assert.equal(moves.length, 1, "the returned stock moves to the main station");
  assert.equal(moves[0].destinationStationID, 20);
  assert.equal(moves[0].items[0].quantity, 50);
  assert.equal(moves[0].nowMs, T0 + BOOT, "the pass uses the driven clock");
  assert.equal(row.oneStation.phase, "moved");
  assert.equal(after.attempted, 2, "cancel + move, no more");
  assert.equal(after.moved, 1);
});

test("R2c sideSurplusFreight: no offer and no offers line before boot+10 min, offers at boot+10 min", () => {
  const side = require(path.join(SRC, "_secondary/factionMarkets/sideSurplusFreight"));
  const markets = require(path.join(SRC, "_secondary/factionMarkets"));
  const owners = require(path.join(SRC, "space/npc/ambientTraffic/factionProductionOwners"));
  const eligibility = require(path.join(SRC, "_secondary/factionMarkets/eligibility"));
  const batchProtection = require(path.join(SRC, "_secondary/factoryBatchProtection"));
  const { fixture } = require("./helpers/factoryFreight");
  const logs = [];
  const f = fixture(1);
  f.catalog.isMineralGood = good => good.category === "mineral";
  f.catalog.getGood = typeID => ({ typeID, name: `fx-${typeID}`, category: "combat_module", priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });
  f.credit(10, 34, 100);
  const offers = (nowMs) => side.opportunities({ state: f.state, pool: f.pool, access: f.access, catalog: f.catalog,
    routePlanner: f.routePlanner, balances: f.pool.listBalances(), targets: new Map(), requirements: [], factoryBatches: [], earmarks: [],
    categories: ["finished"], employers: owners, mainStation: { isMainStation: id => id !== 10, mainStationIDOf: id => (id === 10 ? 20 : id) },
    isStationTransferSpec: () => false, classify: markets.classify, readyMineralStock: eligibility.readyMineralStock,
    createBatchProtection: batchProtection.createFactoryBatchProtection, reportFailure: (_stage, _item, error) => { throw error; },
    log: { info: line => logs.push(line) }, nowMs });
  assert.deepEqual(offers(T0), [], "the first pass only arms");
  assert.deepEqual(offers(T0 + BOOT - 1), [], "still nothing 1 ms before boot+10 min");
  assert.deepEqual(logs, [], "no offers line before boot+10 min");
  const after = offers(T0 + BOOT);
  assert.equal(after.length, 1, "the side-surplus offer appears at boot+10 min");
  assert.equal(after[0].sideSurplus, true);
  assert.equal(after[0].sourceStation.stationID, 10);
  assert.equal(after[0].destinationStation.stationID, 20);
  assert.equal(logs.length, 1, "one offers line once the real pass ran");
  assert.match(logs[0], /^\[MarketSideSurplus\] offers=1 /);
});

// ── R3: the sliced livingCorporationStock debounce diff ────────────────────────────────────────────
const TABLE = "livingCorporationStock";
const BUDGET = 4096;

async function settled() {
  await store.waitForTableFlush(TABLE);
  await delay(20);
}

function balanceRow(key, quantity) {
  return { factionID: 500002, corporationID: 500000, stationID: 60000000, typeID: 34, quantity,
    receipts: Array.from({ length: 24 }, (_, at) => ({ atMs: 1_800_000_000_000 + at, token: `${key}#${at}`, quantity: at })) };
}

async function seed(prefix, count) {
  store.ensureTable(TABLE);
  const keys = [];
  for (let i = 0; i < count; i += 1) {
    const key = `/factionBalancesByID/${prefix}-${i}`;
    assert.equal(store.write(TABLE, key, balanceRow(key, 1000 + i)).success, true, `seed ${key}`);
    keys.push(key);
  }
  assert.equal(store.flushTableSync(TABLE).success, true, "baseline flush");
  await settled();
  return keys;
}

function bump(keys, quantity) {
  for (const [i, key] of keys.entries()) {
    assert.equal(store.write(TABLE, key, balanceRow(key, quantity + i)).success, true, `bump ${key}`);
  }
}

function batchesFor(t) {
  const submit = t.mock.method(worker, "submitDirect");
  return () => submit.mock.calls.filter(call => call.arguments[1] === TABLE).map(call => ({
    upserts: new Map(call.arguments[2]), deletes: call.arguments[3],
  }));
}

function drain() {
  const slices = [];
  for (let i = 0; i < 1000; i += 1) {
    store._runFlushTimerForTests(TABLE);
    const state = store._diffCursorStateForTests(TABLE);
    slices.push(state);
    if (!state.active) return slices;
  }
  throw new Error("the livingCorporationStock diff cursor never closed");
}

test("R3a livingCorporationStock: one debounce turn serialises one slice and holds the rest", async (t) => {
  const keys = await seed("fu1r2-a", 16);
  const batches = batchesFor(t);
  bump(keys, 700);
  store._runFlushTimerForTests(TABLE);
  const first = store._diffCursorStateForTests(TABLE);
  assert.equal(first.active, true, "the first debounce turn opens a sliced cursor");
  assert.equal(batches().length, 0, "nothing is committed mid-cursor");
  assert.ok(first.lastSliceBytes <= BUDGET + first.maxRowBytes,
    `one turn: ${first.lastSliceBytes} B within ${BUDGET} B + one row (${first.maxRowBytes} B)`);
  const slices = drain();
  assert.ok(slices.length >= 3, `the whole diff takes several slices (${slices.length})`);
  for (const state of slices) {
    assert.ok(state.lastSliceBytes <= BUDGET + state.maxRowBytes,
      `every slice within budget (${state.lastSliceBytes} <= ${BUDGET} + ${state.maxRowBytes})`);
  }
  const done = slices[slices.length - 1];
  assert.equal(done.active, false);
  // markRowDirtyKeys records each written entity row and its group skeleton row (index.js:2825-2826).
  assert.equal(done.keysPlanned, keys.length + 1, "every written row is planned, plus the group skeleton row");
  assert.equal(done.totalRows, done.keysPlanned, "every planned row serialised exactly once");
  assert.ok(done.totalBytes > 16000, `the whole diff was serialised (${done.totalBytes} B)`);
  assert.equal(batches().length, 1, "one batch for the whole cursor");
  assert.equal(batches()[0].upserts.size, keys.length, "the batch carries every changed row");
  await settled();
  assert.equal(store._isTableDirtyForTests(TABLE), false);
});

test("R3b livingCorporationStock: the cursor commits ONE batch with the same rows as the one-shot diff", async (t) => {
  const keys = await seed("fu1r2-b", 6);
  const batches = batchesFor(t);
  bump(keys, 300);
  const slices = drain();
  const budgeted = slices[slices.length - 1];
  await settled();
  assert.equal(batches().length, 1, "the budgeted diff committed once");
  const [cursorBatch] = batches();
  process.env.EVEJS_BUDGETED_DIFF = "0";
  t.after(() => { delete process.env.EVEJS_BUDGETED_DIFF; });
  const partialBefore = store._flushStatsForTests.partial;
  ledger.takeTelemetryWindow();
  bump(keys, 500);
  store._runFlushTimerForTests(TABLE);
  const oneShotRows = ledger.takeTelemetryWindow().rows.find(row => row.table === TABLE);
  assert.ok(oneShotRows, "the one-shot diff reported its rows");
  assert.equal(store._flushStatsForTests.partial, partialBefore + 1, "the rollback runs the one-shot partial diff");
  await settled();
  assert.equal(batches().length, 2);
  const oneShotBatch = batches()[1];
  assert.deepEqual([...cursorBatch.upserts.keys()].sort(), [...oneShotBatch.upserts.keys()].sort(), "the same rows");
  assert.deepEqual(cursorBatch.deletes, oneShotBatch.deletes, "the same deletes");
  assert.equal(budgeted.totalRows, budgeted.keysPlanned, "every planned row serialised exactly once");
  assert.equal(budgeted.totalRows, oneShotRows.serializedRows, "the same rows serialised as the one-shot diff");
});

test("R3c livingCorporationStock: EVEJS_BUDGETED_DIFF=0 restores the one-shot diff", async (t) => {
  const keys = await seed("fu1r2-c", 4);
  const batches = batchesFor(t);
  bump(keys, 300);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true, "default: the sliced path");
  assert.equal(store.flushTableSync(TABLE).success, true, "the sync flush finishes the open cursor");
  await settled();
  assert.equal(batches().length, 1);
  process.env.EVEJS_BUDGETED_DIFF = "0";
  t.after(() => { delete process.env.EVEJS_BUDGETED_DIFF; });
  const partialBefore = store._flushStatsForTests.partial;
  bump(keys, 600);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false, "rollback: no cursor");
  assert.equal(store._flushStatsForTests.partial, partialBefore + 1, "rollback: the one-shot partial diff");
  await settled();
  assert.equal(batches().length, 2);
  assert.equal(batches()[1].upserts.size, keys.length, "one turn serialises every changed row");
});
