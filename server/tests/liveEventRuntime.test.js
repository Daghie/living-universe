"use strict";

// The live-event scheduler: what runs an event through its phases, what stops
// it running two of them in one system, and what happens when a handler throws.
//
// `liveEventCatalog.test.js` and `liveEventState.test.js` cover the two things
// this sits on; the runtime between them had nothing. Its constructor takes
// every collaborator it uses -- `stateStore`, `catalog`, `options`, `clock` and
// `monotonicClock` -- so the whole file below runs against an in-memory store,
// a two-definition catalog and a clock the test moves by hand. No timer is ever
// started: `runDueWork(nowMs)` is what `start()`'s interval would have called,
// and calling it directly is the difference between a test that takes a
// millisecond and one that waits five seconds for a scheduler pass.

// `liveEventState` opens the game store at require time even though no case
// here uses it.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  PHASE,
  LiveEventRuntime,
  canTransition,
  createNoopHandler,
  normalizeRuntimeOptions,
} = require(path.join(repoRoot, "server/src/space/liveEvents/liveEventRuntime"));

const T0 = 1_700_000_000_000;

// The state store's whole contract, in a Map. Everything the runtime asks of
// the real one and nothing it does not.
function createMemoryStateStore() {
  const events = new Map();
  let nextEventID = 1;
  let initializedAtMs = 0;
  const archived = [];
  return {
    events,
    archived,
    failSaves: false,
    ensureInitialized(nowMs) {
      initializedAtMs = nowMs;
      return { success: true, data: { initializedAtMs } };
    },
    allocateEventID() {
      const eventID = `evt-${nextEventID}`;
      nextEventID += 1;
      return { success: true, data: { eventID } };
    },
    listEvents() {
      return [...events.values()].map((event) => ({ ...event }));
    },
    getEvent(eventID) {
      const event = events.get(String(eventID));
      return event ? { ...event } : null;
    },
    saveEvent(event) {
      if (this.failSaves) {
        return { success: false, errorMsg: "LIVE_EVENT_SAVE_FAILED" };
      }
      events.set(String(event.eventID), { ...event });
      return { success: true, data: { ...event } };
    },
    removeEvent(eventID) {
      return { success: events.delete(String(eventID)) };
    },
    archiveEvent(event) {
      archived.push(event.eventID);
      events.delete(String(event.eventID));
      return { success: true };
    },
  };
}

function createCatalog(definitions) {
  const byID = new Map(definitions.map((definition) => [definition.definitionID, definition]));
  return {
    getDefinition(definitionID) {
      const definition = byID.get(String(definitionID));
      return definition ? { ...definition } : null;
    },
    listDefinitions() {
      return [...byID.values()].map((definition) => ({ ...definition }));
    },
  };
}

function definition(overrides = {}) {
  return {
    definitionID: "test_event",
    eventType: "noop",
    revision: 1,
    enabled: true,
    securityBands: ["highsec"],
    discovery: { mode: "none" },
    ...overrides,
  };
}

// A runtime with the clock in the test's hand. `monotonicClock` is separate
// because the pass budget is measured against it, and a test that wants to
// exhaust the budget has to be able to move it without moving wall-clock time.
function createRuntime(options = {}) {
  const stateStore = options.stateStore || createMemoryStateStore();
  const catalog = options.catalog || createCatalog([definition()]);
  let nowMs = T0;
  let monotonicMs = 0;
  const runtime = new LiveEventRuntime({
    stateStore,
    catalog,
    clock: () => nowMs,
    monotonicClock: () => monotonicMs,
    options: {
      enabled: true,
      enableProducers: false,
      maxActiveGlobal: 2,
      maxActivePerSystem: 1,
      ...options.options,
    },
  });
  runtime.registerHandler("noop", options.handler || createNoopHandler());
  return {
    runtime,
    stateStore,
    catalog,
    setNow(value) { nowMs = value; },
    advanceMonotonic(byMs) { monotonicMs += byMs; },
  };
}

test("options are clamped to something a scheduler can actually run on", () => {
  const options = normalizeRuntimeOptions({
    schedulerIntervalMs: 10,
    schedulerBudgetMs: 0,
    maxJobsPerPass: 0,
    maxActiveGlobal: -4,
    maxActivePerSystem: 0,
    recoveryBaseDelayMs: 1,
    recoveryMaxDelayMs: 1,
    completedRetentionCount: -1,
  });
  // A 10 ms scheduler interval or a zero time budget is a live-lock, not a
  // configuration.
  assert.equal(options.schedulerIntervalMs, 250);
  assert.equal(options.schedulerBudgetMs, 0.1);
  // The count clamps read through `toPositiveInt`, so a zero or a negative is
  // not clamped to the minimum -- it is not a number this reader accepts at
  // all, and the default stands. Worth knowing before reading a `0` in a
  // config file as "off": for these three it means "whatever the default is".
  assert.equal(options.maxJobsPerPass, 8);
  assert.equal(options.maxActiveGlobal, 2);
  assert.equal(options.maxActivePerSystem, 1);
  assert.equal(options.recoveryBaseDelayMs, 1_000);
  assert.equal(options.recoveryMaxDelayMs, 5_000);
  assert.equal(options.completedRetentionCount, 100);
  // Off unless the operator said on, and producers on unless they said off.
  assert.equal(options.enabled, false);
  assert.equal(options.enableProducers, true);
});

test("the phase graph forbids going backwards, and completed is the end", () => {
  assert.equal(canTransition(PHASE.SCHEDULED, PHASE.DORMANT), true);
  assert.equal(canTransition(PHASE.ACTIVE, PHASE.RESOLVING), true);
  assert.equal(canTransition(PHASE.RESOLVING, PHASE.ACTIVE), false);
  assert.equal(canTransition(PHASE.COMPLETED, PHASE.DORMANT), false);
  // Staying put is always allowed: a handler that has nothing to do yet says
  // so by returning its own phase.
  assert.equal(canTransition(PHASE.ACTIVE, PHASE.ACTIVE), true);
  // Every phase can fall into recovery except the one that has finished.
  for (const phase of [PHASE.SCHEDULED, PHASE.DORMANT, PHASE.ACTIVE, PHASE.CLEANUP]) {
    assert.equal(canTransition(phase, PHASE.RECOVERY_PENDING), true, phase);
  }
});

test("scheduling an event stores it and queues it", () => {
  const { runtime, stateStore } = createRuntime();
  const result = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  assert.equal(result.success, true);
  assert.equal(result.data.phase, PHASE.SCHEDULED);
  assert.equal(result.data.systemID, 30_000_142);
  assert.equal(result.data.revision, 1);
  assert.equal(stateStore.events.size, 1);
  assert.equal(runtime.getSnapshot().queueSize, 1);
});

test("an unknown or disabled definition is refused, and force overrides disabled", () => {
  const { runtime } = createRuntime({
    catalog: createCatalog([definition({ definitionID: "off_event", enabled: false })]),
  });
  assert.equal(
    runtime.scheduleEvent("nothing_like_this", { nowMs: T0 }).errorMsg,
    "LIVE_EVENT_DEFINITION_NOT_FOUND",
  );
  assert.equal(
    runtime.scheduleEvent("off_event", { nowMs: T0 }).errorMsg,
    "LIVE_EVENT_DEFINITION_DISABLED",
  );
  assert.equal(runtime.scheduleEvent("off_event", { nowMs: T0, force: true }).success, true);
});

test("the caps are what stop an operator flooding a system", () => {
  const { runtime } = createRuntime({ options: { maxActiveGlobal: 2, maxActivePerSystem: 1 } });
  assert.equal(runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 }).success, true);
  assert.equal(
    runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 }).errorMsg,
    "LIVE_EVENT_SYSTEM_CAP_REACHED",
  );
  assert.equal(runtime.scheduleEvent("test_event", { systemID: 30_000_144, nowMs: T0 }).success, true);
  assert.equal(
    runtime.scheduleEvent("test_event", { systemID: 30_002_813, nowMs: T0 }).errorMsg,
    "LIVE_EVENT_GLOBAL_CAP_REACHED",
  );
  // The escape hatch an operator command uses when it means it.
  assert.equal(
    runtime.scheduleEvent("test_event", { systemID: 30_002_813, nowMs: T0, ignoreCaps: true }).success,
    true,
  );
});

test("a scheduler pass walks an event one phase at a time", () => {
  const { runtime, setNow } = createRuntime();
  const scheduled = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  const eventID = scheduled.data.eventID;

  setNow(T0);
  assert.equal(runtime.runDueWork(T0).data.processedJobs, 1);
  assert.equal(runtime.getSnapshot().events[0].phase, PHASE.DORMANT);

  // Nothing is due until the handler's own next-transition time arrives, which
  // is what stops one pass running an event to completion.
  assert.equal(runtime.runDueWork(T0 + 500).data.processedJobs, 0);
  assert.equal(runtime.runDueWork(T0 + 1_000).data.processedJobs, 1);
  assert.equal(runtime.getSnapshot().events[0].phase, PHASE.ACTIVE);
  assert.equal(runtime.getSnapshot().events[0].eventID, eventID);
});

test("an event run to the end is completed and leaves the queue", () => {
  const { runtime } = createRuntime();
  runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  let now = T0;
  for (let pass = 0; pass < 10; pass += 1) {
    runtime.runDueWork(now);
    now += 1_000;
  }
  const snapshot = runtime.getSnapshot();
  assert.equal(snapshot.events[0].phase, PHASE.COMPLETED);
  assert.equal(snapshot.queueSize, 0, "a finished event is not rescheduled forever");
  assert.equal(snapshot.metrics.completedEvents, 1);
});

test("a parked deadline stays queued but reports no finite wake-up across JSON", () => {
  const { runtime } = createRuntime();
  function checkDeadline(expected, size) {
    const pass = runtime.runDueWork(T0).data;
    assert.equal(pass.processedJobs, 0);
    assert.equal(pass.deferredJobs, 0);
    const reports = [pass, runtime.getSnapshot()];
    const deadlines = JSON.parse(JSON.stringify(reports)).map((row) => row.nextDueAtMs);
    assert.deepEqual(deadlines, [expected, expected]);
    for (const row of reports) assert.equal(row.queueSize, size);
  }

  checkDeadline(0, 0);
  runtime.queue.schedule("parked", Infinity);
  checkDeadline(0, 1);
  runtime.queue.schedule("later", T0 + 1_000);
  checkDeadline(T0 + 1_000, 2);
  runtime.queue.remove("later");
  checkDeadline(0, 1);
  assert.equal(runtime.queue.peek().dueAtMs, Infinity);
});

test("a pass stops at its job limit and at its time budget", () => {
  const { runtime, advanceMonotonic } = createRuntime({
    options: { maxJobsPerPass: 2, schedulerBudgetMs: 5, maxActiveGlobal: 10, maxActivePerSystem: 10 },
  });
  for (let index = 0; index < 5; index += 1) {
    runtime.scheduleEvent("test_event", { systemID: 30_000_142 + index, nowMs: T0 });
  }
  const limited = runtime.runDueWork(T0);
  assert.equal(limited.data.processedJobs, 2, "two jobs, then the pass yields");
  assert.equal(limited.data.deferredJobs, 1, "and it says a backlog remains");

  // The budget is measured against the monotonic clock, so a pass whose first
  // job took longer than the whole budget stops after it.
  const { runtime: slow, advanceMonotonic: burn } = createRuntime({
    options: { maxJobsPerPass: 100, schedulerBudgetMs: 5, maxActiveGlobal: 10, maxActivePerSystem: 10 },
    handler: {
      advance({ event, nowMs }) {
        burn(10);
        return { phase: PHASE.DORMANT, eventPhase: "dormant", nextTransitionAtMs: nowMs + 1_000 };
      },
    },
  });
  for (let index = 0; index < 5; index += 1) {
    slow.scheduleEvent("test_event", { systemID: 30_000_142 + index, nowMs: T0 });
  }
  assert.equal(slow.runDueWork(T0).data.processedJobs, 1);
  advanceMonotonic(0);
});

test("a handler that throws puts its event into recovery with a backoff", () => {
  const { runtime } = createRuntime({
    handler: {
      advance() {
        throw new Error("the belt was not there");
      },
    },
    options: { recoveryBaseDelayMs: 5_000, recoveryMaxDelayMs: 60_000 },
  });
  runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });

  runtime.runDueWork(T0);
  const first = runtime.getSnapshot().events[0];
  assert.equal(first.phase, PHASE.RECOVERY_PENDING);
  assert.equal(first.retryCount, 1);
  assert.equal(first.lastError, "the belt was not there");
  assert.equal(first.nextTransitionAtMs, T0 + 5_000, "the first retry waits the base delay");

  // The backoff doubles, so a permanently broken event stops costing a pass
  // every five seconds.
  runtime.runDueWork(T0 + 5_000);
  const second = runtime.getSnapshot().events[0];
  assert.equal(second.retryCount, 2);
  assert.equal(second.nextTransitionAtMs, T0 + 5_000 + 10_000);
});

test("the retry backoff stops at the operator's ceiling", () => {
  const { runtime } = createRuntime({
    handler: { advance() { throw new Error("still broken"); } },
    options: { recoveryBaseDelayMs: 5_000, recoveryMaxDelayMs: 30_000 },
  });
  runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  let now = T0;
  for (let pass = 0; pass < 8; pass += 1) {
    runtime.runDueWork(now);
    now = runtime.getSnapshot().events[0].nextTransitionAtMs;
  }
  const event = runtime.getSnapshot().events[0];
  assert.equal(event.nextTransitionAtMs - runtime.getSnapshot().metrics.lastPassAtMs, 30_000);
});

test("a handler that returns an impossible phase is a failure, not a jump", () => {
  // Both halves matter: a phase that is not a phase, and a phase that is one
  // but not reachable from here. Either would otherwise let a handler put an
  // event into a state the rest of the system does not expect.
  // `SCHEDULED -> ACTIVE` is the unreachable one: an event has to go dormant
  // before it can be active, so a handler skipping that is a handler with a
  // bug rather than a fast path.
  for (const badPhase of ["somewhere_else", PHASE.ACTIVE]) {
    const { runtime } = createRuntime({
      handler: { advance: () => ({ phase: badPhase }) },
    });
    runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
    runtime.runDueWork(T0);
    const event = runtime.getSnapshot().events[0];
    assert.equal(event.phase, PHASE.RECOVERY_PENDING, badPhase);
    assert.match(event.lastError, /invalid (phase|transition)/);
  }
});

test("an event whose type lost its handler after scheduling waits in recovery rather than vanishing", () => {
  // scheduleEvent now refuses a type with no handler (issue 637), so the only way to meet this is a handler that
  // is gone by the time the event is due.
  const { runtime } = createRuntime();
  assert.equal(runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 }).success, true);
  runtime.handlers.delete("noop");
  runtime.runDueWork(T0);
  const event = runtime.getSnapshot().events[0];
  assert.equal(event.phase, PHASE.RECOVERY_PENDING);
  assert.match(event.lastError, /LIVE_EVENT_HANDLER_MISSING/);
});

test("a stale queue entry is re-scheduled rather than run against an old revision", () => {
  // The queue carries the revision it was scheduled at. Something that touched
  // the event out of band leaves an entry behind whose revision no longer
  // matches; the pass replaces it with one at the current revision and runs
  // that instead, so the event advances exactly once for its due time.
  const { runtime, stateStore } = createRuntime();
  const scheduled = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  const eventID = scheduled.data.eventID;
  stateStore.saveEvent({
    ...stateStore.getEvent(eventID),
    revision: 99,
    nextTransitionAtMs: T0,
  });
  const pass = runtime.runDueWork(T0);
  assert.equal(pass.data.processedJobs, 1);
  const event = runtime.getSnapshot().events[0];
  assert.equal(event.phase, PHASE.DORMANT, "advanced from the revision the store holds");
  assert.equal(event.revision, 100, "and only once");
  // Nothing is left due afterwards, which is what "not twice" looks like from
  // the outside.
  assert.equal(runtime.runDueWork(T0).data.processedJobs, 0);
});

test("an operator can advance an event without waiting for its due time", () => {
  const { runtime } = createRuntime();
  const scheduled = runtime.scheduleEvent("test_event", {
    systemID: 30_000_142,
    nowMs: T0,
    nextTransitionAtMs: T0 + 10 * 60_000,
  });
  const advanced = runtime.advanceEventNow(scheduled.data.eventID, T0);
  assert.equal(advanced.success, true);
  assert.equal(advanced.data.phase, PHASE.DORMANT);
  assert.equal(runtime.getSnapshot().metrics.operatorAdvances, 1);
});

test("an operator cleanup takes an event straight to the cleanup phase, with a reason", () => {
  const { runtime } = createRuntime();
  const scheduled = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  const cleaned = runtime.requestCleanup(scheduled.data.eventID, {
    nowMs: T0 + 1_000,
    reason: "the site was in the way of a fleet fight",
  });
  assert.equal(cleaned.success, true);
  assert.equal(cleaned.data.phase, PHASE.CLEANUP);
  assert.equal(cleaned.data.data.operatorCleanup.reason, "the site was in the way of a fleet fight");
  assert.equal(cleaned.data.nextTransitionAtMs, T0 + 1_000, "due immediately");
});

test("neither operator command touches an event that has already finished", () => {
  const { runtime, stateStore } = createRuntime();
  const scheduled = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  stateStore.saveEvent({ ...stateStore.getEvent(scheduled.data.eventID), phase: PHASE.COMPLETED });
  assert.equal(runtime.advanceEventNow(scheduled.data.eventID, T0).errorMsg, "LIVE_EVENT_NOT_ACTIVE");
  assert.equal(runtime.requestCleanup(scheduled.data.eventID).errorMsg, "LIVE_EVENT_NOT_ACTIVE");
  assert.equal(runtime.advanceEventNow("no-such-event", T0).errorMsg, "LIVE_EVENT_NOT_ACTIVE");
});

test("a store that will not save reports the failure rather than pretending", () => {
  const { runtime, stateStore } = createRuntime();
  stateStore.failSaves = true;
  const result = runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "LIVE_EVENT_SAVE_FAILED");
  assert.equal(runtime.getSnapshot().eventCount, 0);
});

test("rebuilding the queue after a restart picks up everything unfinished", () => {
  const stateStore = createMemoryStateStore();
  stateStore.saveEvent({
    eventID: "evt-live", eventType: "noop", definitionID: "test_event",
    phase: PHASE.ACTIVE, revision: 3, nextTransitionAtMs: T0 + 1_000, systemID: 30_000_142,
  });
  stateStore.saveEvent({
    eventID: "evt-done", eventType: "noop", definitionID: "test_event",
    phase: PHASE.COMPLETED, revision: 9, nextTransitionAtMs: 0, systemID: 30_000_144,
  });
  const { runtime } = createRuntime({ stateStore });
  assert.equal(runtime.rebuildQueue(), 1, "the completed one is not queued again");
  assert.equal(runtime.getSnapshot().nextDueAtMs, T0 + 1_000);
});

test("producers fill their target systems, one event per system, round-robin", () => {
  const { runtime } = createRuntime({
    catalog: createCatalog([definition({
      producer: {
        enabled: true,
        targetActiveCount: 2,
        targetSystemIDs: [30_000_142, 30_000_144, 30_002_813],
        checkIntervalSeconds: 60,
      },
    })]),
    options: { enableProducers: true, maxActiveGlobal: 10, maxActivePerSystem: 1 },
  });
  const first = runtime.maintainProducerTargets(T0);
  assert.equal(first.checked, true);
  assert.equal(first.createdCount, 2);
  const systems = runtime.getSnapshot().events.map((event) => event.systemID);
  assert.equal(new Set(systems).size, 2, "two different systems, not two in one");

  // The interval is respected: a second call inside it does no work at all.
  assert.deepEqual(runtime.maintainProducerTargets(T0 + 1_000), {
    checked: false, createdCount: 0, archivedCount: 0,
  });
});

test("a producer with nowhere to put an event defers rather than failing", () => {
  const { runtime } = createRuntime({
    catalog: createCatalog([definition({
      producer: { enabled: true, targetActiveCount: 3, targetSystemIDs: [], checkIntervalSeconds: 60 },
    })]),
    options: { enableProducers: true },
  });
  const result = runtime.maintainProducerTargets(T0);
  assert.equal(result.createdCount, 0);
  assert.equal(runtime.getSnapshot().metrics.producerDeferrals, 3);
});

test("completed events are archived down to the retention count, in batches", () => {
  const stateStore = createMemoryStateStore();
  for (let index = 0; index < 6; index += 1) {
    stateStore.saveEvent({
      eventID: `evt-${index}`, eventType: "noop", definitionID: "test_event",
      phase: PHASE.COMPLETED, revision: 1, updatedAtMs: T0 + index, systemID: 30_000_142,
    });
  }
  const { runtime } = createRuntime({
    stateStore,
    options: { completedRetentionCount: 2, archiveBatchSize: 3 },
  });
  assert.equal(runtime.archiveCompletedEvents(T0), 3, "a batch at a time, not all at once");
  assert.equal(stateStore.events.size, 3);
  // The two newest are retained; the batch then takes the top of what is left
  // over, which is the newest of the excess rather than the oldest of it. So
  // `evt-0` outlives `evt-3` by one pass -- harmless, and worth writing down
  // because "archives oldest first" is what the name suggests and it is not
  // quite what happens.
  assert.deepEqual(stateStore.archived.sort(), ["evt-1", "evt-2", "evt-3"]);
  assert.equal(runtime.archiveCompletedEvents(T0), 1);
  assert.deepEqual([...stateStore.events.keys()].sort(), ["evt-4", "evt-5"]);
});

test("a disabled runtime does not start, and force starts it anyway", () => {
  const { runtime } = createRuntime({ options: { enabled: false } });
  const refused = runtime.start();
  assert.deepEqual(refused.data, { enabled: false, started: false });

  const forced = runtime.start({ force: true });
  assert.equal(forced.success, true);
  assert.equal(runtime.getSnapshot().started, true);
  runtime.stop();
  assert.equal(runtime.getSnapshot().started, false);
});

test("registering a handler needs a type and something to call", () => {
  const { runtime } = createRuntime();
  assert.throws(() => runtime.registerHandler("", createNoopHandler()), /requires an event type/);
  assert.throws(() => runtime.registerHandler("thing", {}), /advance/);
  assert.throws(() => runtime.registerHandler("thing", null), /advance/);
});

test("scheduleEvent refuses a definition whose event type has no handler, and creates nothing", () => {
  // battle_aftermath / simulated_battle validate in the catalog but have no handler (issue 637).
  const { runtime, stateStore } = createRuntime({
    catalog: createCatalog([definition({ definitionID: "aftermath_event", eventType: "battle_aftermath" })]),
  });
  const result = runtime.scheduleEvent("aftermath_event", { systemID: 30_000_142, nowMs: T0 });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "LIVE_EVENT_HANDLER_MISSING:battle_aftermath");
  assert.equal(stateStore.events.size, 0);
});

test("scheduleEvent still schedules an event type that has a handler (sibling)", () => {
  const { runtime, stateStore } = createRuntime();
  assert.equal(runtime.scheduleEvent("test_event", { systemID: 30_000_142, nowMs: T0 }).success, true);
  assert.equal(stateStore.events.size, 1);
});
