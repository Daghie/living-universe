"use strict";

// The bridge between the living economy and the X-Eve kernel, and the circuit
// breaker in the middle of it.
//
// The bridge exists because the two halves have separate durability: the
// economy writes its own journal, the kernel writes its own store, and an
// event that reached one but not the other is a hull replaced twice or not at
// all. So the bridge refuses to publish unless the kernel says it is healthy,
// opens a circuit the moment it is not, and pauses production rather than
// buffering into a journal nobody will reconcile.
//
// It ships its own seam -- `_testing.setRuntimeModule` swaps the kernel for a
// stand-in and `_testing.resetCircuit` clears the module-level state -- so
// every case here drives it with a fake kernel whose health the test decides.
// That is the point: what is under test is what the bridge does when the
// kernel says no, which is difficult to arrange with a real one.

// No scratch store: every case injects both a kernel and a journal provider,
// which are the only two things the bridge reaches for. Leave one of them out
// and the recovery path goes looking for the real living-economy runtime,
// which opens the game store.
require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const bridge = require(path.join(repoRoot, "server/src/services/xEve/xEveEventBridge"));

const T0 = 1_700_000_000_000;

// A kernel that is up, healthy, and takes everything it is given.
function createFakeKernel(overrides = {}) {
  const ingested = [];
  const runtime = {
    ingested,
    registerDurabilityPrerequisite: () => ({ success: true }),
    unregisterDurabilityPrerequisite: () => ({ success: true }),
    maintainPersistence: () => ({ success: true }),
    ingestEvent(request, options) {
      ingested.push({ request, options });
      return { success: true, replayed: false, data: { ...request } };
    },
    ...overrides.runtime,
  };
  const snapshot = {
    started: true,
    scheduler: {
      persistenceHealthy: true,
      persistenceError: null,
      lastDurableHandoffAtMs: T0,
      metrics: { durabilityHandoffSuccesses: 1 },
      ...overrides.scheduler,
    },
    ...overrides.snapshot,
  };
  return {
    ingested,
    runtime,
    module: {
      getDefaultRuntime: () => runtime,
      getSnapshot: () => snapshot,
      // The bridge ingests and flushes through the module's own facade, not
      // through the runtime instance it holds for the durability barrier.
      ingestEvent: (request, options) => runtime.ingestEvent(request, options),
      flushDurably: () => ({ success: true }),
      recoverPersistence: () => ({ success: true }),
      ...overrides.module,
    },
  };
}

function useKernel(kernel, journalEvents = []) {
  bridge._testing.resetCircuit();
  bridge._testing.setRuntimeModule(kernel.module);
  // The economy's journal, empty unless a case says otherwise. A journal
  // provider is the living-economy runtime itself, of which the bridge uses
  // exactly one method. Without this the recovery path goes looking for the
  // real one, which means the game store.
  bridge._testing.setJournalProvider({
    getEventJournal: () => ({ events: journalEvents, sourceEpochMs: 0 }),
  });
}

// The economy's own journal fsync. The bridge refuses to hand an event to the
// kernel until the source side is durable -- source before sink -- so a
// publish without one of these is a publish it will not make.
function sourceCheckpoint() {
  return { success: true };
}

// Publish with the source side reporting itself durable, which is what every
// real call site does.
function publish(event, options = {}) {
  return bridge.publishLivingUniverseEvent(event, { sourceCheckpoint, ...options });
}

function withXEveEnabled(enabled, body) {
  const had = Object.prototype.hasOwnProperty.call(config, "xEveEnabled");
  const previous = config.xEveEnabled;
  config.xEveEnabled = enabled;
  try {
    return body();
  } finally {
    if (had) config.xEveEnabled = previous;
    else delete config.xEveEnabled;
  }
}

test.afterEach(() => {
  bridge._testing.setRuntimeModule(null);
  bridge._testing.resetCircuit();
});

test("with the kernel switched off the bridge does nothing and says so", () => {
  // Off is not an error: the economy runs without X-Eve, and every call site
  // has to be able to tell the two apart.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(false, () => {
    const result = publish({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(result.success, true);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "X_EVE_DISABLED");
    assert.deepEqual(kernel.ingested, []);
    assert.equal(bridge.checkLivingEconomyProduction({ nowMs: T0 }).skipped, true);
  });
});

test("a healthy kernel takes the event, tagged as living-economy", () => {
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = publish(
      { eventID: "hull-lost-1", kind: "hull_lost", occurredAtMs: T0, hullTypeID: 648 },
      { nowMs: T0 },
    );
    assert.equal(result.success, true, result.errorMsg);
    assert.equal(kernel.ingested.length, 1);
    const [{ request }] = kernel.ingested;
    assert.equal(request.source, "living-economy");
    assert.equal(request.sourceEventID, "hull-lost-1");
    assert.equal(request.eventType, "hull_lost");
    // The economy's own identity travels inside the payload so a reconcile can
    // match the two journals up afterwards.
    assert.equal(request.payload.livingEconomyEventID, "hull-lost-1");
    assert.equal(request.payload.hullTypeID, 648);
  });
});

test("an event with no id is refused before anything is written", () => {
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    assert.equal(
      bridge.publishLivingUniverseEvent({}, { nowMs: T0 }).errorMsg,
      "X_EVE_SOURCE_EVENT_ID_REQUIRED",
    );
    assert.equal(
      bridge.publishLivingUniverseEvent(null, { nowMs: T0 }).errorMsg,
      "X_EVE_SOURCE_EVENT_ID_REQUIRED",
    );
    assert.deepEqual(kernel.ingested, []);
  });
});

test("an event from a previous world epoch cannot collide with this one", () => {
  // Two worlds generated from the same seed produce the same economy event
  // IDs. The epoch prefix is what stops the kernel treating the second one as
  // a replay of the first.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    publish(
      { eventID: "hull-lost-1", kind: "hull_lost" },
      { nowMs: T0, sourceEpochMs: 1_699_000_000_000 },
    );
    assert.equal(
      kernel.ingested[0].request.sourceEventID,
      "epoch:1699000000000:hull-lost-1",
    );
    assert.equal(kernel.ingested[0].request.payload.livingEconomyEpochMs, 1_699_000_000_000);
  });
});

test("an unhealthy kernel is asked to recover itself before production is paused", () => {
  // The bridge does not simply refuse when the kernel is unwell: it opens the
  // circuit, asks the kernel to recover, and reconciles the economy's journal
  // against it. With nothing outstanding that succeeds and the event goes
  // through -- pausing an economy for a kernel that just fixed itself would
  // cost a world more than the outage did.
  const kernel = createFakeKernel({
    scheduler: { persistenceHealthy: false, persistenceError: "X_EVE_STATE_WRITE_FAILED" },
  });
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = publish({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(result.success, true, result.errorMsg);
    assert.equal(kernel.ingested.length, 1);
    const status = bridge.getStatus({ refresh: false, force: true });
    assert.equal(status.metrics.automaticRecoveryAttempts, 1);
    assert.equal(status.metrics.automaticRecoverySuccesses, 1);
  });
});

test("a kernel that cannot recover pauses production and says why", () => {
  const kernel = createFakeKernel({
    scheduler: { persistenceHealthy: false, persistenceError: "X_EVE_STATE_WRITE_FAILED" },
    module: {
      recoverPersistence: () => ({ success: false, errorMsg: "X_EVE_STATE_WRITE_FAILED" }),
    },
  });
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = publish({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(result.success, false);
    assert.equal(result.pauseProduction, true);
    assert.equal(result.errorMsg, "X_EVE_STATE_WRITE_FAILED");
    assert.deepEqual(kernel.ingested, [], "nothing was published into a kernel that cannot store it");

    const status = bridge.getStatus({ refresh: false, force: true });
    assert.equal(status.state, "open");
    assert.equal(status.productionPaused, true);
    assert.equal(status.requiresReconciliation, true, "somebody has to work out what was lost");
    assert.equal(status.unreconciledBufferedEvents, 1);
  });
});

test("a kernel that cannot be asked at all is treated as down", () => {
  // A throwing snapshot is the shape a half-loaded or mid-restart kernel takes,
  // and it must not read as healthy. With no recovery entry point either, there
  // is nothing to do but stop.
  const kernel = createFakeKernel({
    module: {
      getSnapshot: () => { throw new Error("no kernel here"); },
      recoverPersistence: null,
    },
  });
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = publish({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "X_EVE_PERSISTENCE_RECOVERY_UNAVAILABLE");
  });
});

test("the circuit stays open while the economy's journal cannot be read", () => {
  // Recovery is a reconcile, and a reconcile needs the journal. Without it the
  // bridge cannot know what the kernel is missing, so it stays shut rather
  // than resuming and hoping.
  const kernel = createFakeKernel({ snapshot: { started: false } });
  useKernel(kernel);
  bridge._testing.setJournalProvider({
    getEventJournal() { throw new Error("LIVING_ECONOMY_JOURNAL_UNREADABLE"); },
  });
  withXEveEnabled(true, () => {
    const first = publish({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(first.success, false);
    assert.equal(bridge.getStatus({ refresh: false, force: true }).state, "open");

    // A healthy kernel is not enough on its own -- the gap is still a gap.
    bridge._testing.setRuntimeModule(createFakeKernel().module);
    const status = bridge.getStatus({ nowMs: T0 + 2_000, force: true });
    assert.equal(status.requiresReconciliation, true);
    assert.equal(status.state, "open");
  });
});

test("a reconcile republishes what was refused and closes the circuit", () => {
  const healthy = createFakeKernel();
  const unhealthy = createFakeKernel({ snapshot: { started: false } });
  useKernel(unhealthy);
  withXEveEnabled(true, () => {
    publish({ eventID: "e1", kind: "hull_lost" }, { nowMs: T0 });

    bridge._testing.setRuntimeModule(healthy.module);
    const reconciled = bridge.reconcileRecentLivingEconomyEvents({
      nowMs: T0 + 1_000,
      force: true,
      sourceCheckpoint,
      // The journal the economy kept while the kernel was refusing.
      journalProvider: {
        getEventJournal: () => ({
          events: [{ eventID: "e1", kind: "hull_lost", occurredAtMs: T0 }],
          sourceEpochMs: 0,
        }),
      },
    });
    assert.equal(reconciled.success, true, reconciled.errorMsg);
    assert.equal(healthy.ingested.length, 1, "the refused event reached the kernel");
    assert.equal(healthy.ingested[0].request.sourceEventID, "e1");

    const status = bridge.getStatus({ refresh: false, force: true });
    assert.equal(status.requiresReconciliation, false);
    assert.equal(status.state, "closed");
    assert.equal(status.unreconciledBufferedEvents, 0);
  });
});

test("a durability failure reported by the economy opens the circuit from the other side", () => {
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    bridge.reportLivingEconomyDurabilityFailure("LIVING_ECONOMY_JOURNAL_WRITE_FAILED", {
      nowMs: T0,
      eventID: "e7",
    });
    const status = bridge.getStatus({ refresh: false, force: true });
    assert.equal(status.state, "open");
    assert.equal(status.reason, "LIVING_ECONOMY_JOURNAL_WRITE_FAILED");
    assert.equal(status.lastFailureEventID, "e7");
    // ...and production is paused for the next event, without it having to
    // discover the failure for itself.
    assert.equal(
      publish({ eventID: "e8" }, { nowMs: T0 + 1 }).pauseProduction,
      true,
    );
  });
});

test("a world reset waits for everything already published to be durable", () => {
  // A reset throws away both sides' journals. The drain is the point where the
  // bridge insists the kernel has actually written what it was handed --
  // checkpoint the source, flush the kernel, and only then report that nothing
  // is in flight.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    publish({ eventID: "e1", kind: "hull_lost" }, { nowMs: T0 });
    const drained = bridge.drainBeforeSourceReset({ nowMs: T0, force: true, sourceCheckpoint });
    assert.equal(drained.success, true, drained.errorMsg);
    assert.equal(drained.data.pendingSourceGenerations, 0);
    assert.equal(drained.data.pendingEventsSinceHandoff, 0);
  });
});

test("a kernel that will not flush blocks the reset instead of losing the events", () => {
  const kernel = createFakeKernel({
    module: { flushDurably: () => ({ success: false, errorMsg: "X_EVE_STATE_WRITE_FAILED" }) },
  });
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const drained = bridge.drainBeforeSourceReset({ nowMs: T0, force: true, sourceCheckpoint });
    assert.equal(drained.success, false);
    assert.equal(drained.pauseProduction, true);
    assert.equal(bridge.getStatus({ refresh: false, force: true }).state, "open");
  });
});

test("the status block says everything an operator needs without a kernel call", () => {
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const status = bridge.getStatus({ refresh: false, force: true });
    assert.equal(status.enabled, true);
    assert.equal(status.state, "closed");
    assert.equal(status.productionPaused, false);
    assert.equal(status.reason, null);
    assert.equal(status.pendingSourceGenerations, 0);
    assert.ok(status.metrics, "the counters are part of the status, not a second call");
  });
});

test("no source checkpoint means no publish: source before sink", () => {
  // The rule the bridge exists to enforce. Without a way to make the economy's
  // own journal durable first, an event handed to the kernel could survive a
  // crash that the economy's record of it did not -- so the bridge refuses and
  // pauses production instead.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = bridge.publishLivingUniverseEvent({ eventID: "e1" }, { nowMs: T0 });
    assert.equal(result.success, false);
    assert.equal(result.pauseProduction, true);
    assert.equal(result.errorMsg, "X_EVE_SOURCE_CHECKPOINT_UNAVAILABLE");
    assert.deepEqual(kernel.ingested, []);
  });
});

test("a source checkpoint that fails stops the drain and opens the circuit", () => {
  // Publishing registers the checkpoint with the kernel rather than running
  // it; it is called for real when durability is forced -- at a drain, and by
  // the kernel's own flush. That is where a failing journal flush surfaces.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = bridge.drainBeforeSourceReset({
      nowMs: T0,
      force: true,
      sourceCheckpoint: () => ({ success: false, errorMsg: "DISK_FULL" }),
    });
    assert.equal(result.success, false);
    assert.equal(result.pauseProduction, true);
    assert.equal(bridge.getStatus({ refresh: false, force: true }).reason,
      "X_EVE_SOURCE_JOURNAL_FLUSH_FAILED");
  });
});

test("an async source checkpoint is refused: the bridge cannot wait for it", () => {
  // A promise means the flush may not have happened yet, which is exactly the
  // uncertainty the barrier exists to remove -- so a checkpoint that returns
  // one counts as failed rather than as pending.
  const kernel = createFakeKernel();
  useKernel(kernel);
  withXEveEnabled(true, () => {
    const result = bridge.drainBeforeSourceReset({
      nowMs: T0,
      force: true,
      sourceCheckpoint: async () => ({ success: true }),
    });
    assert.equal(result.success, false);
    assert.equal(bridge.getStatus({ refresh: false, force: true }).reason,
      "X_EVE_SOURCE_JOURNAL_FLUSH_FAILED");
  });
});

test("the journal has a ceiling, and it is under the table's", () => {
  // The reserve is what keeps room for the reconcile itself: a journal filled
  // to the table limit cannot record the recovery that empties it.
  assert.equal(
    bridge.MAX_UNCONFIRMED_EVENTS,
    bridge.EVENT_JOURNAL_MAX_ROWS - bridge.EVENT_JOURNAL_RESERVE_ROWS,
  );
  assert.ok(bridge.MAX_UNCONFIRMED_EVENTS < bridge.EVENT_JOURNAL_MAX_ROWS);
  assert.ok(bridge.EVENT_HANDOFF_BATCH_SIZE > 0);
});
