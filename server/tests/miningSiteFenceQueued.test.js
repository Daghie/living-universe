"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
const { createMiningSiteFence } = require("../src/_secondary/miningSiteFence");
const { startBusyFlush } = require("./helpers/busyFlush");
const { waitForSave } = require("./helpers/finishPending");

// #272: livingUniverse.miningSite.checkpoint reconciled the persistence worker's
// in-flight npcRuntimeState batch on the tick thread (985 ms at 15:07:05 and
// 2.2 s at 15:09:16 UTC in the bundle 14 log). The site fence is resumable --
// miningSiteContinuation retries it and the wing travels only after success --
// so it now waits for the save's acknowledgment instead.

function deferredFixture() {
  const calls = { sync: 0, queued: 0 };
  let resolve;
  const completion = new Promise(done => { resolve = done; });
  const fence = createMiningSiteFence({
    persist: () => (calls.sync++, true),
    persistQueued: () => (calls.queued++, { success: false, pending: true, completion }),
  });
  const wing = (id, materialized = false) => ({ flightID: id, materialized, miningSiteTransition: { atMs: 0 } });
  return { fence, calls, wing, resolve: () => resolve() };
}

test("a queued site fence waits for the acknowledgment without writing again", async () => {
  const f = deferredFixture();
  const wing = f.wing("w", true);
  assert.deepEqual(f.fence(1_000, wing), { deferred: true, retryAtMs: 2_000 }, "travel waits for the save");
  for (let at = 2_000; at < 12_000; at += 1_000) {
    assert.equal(f.fence(at, wing).deferred, true, "still unacknowledged: no travel");
  }
  assert.deepEqual(f.calls, { sync: 0, queued: 1 }, "one staged save, no synchronous reconcile, no re-dirtying retry");
  f.resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.fence(12_000, wing), true, "the acknowledged save releases the wing");
  assert.deepEqual(f.fence.queueWork, { queued: 1, waits: 10, late: 0 });
});

test("a change first asked while a queued save is pending needs a later fence", async () => {
  const f = deferredFixture();
  const early = f.wing("early", true), late = f.wing("late", true);
  assert.equal(f.fence(1_000, early).deferred, true);
  assert.equal(f.fence(1_500, late).deferred, true, "asked after the save was staged");
  f.resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.fence(2_000, early), true);
  assert.equal(f.fence(2_000, late).deferred, true, "its change is not in that save");
  assert.equal(f.calls.queued, 2, "so it stages its own");
});

test("an acknowledgment that never comes falls back to the synchronous fence", () => {
  const f = deferredFixture();
  const wing = f.wing("w", true);
  assert.equal(f.fence(1_000, wing).deferred, true);
  assert.equal(f.fence(30_999, wing).deferred, true);
  assert.equal(f.fence(31_000, wing), true, "the old synchronous fence settles it");
  assert.deepEqual(f.calls, { sync: 1, queued: 1 });
  assert.equal(f.fence.queueWork.late, 1);
});

test("a refused queued write covers nothing", () => {
  const fence = createMiningSiteFence({ persist: () => true, persistQueued: () => false });
  assert.equal(fence(1_000, { materialized: true, miningSiteTransition: {} }), false);
});

test("against the real store the site fence never reconciles the worker's batch on the tick", async t => {
  const state = store.buildDefaultState();
  const retirement = createRetirementRuntime({
    persistState: () => store.writeState(state, { fullRewrite: true }).success,
    livingStateStore: store, markFullRewrite() {},
    log: { warn: message => assert.fail(message) },
  });
  assert.equal(store.writeState(state, { fullRewrite: true }).success, true);
  startBusyFlush(database, "npcRuntimeState");
  const syncCalls = [];
  const original = database.flushTableSync;
  t.mock.method(database, "flushTableSync", function (table, ...rest) {
    syncCalls.push(table);
    return original.call(this, table, ...rest);
  });
  // The same composition livingUniverseRuntime wires into its site fence.
  const fence = createMiningSiteFence({
    persist: nowMs => retirement.persistStateDurably(nowMs),
    persistQueued: nowMs => {
      const before = store.getPendingFlush();
      if (retirement.persistStateDurably(nowMs, { queue: true })) return true;
      const pending = store.getPendingFlush();
      return pending && pending !== before && pending.pending === true && pending.completion ? pending : false;
    },
  });
  const wing = { flightID: "site-wing", materialized: true, miningSiteTransition: { atMs: 1 } };
  state.flights[wing.flightID] = { flightID: wing.flightID, miningSiteTransition: { atMs: 1 } };
  const first = fence(1_800_000_000_000, wing);
  assert.equal(first.deferred, true, "blocked behind the in-flight batch: the wing waits");
  assert.deepEqual(syncCalls, [], "no synchronous reconcile on the tick thread");
  await waitForSave("npcRuntimeState");
  assert.equal(fence(1_800_000_001_000, wing), true, "acknowledged: the wing may travel");
  assert.deepEqual(syncCalls, []);
  assert.deepEqual(store.readState().flights[wing.flightID].miningSiteTransition, { atMs: 1 },
    "the destination the wing travels to is durable");
});
