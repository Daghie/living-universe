"use strict";

// Port 261126.2 F2c' (R31 29 Nov 01:51: conditions C1-C3): faction.advanceUsageClock (the ONE G1-B7/B8 head-of-line custody op) stages
// its fence behind the shipped b31 P3c boundedStage ('stock.faction'). Rows RED on 06aac1df2 (the op fences synchronously, takes no owed mark).
//   1 staged: with the worker holding an earlier batch the advance fences NO synchronous flush and leaves the owed mark
//   2 stacking: the next advance while the mark is owed is refused at start (retryable, nothing staged, clock unchanged)
//   3 C2: a staged advance lost by a restart + replay (twice) = one advance, no double count
//   4 C1 (4a/4b no world data, 4c world lane): refreshMineralPolicy on a refused/pending advance skips (previous policy, no throw) and retries next pulse; a real failure still throws
//   5 C3: writeExoticSource stays synchronous (class S) while a mark is owed
//   6 rollback: EVEJS_STOCK_CUSTODY_BOUNDED=0 keeps the synchronous path (no owed mark)
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const { isRefused } = require("../src/_secondary/persistencePending");

function fakeRepo(seed) {
  const rows = new Map(seed || []); let durable = new Map(rows), epoch = 0, busy = false;
  const stats = { syncFlushes: 0, asyncFlushes: 0 };
  const land = () => { durable = new Map(rows); epoch += 1; };
  return {
    stats, durableRows: () => new Map(durable),
    ensureTable: () => ({ success: true }),
    read: (_t, p) => rows.has(p) ? { success: true, data: structuredClone(rows.get(p)) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_t, p, v) => { rows.set(p, structuredClone(v)); return { success: true }; },
    remove: (_t, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { stats.syncFlushes += 1; land(); busy = false; return { success: true }; },
    getTableJournalEpoch: () => epoch, isDurableFenceQueueEnabled: () => true,
    flushTableAsync() { stats.asyncFlushes += 1; if (busy) return { success: true, blocked: true, flushed: false }; land(); return { success: true, flushed: true, handedOff: true }; },
    setBusy(v) { busy = v; },
  };
}
function build(seed) {
  const repo = fakeRepo(seed), clock = { now: 1000 };
  const ledger = createCorporationStockLedger({ repo, now: () => clock.now, logger: { info() {}, warn() {}, error() {} } });
  return { repo, ledger, clock, pool: ledger.factionResources };
}
const onlineMs = pool => pool.usageSnapshot().clock.onlineMs;

test("F2c' row 1: the advance stages its fence behind an in-flight batch - no synchronous flush, owed mark taken", () => {
  const { repo, ledger, pool } = build();
  pool.advanceUsageClock(1000); // first advance writes the clock row (nothing in flight)
  repo.setBusy(true);
  const before = repo.stats.syncFlushes;
  pool.advanceUsageClock(31_000);
  assert.equal(repo.stats.syncFlushes, before, "no synchronous fence while the worker holds a batch");
  assert.ok(ledger.stockOwedMark(), "the owed mark is taken");
  assert.equal(ledger.custodyCounters().staged >= 1, true);
  assert.equal(onlineMs(pool), 30_000, "the advance applied in the cache");
});

test("F2c' row 2: a second advance while the mark is owed is refused at start (retryable, nothing staged)", () => {
  const { repo, pool } = build();
  pool.advanceUsageClock(1000);
  repo.setBusy(true);
  pool.advanceUsageClock(31_000);
  let error;
  try { pool.advanceUsageClock(61_000); } catch (e) { error = e; }
  assert.ok(error, "refused");
  assert.equal(isRefused(error), true);
  assert.equal(error.pending, true);
  assert.equal(onlineMs(pool), 30_000, "nothing staged: the clock did not move");
});

test("F2c' row 3 (C2): a staged advance lost by a restart, replayed (twice) = one advance, no double count", () => {
  const a = build();
  a.pool.advanceUsageClock(1000);
  a.repo.setBusy(true);
  a.pool.advanceUsageClock(31_000);           // staged, never lands: the process dies here
  const lostCache = onlineMs(a.pool);
  const b = build(a.repo.durableRows());       // restart over what was durable
  assert.equal(onlineMs(b.pool), 0, "the staged advance is gone after the restart");
  b.pool.advanceUsageClock(31_000);            // replay
  const once = onlineMs(b.pool);
  b.pool.advanceUsageClock(31_000);            // replay again (same atMs)
  assert.equal(onlineMs(b.pool), once, "a repeated advance to the same time adds nothing");
  assert.equal(once <= lostCache, true, "never more than the one advance that was lost");
});

test("F2c' row 5 (C3): writeExoticSource stays synchronous (class S) - not routed through the owed mark", () => {
  const { repo, ledger, pool } = build();
  pool.advanceUsageClock(1000);
  repo.setBusy(true); // the worker holds an earlier batch: a handoff is pending, a class S op pays the synchronous fence
  const before = repo.stats.syncFlushes;
  pool.writeExoticSource("lane-1", { generation: 1, progress: 2 });
  assert.equal(repo.stats.syncFlushes, before + 1, "its fence is synchronous");
  assert.equal(ledger.stockOwedMark(), null, "no owed mark taken");
});

test("F2c' row 6: rollback EVEJS_STOCK_CUSTODY_BOUNDED=0 keeps the synchronous path", () => {
  const prior = process.env.EVEJS_STOCK_CUSTODY_BOUNDED;
  process.env.EVEJS_STOCK_CUSTODY_BOUNDED = "0";
  try {
    const { repo, ledger, pool } = build();
    pool.advanceUsageClock(1000);
    repo.setBusy(true);
    const before = repo.stats.syncFlushes;
    pool.advanceUsageClock(31_000);
    assert.equal(repo.stats.syncFlushes > before, true, "synchronous fence");
    assert.equal(ledger.stockOwedMark(), null);
  } finally { if (prior === undefined) delete process.env.EVEJS_STOCK_CUSTODY_BOUNDED; else process.env.EVEJS_STOCK_CUSTODY_BOUNDED = prior; }
});

// Row 4 (C1), no world data needed: the stage returns before anything reads the world when the advance is refused/pending.
function economyPort() {
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  state.mineralReservePolicy = { revision: -1, sentinel: "previous" };
  runtime._testing.setRuntimeStateForTest(state, 1_700_000_000_000);
  const port = runtime._testing.buildPulsePort();
  return { port, pool: port.getCorporationStockLedger().factionResources, previous: state.mineralReservePolicy };
}
// The stock ledger behind buildPulsePort is shared by every case in this file (and by the world-lane row 4c below): a stub left on
// pool.advanceUsageClock leaks into the next case (G1-B10 row 4c: FACTION_RESOURCE_WRITE_FAILED from 4b's stub). Each case restores it.
test("F2c' row 4a (C1): a refused/pending clock advance skips the refresh, keeps the previous policy, no throw", async () => {
  const { port, pool, previous } = economyPort();
  const real = pool.advanceUsageClock;
  try {
    const { refusedError } = require("../src/_secondary/persistencePending");
    pool.advanceUsageClock = () => { throw refusedError(); };
    const got = await port.refreshMineralPolicy({}, 1_700_000_600_000);
    assert.equal(got, previous, "refused: previous policy returned");
    pool.advanceUsageClock = () => { throw Object.assign(new Error("DURABLE_FLUSH_PENDING"), { pending: true, busy: true }); };
    assert.equal(await port.refreshMineralPolicy({}, 1_700_000_600_000), previous, "pending: skipped too");
  } finally { pool.advanceUsageClock = real; }
});
test("F2c' row 4b (C1): a real failure of the advance still throws (only pending/refused is skipped)", async () => {
  const { port, pool } = economyPort();
  const real = pool.advanceUsageClock;
  try {
    pool.advanceUsageClock = () => { throw new Error("FACTION_RESOURCE_WRITE_FAILED"); };
    await assert.rejects(() => port.refreshMineralPolicy({}, 1_700_000_600_000), /FACTION_RESOURCE_WRITE_FAILED/);
  } finally { pool.advanceUsageClock = real; }
});

// Row 4 (C1) needs the real runtime port (same fixture as mineralReserveWorld.test.js: reference data on drive1 only).
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
test("F2c' row 4c (C1, world lane): refreshMineralPolicy skips on a refused/pending advance and keeps the previous policy; a real failure still throws", { skip }, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  universe._testing.setRuntimeStateForTest(population, 1_700_000_000_000);
  const state = require(root + "livingEconomyState").buildDefaultState();
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  runtime._testing.setRuntimeStateForTest(state, 1_700_000_000_000);
  const port = runtime._testing.buildPulsePort();
  const pool = port.getCorporationStockLedger().factionResources;
  port.getCorporationStockLedger().factionAccess.configure(population);
  const policy = await port.refreshMineralPolicy(population, 1_700_000_000_000);
  assert.equal(policy.factions.length, 9);
  const real = pool.advanceUsageClock;
  try {
    pool.advanceUsageClock = () => { throw require("../src/_secondary/persistencePending").refusedError(); };
    const skipped = await port.refreshMineralPolicy(population, 1_700_000_000_000 + 10 * 60_000);
    assert.equal(skipped, policy, "refused: the previous policy is kept, no throw");
    pool.advanceUsageClock = () => { throw Object.assign(new Error("x"), { pending: true, busy: true }); };
    assert.equal(await port.refreshMineralPolicy(population, 1_700_000_000_000 + 10 * 60_000), policy, "pending: skipped too");
    pool.advanceUsageClock = () => { throw new Error("FACTION_RESOURCE_WRITE_FAILED"); };
    await assert.rejects(() => port.refreshMineralPolicy(population, 1_700_000_000_000 + 10 * 60_000), /FACTION_RESOURCE_WRITE_FAILED/);
  } finally { pool.advanceUsageClock = real; }
  assert.equal(await port.refreshMineralPolicy(population, 1_700_000_000_000 + 11 * 60_000) !== undefined, true, "retry next pulse works");
});
