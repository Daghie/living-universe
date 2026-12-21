"use strict";

// The X-Eve kernel: the scheduler that takes an event in, turns it into work,
// and runs that work exactly once.
//
// `xEveState`, `xEveLedger`, `xEveObservation` and `xEveLoadGovernor` each have
// their own file; the 2,237-line runtime that stands on all four had none. It
// is fully injectable -- `stateStore`, `ledger`, `governor`, `clock`,
// `monotonicClock` and `options` all come from the constructor -- and
// `xEveState` ships `createMemoryRepository`, so everything below runs against
// a real state store with a Map underneath it. No SQLite, no world.
//
// The properties worth an oracle are the ones a duplicate or a crash would
// break silently:
//
//   * **Ingesting the same event twice is not two events.** The second call
//     replays; a *different* event claiming the same identity is refused.
//   * **A work order is scheduled once.** Re-scheduling the same order is a
//     replay, and re-scheduling a *different* order under that ID is a
//     conflict rather than an overwrite.
//   * **A handler that throws retries with a backoff and then dead-letters**,
//     rather than spinning or disappearing.
//   * **An async handler is refused outright**, because a promise the
//     scheduler cannot wait for is work whose outcome nobody knows.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  XEveRuntime,
  WORK_CLASS,
  WORK_STATUS,
} = require(path.join(repoRoot, "server/src/services/xEve/xEveRuntime"));
const {
  createStateStore,
  createMemoryRepository,
} = require(path.join(repoRoot, "server/src/services/xEve/xEveState"));

const T0 = 1_700_000_000_000;

// The space runtime's tick history, healthy. The governor starts every runtime
// in WARMING and only lets planning work through once it has seen a full
// sample window of ticks landing on time, so a test that wants an ordinary
// pass has to say what the ticks were doing -- passing them to `runDueWork` is
// the same seam the scheduler's own timer uses via `spaceRuntime`.
const HEALTHY_TICKS = Array.from({ length: 40 }, () => ({ actualIntervalMs: 100 }));

// A started runtime with the clock in the test's hand. The monotonic clock is
// separate so a case about the pass budget can burn budget without moving wall
// time, and every case stops the runtime so its unref'd timer does not outlive
// it.
function createRuntime(options = {}) {
  const stateStore = options.stateStore || createStateStore({ repo: createMemoryRepository() });
  let nowMs = T0;
  let monotonicMs = 0;
  const runtime = new XEveRuntime({
    stateStore,
    clock: () => nowMs,
    monotonicClock: () => monotonicMs,
    options: { enabled: true, ...options.options },
  });
  const calls = [];
  runtime.registerHandler(
    "test_handler",
    options.handler || ((context) => {
      calls.push(context.workOrder.workOrderID);
      return { success: true };
    }),
    { continuation: true, sliceBudgetMs: 1 },
  );
  const started = runtime.start();
  return {
    runtime,
    stateStore,
    calls,
    started,
    // One pass, with the tick history the governor needs to allow every work
    // class through.
    run(atMs, runOptions = {}) {
      return runtime.runDueWork(atMs, { tickSummaries: HEALTHY_TICKS, ...runOptions });
    },
    setNow(value) { nowMs = value; },
    advanceMonotonic(byMs) { monotonicMs += byMs; },
    stop() { runtime.stop(); },
  };
}

function workRequest(overrides = {}) {
  return {
    workOrderID: "work-1",
    workClass: WORK_CLASS.PLANNING,
    handlerType: "test_handler",
    dueAtMs: T0,
    payload: { hull: "Badger" },
    ...overrides,
  };
}

test("a runtime with a memory store starts, and stopping it flushes", () => {
  const harness = createRuntime();
  assert.equal(harness.started.success, true);
  const snapshot = harness.runtime.getSnapshot();
  assert.equal(snapshot.started, true);
  assert.equal(snapshot.scheduler.persistenceHealthy, true);
  assert.equal(harness.runtime.stop().success, true);
  assert.equal(harness.runtime.getSnapshot().started, false);
});

test("nothing is ingested before the runtime is ready", () => {
  const stateStore = createStateStore({ repo: createMemoryRepository() });
  const runtime = new XEveRuntime({ stateStore, clock: () => T0, options: { enabled: true } });
  assert.equal(
    runtime.ingestEvent({ source: "living-economy", sourceEventID: "e1" }).errorMsg,
    "X_EVE_RUNTIME_NOT_READY",
  );
});

test("an event is taken once and replayed thereafter", () => {
  const harness = createRuntime();
  const event = { source: "living-economy", sourceEventID: "hull-lost-1", payload: { hull: 1 } };

  const first = harness.runtime.ingestEvent(event, { nowMs: T0 });
  assert.equal(first.success, true);
  assert.equal(first.replayed, false);
  assert.equal(first.data.messageID, "living-economy:hull-lost-1");

  // The same event again is the same event -- the emitter retrying after a
  // timeout must not produce a second hull loss.
  const second = harness.runtime.ingestEvent(event, { nowMs: T0 + 1_000 });
  assert.equal(second.success, true);
  assert.equal(second.replayed, true);
  assert.equal(harness.runtime.getSnapshot().scheduler.metrics.duplicateEvents, 1);
  assert.equal(harness.runtime.getSnapshot().scheduler.metrics.receivedEvents, 1);
  harness.stop();
});

test("the same event id carrying different content is refused, not overwritten", () => {
  const harness = createRuntime();
  harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "hull-lost-1", payload: { hull: 1 } },
    { nowMs: T0 },
  );
  const conflicting = harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "hull-lost-1", payload: { hull: 999 } },
    { nowMs: T0 + 1_000 },
  );
  assert.equal(conflicting.success, false);
  assert.equal(conflicting.errorMsg, "X_EVE_EVENT_CONFLICT");
  assert.equal(harness.runtime.getSnapshot().scheduler.metrics.eventConflicts, 1);
  harness.stop();
});

test("one event identity cannot arrive under two message ids", () => {
  const harness = createRuntime();
  harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "hull-lost-1" },
    { nowMs: T0 },
  );
  const renamed = harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "hull-lost-1", messageID: "some-other-id" },
    { nowMs: T0 + 1_000 },
  );
  assert.equal(renamed.errorMsg, "X_EVE_EVENT_IDENTITY_CONFLICT");
  harness.stop();
});

test("a malformed event is rejected at the door", () => {
  const harness = createRuntime();
  // An event with no source is not refused -- it is attributed to the living
  // universe, which is the emitter almost every event actually has. A source
  // made entirely of punctuation is the one that has no name left after
  // normalization and is refused.
  assert.equal(
    harness.runtime.ingestEvent({ sourceEventID: "e1" }, { nowMs: T0 }).data.source,
    "living-universe",
  );
  assert.equal(
    harness.runtime.ingestEvent({ source: "///", sourceEventID: "e2" }, { nowMs: T0 }).errorMsg,
    "X_EVE_EVENT_SOURCE_INVALID",
  );
  assert.equal(
    harness.runtime.ingestEvent({ source: "living-economy" }, { nowMs: T0 }).errorMsg,
    "X_EVE_SOURCE_EVENT_ID_INVALID",
  );
  assert.equal(
    harness.runtime.ingestEvent(
      { source: "living-economy", sourceEventID: "e1", payload: "not an object" },
      { nowMs: T0 },
    ).errorMsg,
    "X_EVE_EVENT_PAYLOAD_INVALID",
  );
  harness.stop();
});

test("an oversized payload is refused rather than written", () => {
  const harness = createRuntime({ options: { maximumEventPayloadBytes: 1_024 } });
  const result = harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "e1", payload: { blob: "x".repeat(2_000) } },
    { nowMs: T0 },
  );
  assert.equal(result.errorMsg, "X_EVE_EVENT_PAYLOAD_TOO_LARGE");
  harness.stop();
});

test("scheduling work queues it, and scheduling it again is a replay", () => {
  const harness = createRuntime();
  const first = harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  assert.equal(first.success, true);
  assert.equal(first.replayed, false);
  assert.equal(first.data.status, WORK_STATUS.QUEUED);

  const again = harness.runtime.scheduleWork(workRequest(), { nowMs: T0 + 500 });
  assert.equal(again.replayed, true, "the caller retried; there is still one job");
  assert.equal(harness.runtime.getBacklogByClass()[WORK_CLASS.PLANNING], 1);
  harness.stop();
});

test("a different order under an existing id is a conflict", () => {
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  const conflicting = harness.runtime.scheduleWork(
    workRequest({ payload: { hull: "Iteron" } }),
    { nowMs: T0 },
  );
  assert.equal(conflicting.success, false);
  assert.equal(conflicting.errorMsg, "X_EVE_WORK_ORDER_CONFLICT");
  harness.stop();
});

test("work is refused for an unknown class, an unregistered handler, or a reserved id", () => {
  const harness = createRuntime();
  assert.equal(
    harness.runtime.scheduleWork(workRequest({ workClass: "whenever" })).errorMsg,
    "X_EVE_WORK_CLASS_INVALID",
  );
  assert.equal(
    harness.runtime.scheduleWork(workRequest({ handlerType: "nobody" })).errorMsg,
    "X_EVE_HANDLER_NOT_REGISTERED",
  );
  // `inbox:` and the observe_event handler belong to the kernel's own event
  // pipeline; a caller reaching into either would be scheduling against the
  // runtime's bookkeeping.
  assert.equal(
    harness.runtime.scheduleWork(workRequest({ workOrderID: "inbox:mine" })).errorMsg,
    "X_EVE_INTERNAL_ID_NAMESPACE_RESERVED",
  );
  assert.equal(
    harness.runtime.scheduleWork(workRequest({ handlerType: "observe_event" })).errorMsg,
    "X_EVE_INTERNAL_HANDLER_RESERVED",
  );
  harness.stop();
});

test("a due job runs its handler once and completes", () => {
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  const pass = harness.run(T0);
  assert.equal(pass.success, true);
  assert.deepEqual(harness.calls, ["work-1"]);
  assert.equal(harness.stateStore.getWorkOrder("work-1"), null, "a completed order leaves the queue");

  // A second pass has nothing to do -- the receipt is what makes the work
  // exactly-once rather than at-least-once.
  harness.run(T0 + 1_000);
  assert.deepEqual(harness.calls, ["work-1"]);
  harness.stop();
});

test("work scheduled for later is not run early", () => {
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest({ dueAtMs: T0 + 60_000 }), { nowMs: T0 });
  assert.equal(harness.run(T0).data.processedJobs, 0);
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.run(T0 + 60_000).data.processedJobs, 1);
  harness.stop();
});

test("scheduling completed work again replays the receipt instead of running it twice", () => {
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  harness.run(T0);

  const replayed = harness.runtime.scheduleWork(workRequest(), { nowMs: T0 + 5_000 });
  assert.equal(replayed.success, true);
  assert.equal(replayed.replayed, true);
  harness.run(T0 + 5_000);
  assert.deepEqual(harness.calls, ["work-1"], "still once");
  harness.stop();
});

test("a handler that throws is retried with a growing backoff", () => {
  let attempts = 0;
  const harness = createRuntime({
    handler: () => {
      attempts += 1;
      throw new Error("the market daemon was not answering");
    },
    options: { retryBaseDelayMs: 5_000, maxRetryAttempts: 3 },
  });
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });

  harness.run(T0);
  assert.equal(attempts, 1);
  const retried = harness.stateStore.getWorkOrder("work-1");
  assert.equal(retried.status, WORK_STATUS.RETRY);
  assert.equal(retried.retryCount, 1);
  assert.equal(retried.dueAtMs, T0 + 5_000, "the first retry waits the base delay");

  // Not due yet: a failing handler must not be able to spin the scheduler.
  harness.run(T0 + 1_000);
  assert.equal(attempts, 1);

  harness.run(T0 + 5_000);
  assert.equal(attempts, 2);
  assert.equal(harness.stateStore.getWorkOrder("work-1").dueAtMs, T0 + 5_000 + 10_000);
  harness.stop();
});

test("work that keeps failing is dead-lettered rather than retried forever", () => {
  const harness = createRuntime({
    handler: () => { throw new Error("still broken"); },
    options: { retryBaseDelayMs: 1_000, maxRetryAttempts: 2 },
  });
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });

  harness.run(T0);
  harness.run(T0 + 1_000);
  const failed = harness.stateStore.getWorkOrder("work-1");
  assert.equal(failed.status, WORK_STATUS.FAILED);
  assert.equal(harness.runtime.getSnapshot().scheduler.metrics.deadLetterJobs, 1);
  harness.stop();
});

test("a handler returning a failure is a failure, not a completion", () => {
  const harness = createRuntime({
    handler: () => ({ success: false, errorMsg: "X_EVE_TEST_REFUSED" }),
    options: { retryBaseDelayMs: 1_000, maxRetryAttempts: 4 },
  });
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  harness.run(T0);
  const order = harness.stateStore.getWorkOrder("work-1");
  assert.equal(order.status, WORK_STATUS.RETRY);
  assert.equal(order.lastError, "X_EVE_TEST_REFUSED");
  harness.stop();
});

test("a handler that returns a promise is uncertain work and is never retried", () => {
  // The scheduler is synchronous by design: it cannot await, so a promise means
  // the effect may or may not have happened. Retrying that is how a payment
  // gets made twice.
  const harness = createRuntime({
    handler: () => Promise.resolve({ success: true }),
  });
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  harness.run(T0);
  const order = harness.stateStore.getWorkOrder("work-1");
  assert.equal(order.status, WORK_STATUS.QUARANTINED);
  assert.match(order.lastError, /X_EVE_ASYNC_HANDLER_UNCERTAIN/);
  harness.stop();
});

test("an async handler cannot even be registered", () => {
  const stateStore = createStateStore({ repo: createMemoryRepository() });
  const runtime = new XEveRuntime({ stateStore, clock: () => T0, options: { enabled: true } });
  assert.throws(
    () => runtime.registerHandler("async_thing", async () => ({ success: true }), {
      continuation: true, sliceBudgetMs: 1,
    }),
    /synchronous continuation/,
  );
  // ...and neither can one that will not say what slice of a tick it wants.
  assert.throws(
    () => runtime.registerHandler("no_contract", () => ({ success: true })),
    /slice budget/,
  );
  assert.throws(
    () => runtime.registerHandler("greedy", () => ({ success: true }), {
      continuation: true, sliceBudgetMs: 500,
    }),
    /exceeds/,
  );
});

test("handlers cannot be registered once the runtime is running", () => {
  const harness = createRuntime();
  assert.throws(
    () => harness.runtime.registerHandler("late", () => ({ success: true }), {
      continuation: true, sliceBudgetMs: 1,
    }),
    /X_EVE_HANDLER_REGISTRATION_CLOSED/,
  );
  harness.stop();
});

test("a pass runs at most the jobs it is allowed", () => {
  const harness = createRuntime({ options: { maxJobsPerPass: 2 } });
  for (let index = 0; index < 5; index += 1) {
    harness.runtime.scheduleWork(workRequest({ workOrderID: `work-${index}` }), { nowMs: T0 });
  }
  const pass = harness.run(T0);
  assert.equal(pass.data.processedJobs, 2);
  assert.equal(harness.calls.length, 2);
  // `deferredJobs` counts work that was due but blocked -- by its class or by a
  // handler backoff -- not work the pass simply did not reach. What is left
  // over shows up in the backlog instead.
  assert.equal(pass.data.deferredJobs, 0);
  assert.equal(harness.runtime.getBacklogByClass()[WORK_CLASS.PLANNING], 3);
  harness.stop();
});

test("an ingested event becomes internal work that observes it", () => {
  // The inbox half: ingest writes a message and schedules the kernel's own
  // observe_event work against it, which is what turns a received event into
  // an observed one.
  const harness = createRuntime();
  harness.runtime.ingestEvent(
    { source: "living-economy", sourceEventID: "hull-lost-1", payload: { hull: 1 } },
    { nowMs: T0 },
  );
  assert.equal(harness.runtime.getBacklogByClass()[WORK_CLASS.MAINTENANCE], 1);

  harness.run(T0);
  assert.equal(
    harness.stateStore.getInboxMessage("living-economy:hull-lost-1"),
    null,
    "the message is consumed once it has been observed",
  );
  assert.equal(harness.runtime.getSnapshot().observation.observedEvents, 1);
  harness.stop();
});

test("a restart rebuilds the queues from what was persisted", () => {
  const repo = createMemoryRepository();
  const first = createRuntime({ stateStore: createStateStore({ repo }) });
  first.runtime.scheduleWork(workRequest({ dueAtMs: T0 + 30_000 }), { nowMs: T0 });
  first.stop();

  // A second runtime over the same rows is what a server restart looks like.
  const second = createRuntime({ stateStore: createStateStore({ repo }) });
  assert.equal(second.runtime.getBacklogByClass()[WORK_CLASS.PLANNING], 1);
  second.run(T0 + 30_000);
  assert.deepEqual(second.calls, ["work-1"], "the work survived the restart and ran once");
  second.stop();
});

test("a snapshot says enough to tell whether the kernel is healthy", () => {
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest(), { nowMs: T0 });
  harness.run(T0);
  const snapshot = harness.runtime.getSnapshot();
  assert.equal(snapshot.started, true);
  assert.equal(snapshot.scheduler.persistenceHealthy, true);
  assert.equal(snapshot.scheduler.metrics.completedJobs, 1);
  assert.equal(snapshot.scheduler.metrics.schedulerPasses, 1);
  assert.ok(snapshot.scheduler.backlogByClass);
  harness.stop();
});

test("until the tick history is known, only settlement and deadline work runs", () => {
  // The governor starts every runtime WARMING and holds planning and
  // maintenance back until it has a full window of ticks. It is the reason a
  // freshly started server does not spend its first seconds on background
  // work while the world is still loading.
  const harness = createRuntime();
  harness.runtime.scheduleWork(workRequest({ workOrderID: "planning-1" }), { nowMs: T0 });
  harness.runtime.scheduleWork(
    workRequest({ workOrderID: "settlement-1", workClass: WORK_CLASS.SETTLEMENT }),
    { nowMs: T0 },
  );

  const warming = harness.runtime.runDueWork(T0, { tickSummaries: [] });
  assert.equal(warming.data.mode, "warming");
  assert.deepEqual(harness.calls, ["settlement-1"]);

  // With the ticks landing on time, the planning job goes through.
  harness.run(T0 + 1_000);
  assert.deepEqual(harness.calls, ["settlement-1", "planning-1"]);
  harness.stop();
});

test("PF7 a runtime started without a tick source (forced/test start) still runs maintenance, not WARMING for ever", () => {
  // No spaceRuntime = no tick samples will ever exist; the inbox's maintenance orders must not wait for them.
  const harness = createRuntime();
  harness.runtime.scheduleWork(
    workRequest({ workOrderID: "maint-1", workClass: WORK_CLASS.MAINTENANCE }),
    { nowMs: T0 },
  );
  const pass = harness.runtime.runDueWork(T0 + 1_000);
  assert.notEqual(pass.data.mode, "warming", "no tick source is not a reason to warm up for ever");
  assert.deepEqual(harness.calls, ["maint-1"]);
  harness.stop();
});

test("PF7 a REAL tick source with no samples yet stays WARMING (a missing source is not hidden)", () => {
  const harness = createRuntime();
  harness.runtime.spaceRuntime = { getRecentRuntimeTickSummaries: () => [] };
  harness.runtime.scheduleWork(
    workRequest({ workOrderID: "maint-2", workClass: WORK_CLASS.MAINTENANCE }),
    { nowMs: T0 },
  );
  const pass = harness.runtime.runDueWork(T0 + 1_000);
  assert.equal(pass.data.mode, "warming", "a space runtime that has not ticked yet still warms up");
  assert.deepEqual(harness.calls, [], "maintenance waits for the tick history");
  harness.stop();
});

test("a stalled tick sheds every class, including settlement", () => {
  // Past the emergency threshold the kernel does nothing at all: a scheduler
  // pass competing with a 600 ms tick is what turns a slow world into an
  // unplayable one.
  const harness = createRuntime();
  harness.runtime.scheduleWork(
    workRequest({ workOrderID: "settlement-1", workClass: WORK_CLASS.SETTLEMENT }),
    { nowMs: T0 },
  );
  const shed = harness.runtime.runDueWork(T0, {
    tickSummaries: [...HEALTHY_TICKS, { actualIntervalMs: 900 }],
  });
  assert.equal(shed.data.mode, "unplayable");
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.runtime.getSnapshot().scheduler.metrics.shedPasses, 1);
  harness.stop();
});
