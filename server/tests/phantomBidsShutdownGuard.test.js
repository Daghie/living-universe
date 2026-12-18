"use strict";
require("./helpers/testEnv")();

// b25 (b24 R4 open point 5): at a clean stop one ERROR line came AFTER "shutdown flush complete":
// "[PhantomBids] tick failed: gameStore shutdown is in progress". A phantom-bid tick ran into the closing store.
// The guard: no tick and no market call starts once the store's shutdown has begun, a tick the shutdown cuts
// short is one INFO line (never ERROR), and what the market already took is recovered at the next start.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));

const T0 = 100 * DAY;
const SHUTDOWN = "gameStore shutdown is in progress"; // the store's own refusal (gameStore/index.js)

function captureLog() {
  const lines = { info: [], warn: [], err: [], debug: [] };
  return { lines, log: { info: (m) => lines.info.push(m), warn: (m) => lines.warn.push(m), err: (m) => lines.err.push(m), debug: (m) => lines.debug.push(m) } };
}

// The memory store, refusing every write once `closed.now` is set (as gameStore does after its shutdown flush).
function closingRepo(inner, closed) {
  const guard = (fn) => (...args) => {
    if (closed.now) throw new Error(SHUTDOWN);
    return fn(...args);
  };
  return { data: inner.data, read: inner.read, writeRow: guard(inner.writeRow), removeRow: guard(inner.removeRow), writeGroup: guard(inner.writeGroup) };
}

function build({ repo = makeMemoryRepo(), daemon = makeDaemon(), stationCount = 6, isClosing, log = captureLog().log } = {}) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, pActive: { high: 1, low: 1, null: 1 } });
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log,
    universe: createUniverse(makeUniverse()), stations: makeStations(stationCount), hubStationIDs: new Set(),
    localRangeIDsFor: () => new Set(), ...(isClosing ? { isClosing } : {}) });
  return { policy, state, ledger, daemon, scheduler, repo };
}

test("closing store: a tick starts no market call and writes nothing", async () => {
  const closed = { now: false };
  const inner = makeMemoryRepo();
  const { lines, log } = captureLog();
  const env = build({ repo: closingRepo(inner, closed), isClosing: () => closed.now, log });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  const callsBefore = env.daemon.calls.length;
  const before = JSON.stringify(inner.data);
  closed.now = true;
  const result = await env.scheduler.tick(T0 + 3 * HOUR); // every station is due
  assert.equal(env.daemon.calls.length, callsBefore, "no market call once the store is closing");
  assert.equal(JSON.stringify(inner.data), before, "no write");
  assert.equal(result.rolled, 0);
  assert.equal(result.closing, true);
  assert.equal(env.scheduler.stats().failures, 0, "a stop is not a failure");
  assert.deepEqual([lines.warn, lines.err], [[], []], "no WARN or ERROR line");
});

test("closing store mid-tick: the roll in flight ends, no further market call starts, no WARN/ERROR from the scheduler", async () => {
  const closed = { now: false };
  const inner = makeMemoryRepo();
  const daemon = makeDaemon();
  const { lines, log } = captureLog();
  const env = build({ repo: closingRepo(inner, closed), daemon, isClosing: () => closed.now, log });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  // The shutdown begins while the first Replace is with the market (it answers; the store is closed by then).
  const call = daemon.call.bind(daemon);
  daemon.call = async (method, params) => {
    const answer = await call(method, params);
    if (method === "ReplaceSeedBuyOrders") closed.now = true;
    return answer;
  };
  let thrown = null;
  try { await env.scheduler.tick(T0 + 3 * HOUR); } catch (error) { thrown = error; }
  assert.equal(daemon.callsOf("ReplaceSeedBuyOrders").length, 1, "exactly the one call in flight; no second roll started");
  // The record save after the answered call is refused by the store: the tick ends there (the timer reports it, see below).
  assert.ok(!thrown || String(thrown.message).includes(SHUTDOWN), "only the store's own refusal: " + (thrown && thrown.message));
  assert.deepEqual([lines.warn, lines.err], [[], []], "no WARN or ERROR line from the scheduler");
  assert.equal(env.scheduler.stats().failures, 0);
});

test("nothing lost: after a stop mid-roll the next start reconciles; every record matches the market, no station twice", async () => {
  const closed = { now: false };
  const inner = makeMemoryRepo();
  const daemon = makeDaemon();
  const env = build({ repo: closingRepo(inner, closed), daemon, isClosing: () => closed.now });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  const call = daemon.call.bind(daemon);
  daemon.call = async (method, params) => {
    const answer = await call(method, params);
    if (method === "ReplaceSeedBuyOrders") closed.now = true;
    return answer;
  };
  try { await env.scheduler.tick(T0 + 3 * HOUR); } catch (error) { /* the refused save, as above */ }
  daemon.call = call;
  // Next start: a fresh process over the same store and the same market.
  const restarted = build({ repo: makeMemoryRepoOver(inner), daemon });
  const at = T0 + 3 * HOUR + 60_000;
  await restarted.scheduler.initialize(at);
  await restarted.scheduler.reconcile(at);
  for (let t = at; t <= at + HOUR; t += 5_000) await restarted.scheduler.tick(t);
  for (const record of restarted.state.listStations()) {
    const entry = daemon.rowsByStation.get(record.stationID);
    if (record.applied) {
      assert.ok(entry, `station ${record.stationID}: applied, so its rows are on the market`);
      assert.equal(entry.cycle_id, record.cycleId, `station ${record.stationID}: the market has the record's cycle`);
      assert.equal(entry.rows.length, record.rowCount);
    } else {
      assert.equal(entry, undefined, `station ${record.stationID}: not applied, so no rows`);
    }
    assert.ok(record.cycleNo >= 1, "every due station rolled after the restart");
  }
  assert.equal(restarted.scheduler.stats().failures, 0);
});

// A second view over the same memory data (the store a restarted process opens).
function makeMemoryRepoOver(inner) {
  return { data: inner.data, read: inner.read, writeRow: inner.writeRow, removeRow: inner.removeRow, writeGroup: inner.writeGroup };
}

test("switch-off proof: without the hook (default) the scheduler behaves as before (the guard is inert)", async () => {
  const env = build();
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  const result = await env.scheduler.tick(T0 + 3 * HOUR);
  assert.ok(result.rolled > 0, "rolls as before");
  assert.equal(result.closing, undefined);
  assert.equal(env.scheduler.stats().closingStops, 0);
});

// The timer tick (server.js runTick): the line the R4 run saw.
const phantomServer = require(path.join(base, "server"));
const logger = require("../src/utils/logger");

async function withLogger(fn) {
  const lines = { info: [], err: [], warn: [] };
  const saved = { info: logger.info, err: logger.err, warn: logger.warn };
  logger.info = (m) => lines.info.push(m);
  logger.err = (m) => lines.err.push(m);
  logger.warn = (m) => lines.warn.push(m);
  try { await fn(lines); } finally { Object.assign(logger, saved); phantomServer._test.setService(null); }
  return lines;
}

test("timer tick: a store already closing starts no tick at all", async () => {
  let ticks = 0;
  const lines = await withLogger(async () => {
    phantomServer._test.setService({ scheduler: { tick: async () => { ticks += 1; } } });
    await phantomServer._test.runTick(() => true);
  });
  assert.equal(ticks, 0);
  assert.deepEqual(lines.err, []);
});

test("timer tick: the store's refusal during a stop is one INFO line, never ERROR (R4: one ERROR after 'shutdown flush complete')", async () => {
  const closed = { now: false };
  const lines = await withLogger(async () => {
    phantomServer._test.setService({ scheduler: { tick: async () => { closed.now = true; throw new Error(SHUTDOWN); } } });
    await phantomServer._test.runTick(() => closed.now);
    closed.now = false;
    phantomServer._test.setService({ scheduler: { tick: async () => { closed.now = true; throw new Error(SHUTDOWN); } } });
    await phantomServer._test.runTick(() => closed.now);
  });
  assert.deepEqual(lines.err, [], "no ERROR line");
  assert.equal(lines.info.filter((m) => m.includes("[PhantomBids] tick stopped by the shutdown")).length, 1, "one INFO line per process");
});

test("timer tick: any other failure is still an ERROR line", async () => {
  const lines = await withLogger(async () => {
    phantomServer._test.setService({ scheduler: { tick: async () => { throw new Error("database is busy"); } } });
    await phantomServer._test.runTick(() => false);
  });
  assert.deepEqual(lines.err, ["[PhantomBids] tick failed: database is busy"]);
});
