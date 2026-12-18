"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  applyObservationProjection,
  buildObservationFromReceipts,
  createEmptyObservation,
  getObservationSnapshot,
  projectObservedEvent,
} = require(path.join(__dirname, "../src/services/xEve/xEveObservation"));

// WHY THIS RUNS IN THE FAST LANE.
//
// xEveObservation.js has no `require` line at all. It is a pure fold: an event
// becomes a projection, projections are summed into an observation, and the
// observation is read out as a snapshot. No store, no clock, no runtime, so
// every property below is checked on plain objects.
//
// The property worth owning here is FOLD ORDER INDEPENDENCE. X-Eve replays its
// receipts to rebuild the observation after a restart, and replay never
// guarantees the original arrival order. If any field of the fold depended on
// order, the rebuilt observation would silently disagree with the live one --
// a divergence with no error and no log line. mergeEarliest/mergeLatest exist
// for exactly that, so they are pinned here rather than trusted.

function receipt(eventType, payload, { recordedAtMs, occurredAtMs }) {
  return {
    receiptType: "inbox_event",
    status: "observed",
    recordedAtMs,
    request: { eventType, occurredAtMs, payload },
  };
}

const RECEIPTS = [
  receipt("procurement_order_placed", { quantity: 10, price: 250 },
    { recordedAtMs: 2_000, occurredAtMs: 1_900 }),
  receipt("procurement_fill", { quantity: 4, price: 250 },
    { recordedAtMs: 5_000, occurredAtMs: 4_800 }),
  receipt("mining_arrival", { oreUnits: 300 },
    { recordedAtMs: 9_000, occurredAtMs: 8_500 }),
];

test("an empty observation carries the schema version and all-zero counters", () => {
  const observation = createEmptyObservation();
  assert.equal(observation.schemaVersion, 3);
  assert.equal(observation.observedEvents, 0);
  assert.deepEqual(observation.byEventType, {});
  assert.equal(observation.industry.startedByActivity.manufacturing, 0);
  assert.equal(observation.salvage.wrecksClaimedByPlayers, 0);
});

test("a fresh empty observation is not shared between callers", () => {
  const first = createEmptyObservation();
  first.mining.arrivals = 99;
  assert.equal(createEmptyObservation().mining.arrivals, 0);
});

test("building from receipts equals applying the same projections one at a time", () => {
  const built = getObservationSnapshot(buildObservationFromReceipts(RECEIPTS));

  const folded = createEmptyObservation();
  for (const entry of RECEIPTS) {
    applyObservationProjection(folded, projectObservedEvent(entry, entry.recordedAtMs));
  }

  assert.deepEqual(built, getObservationSnapshot(folded));
});

test("receipts folded out of chronological order still bracket the same time window", () => {
  // The replay path is the reason: nothing guarantees receipts come back in the
  // order they were written, and an order-sensitive first/last timestamp would
  // make the rebuilt observation disagree with the live one silently.
  const forward = getObservationSnapshot(buildObservationFromReceipts(RECEIPTS));
  const reversed = getObservationSnapshot(buildObservationFromReceipts([...RECEIPTS].reverse()));
  const shuffled = getObservationSnapshot(buildObservationFromReceipts([
    RECEIPTS[1], RECEIPTS[2], RECEIPTS[0],
  ]));

  assert.deepEqual(reversed, forward);
  assert.deepEqual(shuffled, forward);
  assert.equal(forward.firstObservedAtMs, 2_000);
  assert.equal(forward.lastObservedAtMs, 9_000);
  assert.equal(forward.firstOccurredAtMs, 1_900);
  assert.equal(forward.lastOccurredAtMs, 8_500);
});

test("an absent timestamp does not win the earliest merge", () => {
  // mergeEarliest treats zero as "unknown", not as "the beginning of time".
  // Otherwise a single receipt with no occurredAtMs would pin the observation
  // window's start to the epoch forever.
  const observation = createEmptyObservation();
  applyObservationProjection(observation, projectObservedEvent(
    { eventType: "job_created", occurredAtMs: 0 }, 4_000,
  ));
  applyObservationProjection(observation, projectObservedEvent(
    { eventType: "job_created", occurredAtMs: 7_000 }, 8_000,
  ));
  assert.equal(observation.firstOccurredAtMs, 7_000);
  assert.equal(observation.lastOccurredAtMs, 7_000);
  assert.equal(observation.firstObservedAtMs, 4_000);
});

test("only observed inbox-event receipts are folded in", () => {
  const observation = buildObservationFromReceipts([
    ...RECEIPTS,
    { receiptType: "inbox_event", status: "rejected", request: { eventType: "mining_arrival" } },
    { receiptType: "outbox_operation", status: "observed", request: { eventType: "mining_arrival" } },
    null,
  ]);
  assert.equal(observation.observedEvents, 3);
  assert.equal(observation.mining.arrivals, 1);
});

test("a receipt carrying a same-version projection is trusted instead of re-derived", () => {
  const precomputed = createEmptyObservation();
  precomputed.observedEvents = 1;
  precomputed.mining.arrivals = 1;
  precomputed.mining.oreUnitsArrived = 42;
  const observation = buildObservationFromReceipts([{
    receiptType: "inbox_event",
    status: "observed",
    recordedAtMs: 1_000,
    // The raw event says 300 units; the stored projection says 42. The stored
    // projection wins, because it is what was actually counted at the time.
    request: { eventType: "mining_arrival", payload: { oreUnits: 300 } },
    observationProjection: precomputed,
  }]);
  assert.equal(observation.mining.oreUnitsArrived, 42);
});

test("a projection from an older schema version is recomputed from the raw event", () => {
  const stale = createEmptyObservation();
  stale.schemaVersion = 2;
  stale.mining.oreUnitsArrived = 42;
  const observation = buildObservationFromReceipts([{
    receiptType: "inbox_event",
    status: "observed",
    recordedAtMs: 1_000,
    request: { eventType: "mining_arrival", payload: { oreUnits: 300 } },
    observationProjection: stale,
  }]);
  assert.equal(observation.mining.oreUnitsArrived, 300);
});

test("an unrecognised event type is still counted, just not classified", () => {
  const projection = projectObservedEvent({ eventType: "Something_New" }, 1_000);
  assert.equal(projection.observedEvents, 1);
  assert.deepEqual(projection.byEventType, { something_new: 1 });
  assert.equal(projection.mining.arrivals, 0);
});

test("an event with no type at all is bucketed as a plain event", () => {
  assert.deepEqual(projectObservedEvent({}, 1_000).byEventType, { event: 1 });
  assert.deepEqual(projectObservedEvent({ eventType: "   " }, 1_000).byEventType, { event: 1 });
});

test("a negative or unparseable counter is clamped to zero, never carried through", () => {
  // A negative unit count in one payload would subtract from the running total
  // and make the pipeline read as complete when it is not.
  assert.equal(projectObservedEvent(
    { eventType: "mining_arrival", payload: { oreUnits: -500 } }, 1_000,
  ).mining.oreUnitsArrived, 0);
  assert.equal(projectObservedEvent(
    { eventType: "mining_arrival", payload: { oreUnits: Number.NaN } }, 1_000,
  ).mining.oreUnitsArrived, 0);
  assert.equal(projectObservedEvent(
    { eventType: "cargo_reserved", payload: { quantity: "twelve" } }, 1_000,
  ).freight.unitsReserved, 0);
  assert.equal(projectObservedEvent(
    { eventType: "cargo_reserved", payload: { quantity: Infinity } }, 1_000,
  ).freight.unitsReserved, 0);
});

test("fractional unit counts are truncated toward zero", () => {
  assert.equal(projectObservedEvent(
    { eventType: "cargo_reserved", payload: { quantity: 7.9 } }, 1_000,
  ).freight.unitsReserved, 7);
});

test("a negative observation timestamp is clamped rather than inverting the window", () => {
  const projection = projectObservedEvent({ eventType: "job_created" }, -5_000);
  assert.equal(projection.firstObservedAtMs, 0);
  assert.equal(projection.lastObservedAtMs, 0);
});

test("money is rounded to cents, so accumulated float error cannot drift", () => {
  // 3 x 0.1 is 0.30000000000000004 in binary floating point. Left unrounded it
  // would print as an ISK figure with sixteen decimal places.
  const projection = projectObservedEvent(
    { eventType: "procurement_fill", payload: { quantity: 3, price: 0.1 } }, 1_000,
  );
  assert.equal(projection.procurement.spentISK, 0.3);

  // Rounding happens on the product, not per-unit: 3 x 1.005 is 3.0149... in
  // binary, so it rounds down to 3.01 rather than to a decimal-exact 3.02.
  const placed = projectObservedEvent(
    { eventType: "procurement_order_placed", payload: { quantity: 3, price: 1.005 } }, 1_000,
  );
  assert.equal(placed.procurement.requestedValueISK, 3.01);
});

test("money rounding is reapplied after each fold, not only at projection time", () => {
  const observation = createEmptyObservation();
  for (let index = 0; index < 3; index += 1) {
    applyObservationProjection(observation, projectObservedEvent(
      { eventType: "procurement_fill", payload: { quantity: 1, price: 0.1 } }, 1_000,
    ));
  }
  assert.equal(observation.procurement.spentISK, 0.3);
});

test("a negative money figure is floored at zero rather than crediting the total", () => {
  assert.equal(projectObservedEvent(
    { eventType: "replacement_demand_created", payload: { requestedUnits: 2, valueISK: -100 } },
    1_000,
  ).replacement.requestedValueISK, 0);
});

test("an industry activity outside the known set is bucketed as other", () => {
  const projection = projectObservedEvent(
    { eventType: "industry_job_started", payload: { activity: "REACTION" } }, 1_000,
  );
  assert.equal(projection.industry.startedByActivity.other, 1);
  assert.equal(projection.industry.startedByActivity.manufacturing, 0);
  assert.equal(projection.industry.manufacturingUnitsScheduled, 0);
});

test("a manufacturing start without a quantity is recorded as a coverage gap", () => {
  // Historical events predate the quantity field. Counting them as zero units
  // silently would make the outstanding-units figure look complete when it is
  // not, so the gap is counted explicitly instead.
  const missing = projectObservedEvent(
    { eventType: "industry_job_started", payload: { activity: "manufacturing" } }, 1_000,
  );
  assert.equal(missing.industry.manufacturingStartsMissingQuantity, 1);
  assert.equal(missing.industry.manufacturingUnitsScheduled, 0);

  const present = projectObservedEvent(
    { eventType: "industry_job_started", payload: { activity: "manufacturing", quantity: 5 } },
    1_000,
  );
  assert.equal(present.industry.manufacturingStartsMissingQuantity, 0);
  assert.equal(present.industry.manufacturingUnitsScheduled, 5);
});

test("productQuantity is accepted as a fallback for quantity", () => {
  const projection = projectObservedEvent(
    {
      eventType: "industry_job_completed",
      payload: { activity: "manufacturing", productQuantity: 9, outputValueISK: 12.345 },
    },
    1_000,
  );
  assert.equal(projection.industry.manufacturingUnitsProduced, 9);
  assert.equal(projection.industry.outputValueISK, 12.35);
});

test("freight units are only counted as lost when the closure says so", () => {
  const lost = projectObservedEvent(
    { eventType: "job_closed", payload: { status: "Destroyed", quantity: 40 } }, 1_000,
  );
  assert.equal(lost.freight.closures, 1);
  assert.equal(lost.freight.unitsLost, 40);

  const delivered = projectObservedEvent(
    { eventType: "job_closed", payload: { status: "completed", quantity: 40 } }, 1_000,
  );
  assert.equal(delivered.freight.closures, 1);
  assert.equal(delivered.freight.unitsLost, 0);
});

test("the event payload may sit at the top level instead of under request", () => {
  const nested = projectObservedEvent(
    { request: { eventType: "mining_arrival", payload: { oreUnits: 12 } } }, 1_000,
  );
  const flat = projectObservedEvent(
    { eventType: "mining_arrival", payload: { oreUnits: 12 } }, 1_000,
  );
  assert.deepEqual(nested, flat);
});

test("an observation written before the salvage group gains it on the next fold", () => {
  // Older persisted observations have no salvage block at all. Reading through
  // it would throw on the first salvage event, so the fold backfills.
  const legacy = createEmptyObservation();
  delete legacy.salvage;
  applyObservationProjection(legacy, projectObservedEvent(
    { eventType: "salvage_recovery_delivered", payload: { units: 6 } }, 1_000,
  ));
  assert.equal(legacy.salvage.depositsDelivered, 1);
  assert.equal(legacy.salvage.unitsDelivered, 6);
});

test("applying a projection to nothing yields an observation holding just that event", () => {
  const result = applyObservationProjection(null, projectObservedEvent(
    { eventType: "job_created" }, 1_000,
  ));
  assert.equal(result.observedEvents, 1);
  assert.equal(result.freight.jobsCreated, 1);
});

test("applying an empty projection leaves the observation untouched", () => {
  const observation = buildObservationFromReceipts(RECEIPTS);
  const before = getObservationSnapshot(observation);
  applyObservationProjection(observation, null);
  assert.deepEqual(getObservationSnapshot(observation), before);
});

test("the snapshot derives outstanding pipeline quantities and floors them at zero", () => {
  const observation = buildObservationFromReceipts([
    receipt("cargo_reserved", { quantity: 100 }, { recordedAtMs: 1, occurredAtMs: 1 }),
    receipt("job_delivered", { quantity: 60 }, { recordedAtMs: 2, occurredAtMs: 2 }),
    receipt("job_closed", { status: "lost", quantity: 10 }, { recordedAtMs: 3, occurredAtMs: 3 }),
    receipt("procurement_order_placed", { quantity: 5, price: 1 },
      { recordedAtMs: 4, occurredAtMs: 4 }),
    receipt("procurement_fill", { quantity: 9, price: 1 }, { recordedAtMs: 5, occurredAtMs: 5 }),
  ]);
  const snapshot = getObservationSnapshot(observation);
  assert.equal(snapshot.pipeline.freightUnitsInTransit, 30);
  // More bought than requested is possible across a restart boundary; it must
  // read as zero unfilled, not as a negative backlog.
  assert.equal(snapshot.pipeline.procurementUnitsUnfilled, 0);
});

test("a completion observed without its start marks the job balance unreliable", () => {
  const observation = buildObservationFromReceipts([
    receipt("industry_job_completed", { activity: "manufacturing", quantity: 5 },
      { recordedAtMs: 1, occurredAtMs: 1 }),
  ]);
  const snapshot = getObservationSnapshot(observation);
  assert.equal(snapshot.coverage.manufacturingJobBalanceReliable, false);
  // Null, not a negative number: "we cannot know" is a different answer from
  // "minus one job is running".
  assert.equal(snapshot.pipeline.manufacturingJobsRunning, null);
  assert.deepEqual(snapshot.coverage.warnings, ["manufacturing_completion_predates_observed_start"]);
});

test("a balanced manufacturing history reports reliable coverage with no warnings", () => {
  const observation = buildObservationFromReceipts([
    receipt("industry_job_started", { activity: "manufacturing", quantity: 10 },
      { recordedAtMs: 1, occurredAtMs: 1 }),
    receipt("industry_job_started", { activity: "manufacturing", quantity: 4 },
      { recordedAtMs: 2, occurredAtMs: 2 }),
    receipt("industry_job_completed", { activity: "manufacturing", quantity: 10 },
      { recordedAtMs: 3, occurredAtMs: 3 }),
  ]);
  const snapshot = getObservationSnapshot(observation);
  assert.deepEqual(snapshot.coverage.warnings, []);
  assert.equal(snapshot.coverage.manufacturingJobBalanceReliable, true);
  assert.equal(snapshot.coverage.manufacturingUnitBalanceReliable, true);
  assert.equal(snapshot.pipeline.manufacturingJobsRunning, 1);
  assert.equal(snapshot.pipeline.manufacturingUnitsOutstanding, 4);
});

test("a start missing its quantity is reported as a historical coverage warning", () => {
  const observation = buildObservationFromReceipts([
    receipt("industry_job_started", { activity: "manufacturing" },
      { recordedAtMs: 1, occurredAtMs: 1 }),
  ]);
  const snapshot = getObservationSnapshot(observation);
  assert.deepEqual(snapshot.coverage.warnings, ["historical_manufacturing_starts_lack_quantity"]);
  assert.equal(snapshot.coverage.manufacturingUnitBalanceReliable, false);
  assert.equal(snapshot.pipeline.manufacturingUnitsOutstanding, null);
});

test("the snapshot is a copy, so mutating it cannot corrupt the live observation", () => {
  const observation = buildObservationFromReceipts(RECEIPTS);
  const snapshot = getObservationSnapshot(observation);
  snapshot.mining.arrivals = 999;
  snapshot.byEventType.mining_arrival = 999;
  assert.equal(observation.mining.arrivals, 1);
  assert.equal(observation.byEventType.mining_arrival, 1);
});

test("a snapshot of nothing is a well-formed zero snapshot rather than a crash", () => {
  const snapshot = getObservationSnapshot(null);
  assert.equal(snapshot.observedEvents, 0);
  assert.equal(snapshot.pipeline.freightUnitsInTransit, 0);
  assert.deepEqual(snapshot.coverage.warnings, []);
});
