"use strict";

// W44/R39 Item 4 P1 (DESIGN-postboot-timing-20261201, R39 1 Dec 05:34): the two boot jobs that
// queued the multi-MB post-boot WAL burst are held to boot+120 s.
//
//   (a) the FIRST production-scheduler global-site reconcile (productionSchedulerRuntime.start()
//       used to call globalSiteOwner.reconcileDurableGlobalSites() inline);
//   (b) the wormhole lifecycle's FIRST pump (startLifecycleScheduler used to schedule it at 0 ms).
//
// Rows: nothing runs before the delay, and the work does run at the delay (non-vacuous).
// P1-c drives createProductionSchedulerRuntime(...).start() itself (fake owners + fake durable
// scheduler): P1-a alone stays green when start() calls the reconcile inline again, so the
// start()-level row is the one that bites on the deferral.
// RED on a63e325bf: (a) ran inline in start() and (b) armed the pump at 0 ms.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");

const config = require(path.join(__dirname, "../src/config"));
const schedulerModule = require(path.join(__dirname,
  "../src/services/scheduler/productionSchedulerRuntime"));
const wormholes = require(path.join(__dirname,
  "../src/services/exploration/wormholes/wormholeRuntime"));

test("P1-a: the boot global-site reconcile is held to boot+120 s, then runs once", async () => {
  assert.equal(schedulerModule.BOOT_GLOBAL_SITE_RECONCILE_DELAY_MS, 120_000,
    "the named constant is the accepted boot delay");
  const calls = [];
  const owner = {
    reconcileDurableGlobalSites() {
      calls.push(performance.now());
      return Promise.resolve({ scheduled: 1 });
    },
  };
  const startedAt = performance.now();
  const handle = schedulerModule._testing.deferFirstGlobalSiteReconcile(owner, 40);
  try {
    assert.ok(handle && typeof handle.unref === "function", "a pending deferral never holds the process open");
    await delay(15);
    assert.equal(calls.length, 0, "nothing runs before the delay");
    await delay(150);
    assert.equal(calls.length, 1, "the reconcile runs at the delay");
    assert.ok(calls[0] - startedAt >= 40, `ran at +${Math.round(calls[0] - startedAt)} ms`);
  } finally {
    clearTimeout(handle);
  }
});

// P1-a drives the deferral helper directly, so it cannot see a start() that calls the reconcile
// inline again. P1-c drives the real start(): with every owner and the durable scheduler faked,
// the global-site reconcile must NOT run during start() and must run once at the boot delay.
// Reverting start()'s deferFirstGlobalSiteReconcile call and its Promise.resolve placeholder to
// the inline globalSiteOwner.reconcileDurableGlobalSites() makes it RED.
function fakeOwner(methods = {}) {
  const derived = new Map();
  return new Proxy(methods, {
    get(target, property) {
      if (property === "then") return undefined;
      if (Object.prototype.hasOwnProperty.call(target, property)) return target[property];
      if (typeof property !== "string") return undefined;
      if (!derived.has(property)) derived.set(property, () => Promise.resolve({}));
      return derived.get(property);
    },
  });
}

test("P1-c: start() arms the boot global-site reconcile instead of calling it inline", async (t) => {
  const reconcileCalls = [];
  const globalSiteOwner = fakeOwner({
    reconcileDurableGlobalSites() {
      reconcileCalls.push(performance.now());
      return Promise.resolve({ scheduled: 0 });
    },
  });
  const inertOwner = fakeOwner();
  const scheduler = {
    register() { return () => {}; },
    async start() {},
    async shutdown() {},
  };
  const options = new Proxy({
    scheduler,
    bootGlobalSiteReconcileDelayMs: 40,
    globalSiteRuntime: globalSiteOwner,
    miningCargoCommits: { reconcile: () => ({ success: true }) },
    allianceAffiliationRuntime: { reconcile: () => ({ success: true }) },
  }, {
    get(target, property) {
      return property in target ? target[property] : inertOwner;
    },
  });
  const runtime = schedulerModule.createProductionSchedulerRuntime(options);
  t.after(() => runtime.shutdown());
  const startedAt = performance.now();
  const startResult = await runtime.start();
  assert.equal(startResult.globalSiteJobs, 0, "the boot pass reports the deferred placeholder");
  assert.equal(reconcileCalls.length, 0,
    "start() never calls reconcileDurableGlobalSites inline (RED when the defer is reverted)");
  await delay(150);
  assert.equal(reconcileCalls.length, 1, "the deferred reconcile runs once at the boot delay");
  assert.ok(reconcileCalls[0] - startedAt >= 40,
    `ran at +${Math.round(reconcileCalls[0] - startedAt)} ms`);
  await runtime.shutdown();
  assert.equal(runtime.getState(), "closed");
});

test("P1-b: the wormhole lifecycle's first pump is armed at boot+120 s, and fires at its delay", async (t) => {
  assert.equal(wormholes.WORMHOLE_BOOT_LIFECYCLE_PUMP_DELAY_MS, 120_000,
    "the named constant is the accepted boot delay");
  const previousEnabled = config.wormholesEnabled;
  const previousInterval = config.wormholeMaintenanceIntervalMs;
  t.after(() => {
    wormholes.stopLifecycleScheduler();
    config.wormholesEnabled = previousEnabled;
    config.wormholeMaintenanceIntervalMs = previousInterval;
  });
  wormholes.stopLifecycleScheduler();
  config.wormholesEnabled = true;
  config.wormholeMaintenanceIntervalMs = 60_000;
  assert.equal(wormholes.startLifecycleScheduler(), true);
  assert.equal(wormholes.getLifecycleSchedulerStatus().scheduledDelayMs, 120_000,
    "the first pump is armed at boot+120 s (RED on a63e325bf: 0 ms)");
  wormholes.stopLifecycleScheduler();
  // The same entry point with a short delay: nothing fires before it, the pump fires at it, and the
  // pump re-arms on its normal interval (the slice itself is inert here: this row is the schedule).
  assert.equal(wormholes.startLifecycleScheduler({ bootDelayMs: 30 }), true);
  config.wormholesEnabled = false;
  assert.equal(wormholes.getLifecycleSchedulerStatus().scheduledDelayMs, 30);
  await delay(250);
  assert.equal(wormholes.getLifecycleSchedulerStatus().scheduledDelayMs, 60_000,
    "the pump fired at its delay and re-armed at the maintenance interval");
});
