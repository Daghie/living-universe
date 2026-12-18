"use strict";

// go1q 41 (4 Dec): the playtest world's xEve kernel never drained its inbox. Boot lines:
// 'Economic kernel ready: queued=1,156 -> 2,431 -> 14,149 -> 59,518 -> 131,305' in 3 days, and a
// 30-minute idle session left the count at 131,305 (zero observation passes). Every living-economy
// event becomes ONE maintenance-class 'observe_event' work order (xEveRuntime._ensureInboxWork), and
// the load governor admitted maintenance ONLY in healthy mode: constrained/overloaded admitted just
// settlement+deadline, shed/unplayable nothing. A tick p95 over 120/130 ms is permanent on a 10k
// world, so the observation queue only grew. A second gate: one failed state handoff latches
// persistenceHealthy=false, and nothing inside the runtime ever retried the recovery; the only
// caller was the event bridge, on the next publish, and the bridge pauses production while unhealthy.
//
// Rows: (1) sustained overload still observes due inbox work (RED on 34390aca8: nothing runs),
// (2) a health latch heals on a later scheduler pass (RED on 34390aca8: unhealthy forever),
// (3) healthy ticks observe the event (control, green on both), (4) an unplayable tick still sheds
// every class (brake pin, green on both).

require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  XEveRuntime,
} = require(path.join(repoRoot, "server/src/services/xEve/xEveRuntime"));
const {
  createStateStore,
  createMemoryRepository,
} = require(path.join(repoRoot, "server/src/services/xEve/xEveState"));

const T0 = 1_700_000_000_000;
const HEALTHY_TICKS = Array.from({ length: 40 }, () => ({ actualIntervalMs: 100 }));
// A 10k-pilot LU world: the space tick's own work and the save flushes keep the interval above
// the governor's 130 ms overload threshold without ever stalling past the emergency rungs.
const OVERLOADED_TICKS = Array.from({ length: 40 }, () => ({ actualIntervalMs: 150 }));

function createRuntime() {
  const stateStore = createStateStore({ repo: createMemoryRepository() });
  let nowMs = T0;
  const runtime = new XEveRuntime({
    stateStore,
    clock: () => nowMs,
    monotonicClock: () => 0,
    options: { enabled: true },
  });
  const started = runtime.start();
  assert.equal(started.success, true, "the harness runtime starts");
  return {
    runtime,
    stateStore,
    setNow(value) { nowMs = value; },
    stop() { runtime.stop(); },
  };
}

function ingestOne(runtime, eventID = "e1", nowMs = T0) {
  const result = runtime.ingestEvent({
    source: "living-economy",
    sourceEventID: eventID,
    eventType: "test",
    occurredAtMs: nowMs,
    payload: { eventID },
  }, { nowMs });
  assert.equal(result.success, true, `event ${eventID} is ingested`);
  return result;
}

const maintenanceBacklog = runtime => runtime.getBacklogByClass().maintenance || 0;

test("(1) sustained overload still observes due inbox work at the trickle rate", () => {
  const harness = createRuntime();
  ingestOne(harness.runtime);
  assert.equal(maintenanceBacklog(harness.runtime), 1, "one observation order is queued");

  const pass = harness.runtime.runDueWork(T0 + 1_000, { tickSummaries: OVERLOADED_TICKS });
  assert.equal(pass.success, true);
  assert.equal(pass.data.mode, "overloaded", "the governor still reports the pressure honestly");
  assert.equal(pass.data.completedJobs, 1, "the due observation completes under overload");
  assert.equal(maintenanceBacklog(harness.runtime), 0, "the maintenance queue drains");
  harness.stop();
});

test("(2) a latched persistence failure heals on a later scheduler pass", () => {
  const harness = createRuntime();
  ingestOne(harness.runtime);
  // One failed durable handoff is enough to latch the kernel unhealthy (the owner world's
  // FLUSH_ERROR/FLUSH_PENDING weather does this). The store is then healthy again.
  let failing = true;
  harness.stateStore.registerDurabilityPrerequisite("go1q41", () => (
    failing ? { success: false, errorMsg: "X_TEST_FLUSH_ERROR" } : { success: true }
  ));
  const handoff = harness.runtime.maintainPersistence(T0, { force: true });
  assert.equal(handoff.success, false, "the forced handoff fails");
  assert.equal(harness.runtime.getSnapshot().scheduler.persistenceHealthy, false, "the kernel latches");
  failing = false;

  const first = harness.runtime.runDueWork(T0 + 1_000, { tickSummaries: HEALTHY_TICKS });
  assert.equal(first.success, true, "the pass that heals the latch reports success");
  assert.equal(first.data.completedJobs, 1, "the queued observation runs after the recovery");
  assert.equal(harness.runtime.getSnapshot().scheduler.persistenceHealthy, true, "health is restored");
  assert.equal(maintenanceBacklog(harness.runtime), 0);
  harness.stop();
});

test("(2b) a failed recovery backs off instead of probing every pass", () => {
  const harness = createRuntime();
  ingestOne(harness.runtime);
  let flushes = 0;
  let failing = true;
  harness.stateStore.registerDurabilityPrerequisite("go1q41b", () => {
    flushes += 1;
    return failing ? { success: false, errorMsg: "X_TEST_FLUSH_ERROR" } : { success: true };
  });
  assert.equal(harness.runtime.maintainPersistence(T0, { force: true }).success, false, "the latch lands");
  const before = flushes;
  assert.equal(harness.runtime.runDueWork(T0 + 1_000, { tickSummaries: HEALTHY_TICKS }).success, false,
    "the first unhealthy pass probes and stays unhealthy");
  const afterFirst = flushes;
  assert.ok(afterFirst > before, "the first unhealthy pass probes the store");
  harness.runtime.runDueWork(T0 + 2_000, { tickSummaries: HEALTHY_TICKS });
  assert.equal(flushes, afterFirst, "a pass inside the recovery backoff does not probe again");
  failing = false;
  harness.stop();
});

test("(3) healthy ticks observe the event (control)", () => {
  const harness = createRuntime();
  ingestOne(harness.runtime);
  const pass = harness.runtime.runDueWork(T0 + 1_000, { tickSummaries: HEALTHY_TICKS });
  assert.equal(pass.success, true);
  assert.equal(pass.data.mode, "healthy");
  assert.equal(pass.data.completedJobs, 1);
  assert.equal(maintenanceBacklog(harness.runtime), 0);
  harness.stop();
});

test("(4) a latest stalled tick still sheds every class (brake pin)", () => {
  const harness = createRuntime();
  ingestOne(harness.runtime);
  const pass = harness.runtime.runDueWork(T0 + 1_000, {
    tickSummaries: [{ actualIntervalMs: 900 }],
  });
  assert.equal(pass.data.mode, "unplayable");
  assert.equal(pass.data.completedJobs, 0, "the emergency brake still stops observation work");
  assert.equal(maintenanceBacklog(harness.runtime), 1);
  harness.stop();
});
