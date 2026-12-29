"use strict";

// Port 261130.2 export misses (tools/xeve-port/export-check.js whole-tree row, 5 Dec):
//  * gameStore.isPersistenceOwnerFailure: stock 261130.2 defines and exports it; the LU
//    gameStore/index.js kept its own owner-lease code without it, so the stock call sites
//    (space runtime tick, dungeon ticker, durable scheduler worker) hit "is not a function"
//    on their catch paths: a lost lease became an uncaught TypeError instead of being fenced.
//  * structureAssetSafetyState.ensureWrapTableDurable: added by the P9b fence restore with
//    the scheduler calls, never exported, so every asset-safety wrap job threw a TypeError.
// Each row below calls the real call site and is red when the export is missing.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
// Capture the store's lease-loss handler before the store registers it: it is the
// production entry the persistence worker calls when this process loses its owner lease.
const persistenceWorker = require(path.join(src, "gameStore", "persistenceWorker"));
let ownerLost = null;
const registerOwnerError = persistenceWorker.onOwnerError;
persistenceWorker.onOwnerError = (callback) => {
  ownerLost = callback;
  return registerOwnerError(callback);
};
const store = require(path.join(src, "gameStore"));
persistenceWorker.onOwnerError = registerOwnerError;
const assetSafetyScheduler = require(path.join(src, "services", "structure", "structureAssetSafetyScheduler"));
const dungeonRuntime = require(path.join(src, "services", "dungeon", "dungeonRuntime"));

const MISSING_WRAP_ID = 987654321;

function fakeScheduler() {
  const calls = [];
  return {
    calls,
    schedule: async (job) => { calls.push(["schedule", job && job.jobID]); return { success: true }; },
    cancel: async (jobID) => { calls.push(["cancel", jobID]); return { success: true }; },
    list: async () => [],
  };
}

test.after(() => {
  dungeonRuntime.stopTicker();
  try { store._closeSqliteForTests(); } catch { /* already closed */ }
});

test("asset safety: a wrap job for a wrap that is gone reconciles as stale instead of throwing", async () => {
  const scheduler = fakeScheduler();
  assert.equal(assetSafetyScheduler.bindDurableScheduler(scheduler), true);
  try {
    const result = await assetSafetyScheduler.handleJob({
      type: assetSafetyScheduler.JOB_TYPE,
      jobID: `asset-safety:${MISSING_WRAP_ID}:notice:0`,
      payload: { assetWrapID: MISSING_WRAP_ID, phase: "notice", boundaryMs: 0 },
    });
    assert.deepEqual(result, { success: true, stale: true });
    assert.deepEqual(scheduler.calls, [], "nothing to schedule or cancel for a wrap that does not exist");
  } finally {
    assetSafetyScheduler.unbindDurableScheduler(scheduler);
  }
});

test("asset safety: queueing a wrap with a bound scheduler resolves (the durable-table fence runs first)", async () => {
  const scheduler = fakeScheduler();
  assert.equal(assetSafetyScheduler.bindDurableScheduler(scheduler), true);
  try {
    assert.equal(await assetSafetyScheduler.queueWrap(MISSING_WRAP_ID), null);
  } finally {
    assetSafetyScheduler.unbindDurableScheduler(scheduler);
  }
});

// The lease-loss error row 3 hands to the store; row 4 throws it from a dungeon tick.
let leaseLoss = null;

test("store: isPersistenceOwnerFailure is false before a lease loss and true only for the stored loss error", () => {
  assert.equal(typeof ownerLost, "function", "the store registered its lease-loss handler");
  const ordinary = new Error("ordinary tick failure");
  assert.equal(store.isPersistenceOwnerFailure(ordinary), false);
  leaseLoss = Object.assign(new Error("lease taken by a successor"), { code: "PERSISTENCE_OWNER_LEASE_LOST" });
  ownerLost(leaseLoss);
  assert.equal(store.isPersistenceOwnerFailure(leaseLoss), true);
  assert.equal(store.isPersistenceOwnerFailure(ordinary), false);
  assert.equal(store.isPersistenceOwnerFailure(null), false);
  // Only the first loss is kept.
  const later = new Error("second loss");
  ownerLost(later);
  assert.equal(store.isPersistenceOwnerFailure(later), false);
});

test("dungeon ticker: a lease-loss error from the tick stops the ticker instead of escaping the timer", async (t) => {
  // Normally row 3's loss; stored here when row 3 stopped early, so this row tests the call site on its own.
  if (!leaseLoss) {
    leaseLoss = Object.assign(new Error("lease taken by a successor"), { code: "PERSISTENCE_OWNER_LEASE_LOST" });
    ownerLost(leaseLoss);
  }
  // Stock 261223.2 starts no tick once the lease is lost (next row). This row is the tick that was
  // already running when the loss came: its write throws the loss, and nothing may escape the timer.
  t.mock.method(store, "isShutdownInProgress", () => false);
  const escaped = [];
  const onUncaught = (error) => { escaped.push(error); };
  process.prependListener("uncaughtException", onUncaught);
  let ticks = 0;
  try {
    dungeonRuntime.stopTicker();
    dungeonRuntime.startTicker({
      intervalMs: 250,
      systemIDsProvider: () => { ticks += 1; throw leaseLoss; },
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
  } finally {
    dungeonRuntime.stopTicker();
    process.removeListener("uncaughtException", onUncaught);
  }
  assert.deepEqual(escaped.map((e) => e && e.message), [], "nothing escaped the dungeon timer");
  assert.equal(ticks, 1, "the ticker stopped after the lease-loss tick");
});

test("dungeon ticker: after a lease loss no tick starts at all", async () => {
  if (!leaseLoss) {
    leaseLoss = Object.assign(new Error("lease taken by a successor"), { code: "PERSISTENCE_OWNER_LEASE_LOST" });
    ownerLost(leaseLoss);
  }
  let ticks = 0;
  try {
    dungeonRuntime.stopTicker();
    dungeonRuntime.startTicker({ intervalMs: 250, systemIDsProvider: () => { ticks += 1; return []; } });
    await new Promise((resolve) => setTimeout(resolve, 900));
  } finally {
    dungeonRuntime.stopTicker();
  }
  assert.equal(ticks, 0);
});
