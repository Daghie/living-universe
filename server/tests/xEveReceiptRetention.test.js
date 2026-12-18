"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  RECEIPT_IDENTITY_FLOOR_ROWS,
  RECEIPT_PRUNE_MAX_PER_PASS,
  WORK_CLASS,
  XEveRuntime,
} = require(path.join(__dirname, "../src/services/xEve/xEveRuntime"));
const {
  createMemoryRepository,
  createStateStore,
} = require(path.join(__dirname, "../src/services/xEve/xEveState"));
const {
  getObservationSnapshot,
  projectObservedEvent,
} = require(path.join(__dirname, "../src/services/xEve/xEveObservation"));

// WHY THIS RUNS IN THE FAST LANE.
//
// XEveRuntime requires config, the logger, the deadline queue and its own three
// siblings -- about 30 ms, and none of it reaches space/runtime.js, so no world
// is constructed. The state store is injected as createMemoryRepository, the
// same hermetic repository xEveState.test.js uses, so nothing here opens SQLite.
//
// THE PROPERTY THIS FILE OWNS IS THAT PRUNING CANNOT MOVE THE ECONOMY TOTALS.
//
// The observation the panel reports used to be a fold of every receipt ever
// written, which is why 240,164 of them accumulated: deleting one silently
// subtracted from a number nobody was going to reconcile. Retention folds a
// receipt into a persisted aggregate at the moment it deletes the row, so the
// total is the aggregate plus a fold of what is left. That equality is the
// whole safety argument for the feature, and it is asserted here against a
// simulated restart rather than trusted.
//
// The floor is the other half. An `inbox_event` receipt is what
// auditRuntimeState rebuilds an event identity from, so retention refuses to
// take the collection below the source journal's replay window whatever the
// configured cap says. That refusal is not configurable and is pinned below.

const HEALTHY_TICKS = Array.from({ length: 40 }, () => ({ actualIntervalMs: 100 }));

function buildReceipt(index, { recordedAtMs, eventType = "mining_arrival", payload }) {
  const messageID = `living-universe:evt-${String(index).padStart(6, "0")}`;
  const request = {
    source: "living-universe",
    sourceEventID: `evt-${String(index).padStart(6, "0")}`,
    eventType,
    version: 1,
    occurredAtMs: recordedAtMs,
    payload: payload || { oreUnits: 10 },
  };
  return {
    schemaVersion: 1,
    operationID: `event:${messageID}`,
    receiptType: "inbox_event",
    status: "observed",
    messageID,
    source: request.source,
    sourceEventID: request.sourceEventID,
    eventType,
    version: 1,
    occurredAtMs: recordedAtMs,
    recordedAtMs,
    request,
  };
}

/**
 * A runtime over a repository seeded with `count` observed event receipts, the
 * oldest `staleCount` of them recorded before `staleBeforeMs`.
 *
 * The counts are above RECEIPT_IDENTITY_FLOOR_ROWS on purpose. The floor is a
 * module constant rather than an option, because a configurable safety floor is
 * not a floor -- so a test that wants to watch anything get pruned has to hold
 * more receipts than the source journal can replay.
 */
function seedRuntime({
  count,
  staleCount = 0,
  staleAtMs = 1_000,
  freshAtMs = 900_000_000,
  options = {},
  seed = {},
} = {}) {
  const receiptsByOperationID = {};
  for (let index = 0; index < count; index += 1) {
    const recordedAtMs = index < staleCount ? staleAtMs + index : freshAtMs + index;
    const receipt = buildReceipt(index, { recordedAtMs });
    receiptsByOperationID[receipt.operationID] = receipt;
  }
  const repo = createMemoryRepository({
    meta: { schemaVersion: 1, createdAtMs: 0, updatedAtMs: 0 },
    receiptsByOperationID,
    ...seed,
  });
  const stateStore = createStateStore({ repo });
  const runtime = new XEveRuntime({
    options: {
      enabled: true,
      receiptMaxRows: 200_000,
      receiptMaxAgeHours: 8_760,
      ...options,
    },
    stateStore,
    clock: () => 1_000_000_000,
  });
  runtime._rebuildObservation(stateStore.listReceipts());
  return { repo, runtime, stateStore };
}

/** Prune until it stops making progress, asserting each batch stays bounded. */
function pruneToCompletion(runtime, nowMs = 1_000_000_000) {
  let total = 0;
  for (let pass = 0; pass < 500; pass += 1) {
    const result = runtime.pruneReceipts(nowMs, { budgetMs: 1_000 });
    assert.equal(result.success, true);
    assert.ok(
      result.data.prunedReceipts <= RECEIPT_PRUNE_MAX_PER_PASS,
      `one pass pruned ${result.data.prunedReceipts}, above the ${RECEIPT_PRUNE_MAX_PER_PASS} ceiling`,
    );
    if (result.data.prunedReceipts === 0) return total;
    total += result.data.prunedReceipts;
  }
  throw new Error("pruning did not settle");
}

test("the identity floor is the source journal's own replay window", () => {
  const { EVENT_JOURNAL_MAX_ROWS } = require(
    path.join(__dirname, "../src/services/xEve/xEveEventBridge"),
  );
  // Not merely equal by coincidence: the runtime imports the constant, so a
  // change to the journal's window moves the floor with it.
  assert.equal(RECEIPT_IDENTITY_FLOOR_ROWS, EVENT_JOURNAL_MAX_ROWS);
});

test("the row cap prunes the oldest receipts and stops at the identity floor", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 900;
  const { runtime, stateStore } = seedRuntime({
    count,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });

  const pruned = pruneToCompletion(runtime);

  assert.equal(pruned, 900);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.equal(runtime.getRetentionStatus().retainedReceipts, RECEIPT_IDENTITY_FLOOR_ROWS);
  // Oldest first: the survivors are the newest 4096, so receipt 0 is gone and
  // the last one written is not.
  assert.equal(stateStore.getReceipt("event:living-universe:evt-000000"), null);
  assert.ok(stateStore.getReceipt(`event:living-universe:evt-${String(count - 1).padStart(6, "0")}`));
});

test("a cap below the identity floor cannot take the collection below it", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 20;
  const { runtime, stateStore } = seedRuntime({
    count,
    // normalizeRuntimeOptions clamps this back up to the floor. A configuration
    // asking for 100 rows is a configuration asking to forget event identities
    // the source can still redeliver.
    options: { receiptMaxRows: 100 },
  });
  assert.equal(runtime.options.receiptMaxRows, RECEIPT_IDENTITY_FLOOR_ROWS);

  pruneToCompletion(runtime);

  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS);
});

test("the age limit prunes stale receipts while the row cap is slack", () => {
  const staleCount = 900;
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + staleCount + 4,
    staleCount,
    staleAtMs: 1_000,
    freshAtMs: 999_000_000,
    options: { receiptMaxRows: 200_000, receiptMaxAgeHours: 1 },
  });

  const pruned = pruneToCompletion(runtime, 1_000_000_000);

  // Exactly the stale ones: the fresh receipts are inside the hour and the cap
  // is nowhere near, so nothing else was eligible.
  assert.equal(pruned, staleCount);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS + 4);
});

test("neither limit prunes anything while the collection is inside both", () => {
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 500,
    options: { receiptMaxRows: 200_000, receiptMaxAgeHours: 8_760 },
  });

  assert.equal(pruneToCompletion(runtime), 0);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS + 500);
  assert.equal(runtime._getStateStore().getObservationState(), null);
});

test("a drain long enough to compact the ring stays consistent across the copy", () => {
  // The ring is consumed through a head index and compacted once the dead
  // prefix is worth the copy, because shifting a 240,000 element array per
  // pruned receipt is quadratic -- and a ring that size is the state this
  // feature exists to get out of. Drain past the compaction threshold.
  const drain = 3_000;
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + drain,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });

  assert.equal(pruneToCompletion(runtime), drain);

  assert.equal(runtime._receiptRingSize(), RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS);
  // The survivors are the newest, still in age order, with no dead entry left
  // in the live window.
  const live = runtime.receiptRing.slice(runtime.receiptRingHead);
  assert.equal(live.length, RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.ok(live.every(Boolean));
  assert.equal(live[0].operationID, `event:living-universe:evt-${String(drain).padStart(6, "0")}`);
  assert.ok(live.every((entry, index) => (
    index === 0 || entry.recordedAtMs >= live[index - 1].recordedAtMs
  )));
});

test("the economy totals are identical across a restart that lost the pruned rows", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 700;
  const { repo, runtime } = seedRuntime({
    count,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });
  const before = getObservationSnapshot(runtime.observation);
  assert.equal(before.observedEvents, count);

  const pruned = pruneToCompletion(runtime);
  assert.equal(pruned, 700);

  // Pruning does not touch the live total. It already counted these receipts;
  // what grew is the aggregate underneath it.
  assert.deepEqual(getObservationSnapshot(runtime.observation), before);

  // The restart: a fresh runtime over the same repository, rebuilding from the
  // persisted aggregate plus the 4096 rows that survived.
  const restarted = new XEveRuntime({
    options: { enabled: true },
    stateStore: createStateStore({ repo }),
    clock: () => 2_000_000_000,
  });
  const store = createStateStore({ repo });
  restarted._rebuildObservation(store.listReceipts());

  assert.deepEqual(getObservationSnapshot(restarted.observation), before);
  assert.equal(restarted.prunedReceiptCount, 700);
  assert.equal(restarted.getRetentionStatus().retainedReceipts, RECEIPT_IDENTITY_FLOOR_ROWS);
});

test("a receipt whose observe_event work order still exists is retained", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 10;
  const oldestMessageID = "living-universe:evt-000000";
  const { runtime, stateStore } = seedRuntime({
    count,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
    seed: {
      workOrdersByID: {
        [`inbox:${oldestMessageID}`]: {
          workOrderID: `inbox:${oldestMessageID}`,
          handlerType: "observe_event",
          payload: { messageID: oldestMessageID },
        },
      },
    },
  });

  const result = runtime.pruneReceipts(1_000_000_000, { budgetMs: 1_000 });

  // auditRuntimeState refuses to boot an observe_event work order that has
  // neither its inbox message nor its receipt, so this row is the only thing
  // keeping the next start from failing X_EVE_ORPHAN_INBOX_WORK.
  assert.equal(result.success, true);
  assert.equal(result.data.prunedReceipts, 0);
  assert.equal(result.data.retainedByPendingWork, 1);
  assert.ok(stateStore.getReceipt(`event:${oldestMessageID}`));
  // And it stops rather than skipping past it: the ring is in age order, so a
  // hole would let the cap be measured against rows already refused.
  assert.equal(stateStore.countReceipts(), count);
});

test("work order and handler quarantine receipts are never in the prune ring", () => {
  const { runtime } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 50,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
    seed: {
      receiptsByOperationID: undefined,
    },
  });
  // Rebuild the ring over a mixed collection: only the observed event receipts
  // belong to this policy. scheduleWork replays work_order receipts for
  // idempotence and _recoverSoftDurationQuarantines owns the quarantine ones.
  runtime._rebuildObservation([
    buildReceipt(1, { recordedAtMs: 10 }),
    { operationID: "work:job-1", receiptType: "work_order", status: "completed", recordedAtMs: 1 },
    {
      operationID: "handler-quarantine:observe_event",
      receiptType: "handler_quarantine",
      status: "quarantined",
      recordedAtMs: 2,
    },
    { operationID: "event:half-written", receiptType: "inbox_event", status: "pending", recordedAtMs: 3 },
  ]);

  assert.deepEqual(
    runtime.receiptRing.map((entry) => entry.operationID),
    ["event:living-universe:evt-000001"],
  );
});

test("pruning forgets the event identity, which only the journal window makes safe", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 5;
  const { runtime } = seedRuntime({
    count,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });
  runtime.eventIdentityMessageIDs.set(
    "living-universe:evt-000000",
    "living-universe:evt-000000",
  );

  runtime.pruneReceipts(1_000_000_000, { budgetMs: 1_000 });

  // The in-memory dedupe map has to lose the identity with the row, or
  // ingestEvent would refuse a redelivery it can no longer prove anything about.
  assert.equal(runtime.eventIdentityMessageIDs.has("living-universe:evt-000000"), false);
});

test("a stored projection and a re-derived one fold to the same totals", () => {
  // observe_event stopped persisting observationProjection, which was 1.5 KB of
  // mostly-zero counters on a 2.3 KB row. That is only safe because
  // projectReceipt re-derives it from the request the receipt still carries.
  const stored = buildReceipt(1, {
    recordedAtMs: 7_000,
    eventType: "industry_job_started",
    payload: { activity: "manufacturing", quantity: 12, inputValueISK: 500 },
  });
  const rederived = { ...stored };
  stored.observationProjection = projectObservedEvent(stored, stored.recordedAtMs);

  const withStored = seedRuntime({ count: 0 });
  withStored.runtime._rebuildObservation([stored]);
  const withoutStored = seedRuntime({ count: 0 });
  withoutStored.runtime._rebuildObservation([rederived]);

  assert.deepEqual(
    getObservationSnapshot(withStored.runtime.observation),
    getObservationSnapshot(withoutStored.runtime.observation),
  );
});

test("an aggregate written by an older projection schema is kept, not discarded", () => {
  // The receipts behind a pruned aggregate are gone, so discarding it on a
  // schema bump is unrecoverable. Every field is an additive counter, so it is
  // summed into the current shape instead: counters this version added start at
  // zero and ones it dropped are ignored.
  const { runtime } = seedRuntime({
    count: 0,
    seed: {
      observation: {
        schemaVersion: 1,
        prunedReceiptCount: 12,
        prunedObservation: {
          schemaVersion: 1,
          observedEvents: 12,
          mining: { arrivals: 12, oreUnitsArrived: 400 },
          retiredCounterFromAnOlderShape: 99,
        },
      },
    },
  });
  runtime._rebuildObservation([buildReceipt(1, { recordedAtMs: 10 })]);

  const snapshot = getObservationSnapshot(runtime.observation);
  assert.equal(snapshot.observedEvents, 13);
  assert.equal(snapshot.mining.arrivals, 13);
  assert.equal(snapshot.mining.oreUnitsArrived, 410);
  assert.equal(snapshot.schemaVersion, 3);
  assert.equal(runtime.prunedReceiptCount, 12);
});

test("pruning refuses while persistence is unhealthy", () => {
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 30,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });
  runtime._markPersistenceFailure("X_EVE_TEST_FAILURE");

  const result = runtime.pruneReceipts(1_000_000_000, { budgetMs: 1_000 });

  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "X_EVE_PERSISTENCE_UNHEALTHY");
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS + 30);
});

test("a failed row removal leaves the aggregate unwritten rather than double counting", () => {
  const count = RECEIPT_IDENTITY_FLOOR_ROWS + 30;
  const { repo, runtime } = seedRuntime({
    count,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });
  repo.remove = () => ({ success: false, errorMsg: "WRITE_REFUSED" });

  const result = runtime.pruneReceipts(1_000_000_000, { budgetMs: 1_000 });

  assert.equal(result.success, false);
  assert.equal(result.data.prunedReceipts, 0);
  // Nothing was persisted, so the next boot folds every row it still has and
  // arrives at the same total. The in-memory aggregate is ahead by one, and the
  // failure has already marked persistence unhealthy, which stops the pass.
  assert.equal(runtime.persistenceHealthy, false);
  assert.equal(repo.read("xEveRuntime", "/observation").success, false);
});

test("a spent budget stops a batch instead of running the ring down", () => {
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 500,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS },
  });

  const result = runtime.pruneReceipts(1_000_000_000, { budgetMs: 0 });

  assert.equal(result.success, true);
  assert.equal(result.skipped, true);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS + 500);
});

test("the scheduler prunes on a healthy pass and not on a pressured one", () => {
  const { runtime, stateStore } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 200,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS, schedulerBudgetMs: 10 },
  });
  runtime.started = true;

  // Overloaded: settlement and deadline only. A world already stalling on its
  // tick is the last one that should be spending time deleting rows.
  const pressured = runtime.runDueWork(1_000_000_000, {
    policy: {
      mode: "overloaded",
      allowedWorkClasses: [WORK_CLASS.SETTLEMENT, WORK_CLASS.DEADLINE],
      maxJobs: 1,
      budgetMs: 0.25,
    },
  });
  assert.equal(pressured.success, true);
  assert.equal(runtime.metrics.prunedReceipts, 0);
  assert.equal(stateStore.countReceipts(), RECEIPT_IDENTITY_FLOOR_ROWS + 200);

  const healthy = runtime.runDueWork(1_000_000_000, { tickSummaries: HEALTHY_TICKS });
  assert.equal(healthy.success, true);
  assert.ok(runtime.metrics.prunedReceipts > 0);
  assert.ok(stateStore.countReceipts() < RECEIPT_IDENTITY_FLOOR_ROWS + 200);
});

test("the snapshot reports what retention is holding and what it dropped", () => {
  const { runtime } = seedRuntime({
    count: RECEIPT_IDENTITY_FLOOR_ROWS + 100,
    options: { receiptMaxRows: RECEIPT_IDENTITY_FLOOR_ROWS, receiptMaxAgeHours: 72 },
  });
  pruneToCompletion(runtime);

  const retention = runtime.getSnapshot().observation.retention;
  assert.equal(retention.maxRows, RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.equal(retention.maxAgeMs, 72 * 3_600_000);
  assert.equal(retention.identityFloorRows, RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.equal(retention.retainedReceipts, RECEIPT_IDENTITY_FLOOR_ROWS);
  assert.equal(retention.prunedReceiptCount, 100);
  assert.ok(retention.oldestRetainedAtMs > 0);
});
