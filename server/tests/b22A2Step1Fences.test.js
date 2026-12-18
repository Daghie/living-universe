"use strict";

// b22 A2 step 1 (#272/#361): tick-path fences stop reconciling on the game thread.
// FAST lane, no database. Spec tests 6 and 7 plus the helper's own contract.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { handoffFence, handoffOrSync } = require("../src/gameStore/durableHandoff");
const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");

// A repository whose worker can be "busy": a queued handoff then reports blocked
// and the journal epoch does not move until release().
function fakeRepo({ queue = true } = {}) {
  const rows = new Map();
  let epoch = 0, busy = false;
  const calls = { sync: 0, async: 0, queued: 0 };
  const repo = {
    calls,
    ensureTable: () => ({ success: true }),
    read: (table, p) => rows.has(p) ? { success: true, data: rows.get(p) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (table, p, value) => { rows.set(p, value); return { success: true }; },
    remove: (table, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { calls.sync += 1; epoch += 1; busy = false; return { success: true }; },
    setBusy(value) { busy = value; },
    release() { busy = false; epoch += 1; },
  };
  if (queue) {
    repo.getTableJournalEpoch = () => epoch;
    repo.isDurableFenceQueueEnabled = () => true;
    repo.flushTableAsync = (table, options = {}) => {
      calls.async += 1;
      if (options.queue === true) calls.queued += 1;
      if (busy) return { success: true, blocked: true, flushed: false };
      epoch += 1;
      return { success: true, flushed: true, handedOff: true };
    };
  }
  return repo;
}

test("handoffFence: durable when the journal takes the batch, pending when the worker is busy, never sync", () => {
  const repo = fakeRepo();
  assert.deepEqual(handoffFence(repo, "t"), { success: true, durable: true });
  repo.setBusy(true);
  const pending = handoffFence(repo, "t");
  assert.equal(pending.pending, true);
  assert.equal(pending.durable, false);
  assert.equal(repo.calls.sync, 0, "a busy worker is not waited for");
  repo.release();
  assert.equal(handoffFence(repo, "t").durable, true);
});

test("handoffFence keeps the synchronous fence for a repo without the queue API", () => {
  const repo = fakeRepo({ queue: false });
  assert.equal(handoffFence(repo, "t").durable, true);
  assert.equal(repo.calls.sync, 1);
});

test("handoffOrSync: idle worker skips the sync fence, busy worker keeps the old contract", () => {
  const repo = fakeRepo();
  assert.equal(handoffOrSync(repo, "t").durable, true);
  assert.equal(repo.calls.sync, 0);
  repo.setBusy(true);
  assert.equal(handoffOrSync(repo, "t").durable, true);
  assert.equal(repo.calls.sync, 1, "durable on return is preserved");
});

// ── capsuleer put (spec test 6) ─────────────────────────────────────────
const row = { id: "pilot-1", version: 1, phase: "home" };

test("capsuleer put with a retry-safe caller: idle worker, no sync fence on the tick", () => {
  const repo = fakeRepo();
  const storage = createRecoveryStorage(repo, require("../src/gameStore/durableHandoff"));
  storage.get("pilots", "warm"); repo.calls.sync = 0;   // step 2's one-time copy fences once
  assert.deepEqual(storage.put("pilots", "pilot-1", row, { pending: true }), row);
  assert.equal(repo.calls.sync, 0);
});

test("capsuleer put: busy worker throws the retryable save error and publishes nothing; the retry is idempotent", () => {
  const repo = fakeRepo();
  const storage = createRecoveryStorage(repo, require("../src/gameStore/durableHandoff"));
  storage.get("pilots", "warm"); repo.calls.sync = 0;   // first use copies the legacy rows (step 2) before the worker is "busy"
  repo.setBusy(true);
  assert.throws(() => storage.put("pilots", "pilot-1", row, { pending: true }), error =>
    error.message === "CAPSULEER_RECORD_FLUSH_FAILED" && error.pending === true);
  assert.equal(repo.calls.sync, 0, "no wait on the tick thread");
  repo.release();
  assert.deepEqual(storage.put("pilots", "pilot-1", row, { pending: true }), row);
  assert.deepEqual(storage.get("pilots", "pilot-1"), row, "same row, written once, no duplicate");
  assert.equal(repo.calls.sync, 0);
});

test("capsuleer put without the retry option keeps durable-on-return", () => {
  const repo = fakeRepo();
  const storage = createRecoveryStorage(repo, require("../src/gameStore/durableHandoff"));
  storage.get("pilots", "warm"); repo.calls.sync = 0;
  repo.setBusy(true);
  assert.deepEqual(storage.put("outcomes", "pilot-1", row), row);
  assert.equal(repo.calls.sync, 1);
});

// ── stock fence (spec test 7) ────────────────────────────────────────────
test("stock fence: idle worker needs no sync reconcile; a busy worker keeps durable-on-return", () => {
  const repo = fakeRepo();
  const ledger = createCorporationStockLedger({ repo, logger: { info() {}, warn() {}, error() {} } });
  ledger.fenceStock();
  assert.equal(repo.calls.sync, 0);
  repo.setBusy(true);
  ledger.fenceStock();
  assert.equal(repo.calls.sync, 1);
});

test("stock stageFences stays pending until the journal epoch moves; the effect waits for it", () => {
  const repo = fakeRepo();
  const ledger = createCorporationStockLedger({ repo, logger: { info() {}, warn() {}, error() {} } });
  repo.setBusy(true);
  let effects = 0;
  const { staged } = ledger.stageFences(() => { ledger.fenceStock(); return 1; });
  assert.equal(staged.pending, true);
  assert.equal(ledger.isStockStagedDurable(staged), false);
  if (ledger.isStockStagedDurable(staged)) effects += 1; // the market-RPC stub
  assert.equal(effects, 0);
  repo.release();
  assert.equal(ledger.isStockStagedDurable(staged), true);
});

// ── retirement checkpoint: no full rewrite after a failed fence ──────────
const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");

function retirementWith(store) {
  const marks = { fullRewrite: 0 };
  const noop = () => {};
  const runtime = createRetirementRuntime({
    getState: () => ({ retirements: {}, actors: {}, flights: {} }), setState: noop,
    markRetirementDirty: noop, markRetirementRemoved: noop, markFlightDirty: noop,
    markFullRewrite: () => { marks.fullRewrite += 1; }, markMetaDirty: noop,
    persistState: () => true, livingStateStore: store,
    log: { info() {}, warn() {}, error() {} },
    toPositiveInt: v => Math.max(0, Math.trunc(Number(v)) || 0),
  });
  return { runtime, marks };
}

test("retirement checkpoint: a failed (non-busy) flush no longer queues a whole-population rewrite", () => {
  const { runtime, marks } = retirementWith({ flushDurably: () => ({ success: false, errorMsg: "DISK" }) });
  assert.equal(runtime.persistStateDurably(1), false);
  assert.equal(marks.fullRewrite, 0, "the store keeps the failed rows dirty; no O(world) rewrite");
});

test("retirement checkpoint: success and busy never rewrite either", () => {
  for (const flushed of [{ success: true }, { success: false, busy: true }, { success: false, pending: true }]) {
    const { runtime, marks } = retirementWith({ flushDurably: () => flushed });
    runtime.persistStateDurably(1);
    assert.equal(marks.fullRewrite, 0);
  }
});

// Port 261108.1 (Perf G1 P3): stock's holdTableFlush refuses flushes with TABLE_FLUSH_HELD.
// Under an LU fence that is a wait, not a failure: pending while held, durable after release.
test("handoffFence: a held table answers pending (no failure), and durable once released", () => {
  for (const queue of [true, false]) {
    const repo = fakeRepo({ queue });
    let held = true;
    const sync = repo.flushTableSync;
    repo.flushTableSync = (...args) => held ? { success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false } : sync(...args);
    if (queue) {
      const async = repo.flushTableAsync;
      repo.flushTableAsync = (...args) => held
        ? { success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false, handedOff: false } : async(...args);
    }
    const pending = handoffFence(repo, "t");
    assert.equal(pending.success, true, `queue=${queue}`);
    assert.equal(pending.pending, true);
    assert.equal(pending.durable, false);
    const orSync = handoffOrSync(repo, "t");
    assert.equal(orSync.success, false);
    assert.equal(orSync.busy, true, "handoffOrSync reports the hold as retryable");
    held = false;
    assert.deepEqual(handoffFence(repo, "t"), { success: true, durable: true });
  }
});
