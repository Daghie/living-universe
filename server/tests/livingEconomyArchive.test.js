"use strict";

// The archive module is deliberately free of the space runtime's require graph,
// so this runs in the fast lane without a game store or a generated world.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const archive = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyArchive",
));

const ACTIVE_JOB_STATES = new Set(["reserving", "in_transit", "delivery_pending"]);
const isActiveJob = (job) => Boolean(job && ACTIVE_JOB_STATES.has(String(job.status || "")));
const isUnresolvedEstateJob = (job) => Boolean(
  job && job.estateDelivery && (isActiveJob(job) || !job.estateCloseConfirmedAtMs),
);

const SPECS = archive.buildArchiveSpecs({ isUnresolvedEstateJob });
const specFor = (collection) => {
  const spec = SPECS.find((candidate) => candidate.collection === collection);
  assert.ok(spec, `no archive spec for ${collection}`);
  return spec;
};

const HOUR_MS = 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const DELAY_MS = 20 * 60 * 1000;
// Telemetry has reported everything up to half an hour ago.
const CAPTURED_THROUGH = NOW - (30 * 60 * 1000);
const opts = (overrides = {}) => ({
  nowMs: NOW,
  delayMs: DELAY_MS,
  capturedThroughMs: CAPTURED_THROUGH,
  isActiveJob,
  ...overrides,
});

function makeDeliveredJob(overrides = {}) {
  return {
    jobID: "living_job_1",
    kind: "station_freight",
    status: "delivered",
    completedAtMs: NOW - HOUR_MS,
    createdAtMs: NOW - (2 * HOUR_MS),
    reservedAtMs: NOW - (2 * HOUR_MS),
    lastUpdatedAtMs: NOW - HOUR_MS,
    sourceStationID: 60003760,
    destinationStationID: 60008494,
    typeID: 34,
    typeName: "Tritanium",
    quantity: 50_000,
    cargoVolume: 500,
    logisticsClass: "bulk",
    riskBand: "highsec",
    purchaseValue: 250_000,
    purchaseUnitPrice: 5,
    saleValue: 400_000,
    saleUnitPrice: 8,
    grossMargin: 150_000,
    marginPercent: 60,
    procurementOrderID: null,
    // everything below is drop-list material
    routeSpec: { routeID: "living_dynamic_1_2", systemIDs: [30000142, 30002187] },
    routeID: "living_dynamic_1_2",
    assignedFlightID: "living_flight_99",
    lastFreightProgressFingerprint: "60003760:60008494:34:50000",
    capacityUtilization: 0.82,
    priorityDemandUnitsByClass: { replacement: 12 },
    purchaseAccountingAtMs: NOW - (2 * HOUR_MS),
    saleAccountingAtMs: NOW - HOUR_MS,
    ...overrides,
  };
}

test("a reported, delivered job drops scaffolding and keeps its ledger", () => {
  const spec = specFor("jobs");
  const job = makeDeliveredJob();
  assert.equal(archive.isArchivable(job, spec, opts()), true);
  archive.archiveRecord(job, spec, NOW);

  for (const dropped of [
    "routeSpec", "routeID", "assignedFlightID", "lastFreightProgressFingerprint",
    "capacityUtilization", "priorityDemandUnitsByClass",
    "purchaseAccountingAtMs", "saleAccountingAtMs",
  ]) {
    assert.equal(dropped in job, false, `${dropped} should have been dropped`);
  }
  for (const kept of [
    "jobID", "kind", "status", "completedAtMs", "createdAtMs", "reservedAtMs",
    "sourceStationID", "destinationStationID", "typeID", "typeName", "quantity",
    "cargoVolume", "logisticsClass", "riskBand", "purchaseValue", "saleValue",
    "grossMargin",
  ]) {
    assert.equal(kept in job, true, `${kept} should have been kept`);
  }
  assert.equal(job[archive.ARCHIVED_AT_FIELD], NOW);
});

test("an in-flight job is never archived, however old", () => {
  const spec = specFor("jobs");
  const job = makeDeliveredJob({ status: "in_transit", completedAtMs: 0 });
  assert.equal(archive.isArchivable(job, spec, opts()), false);
});

test("a job inside the archive delay keeps its full shape", () => {
  const spec = specFor("jobs");
  const job = makeDeliveredJob({ completedAtMs: NOW - (5 * 60 * 1000) });
  assert.equal(archive.isArchivable(job, spec, opts()), false);
});

// The invariant that actually protects telemetry. Several dropped fields ARE
// read off finished records - industry inputs, deposit outputValuations,
// salvage outputs - but only inside (lastSnapshotAtMs, nowMs]. Archiving a
// record telemetry has not reported yet would silently change a snapshot.
test("a job telemetry has not reported yet is never archived", () => {
  const spec = specFor("jobs");
  // Finished long ago and well past the delay, but the last snapshot predates
  // it: this record is still owed a report.
  const job = makeDeliveredJob({ completedAtMs: NOW - HOUR_MS });
  assert.equal(
    archive.isArchivable(job, spec, opts({ capturedThroughMs: NOW - (2 * HOUR_MS) })),
    false,
    "a record finished after the last snapshot must wait for its report",
  );
  assert.equal(archive.isArchivable(job, spec, opts()), true);
});

test("an economy that has never captured telemetry archives nothing", () => {
  const spec = specFor("jobs");
  const job = makeDeliveredJob({ completedAtMs: NOW - (30 * 24 * HOUR_MS) });
  assert.equal(archive.isArchivable(job, spec, opts({ capturedThroughMs: 0 })), false);
});

test("#302 keeps complete Industry detail even after telemetry has reported it", () => {
  const spec = specFor("industryJobs");
  const job = { jobID: "LEI-00000001", status: "completed", completedAtMs: NOW - HOUR_MS,
    inputs: [{ typeID: 34, quantity: 123 }], pilotName: "Manufacturer", copyRuns: 10 };
  const before = JSON.stringify(job);
  assert.equal(archive.isArchivable(job, spec, opts()), false);
  assert.equal(JSON.stringify(job), before);
  assert.equal(spec.preserveFullDetail, true);
});

test("an estate delivery is exempt until its receipt is confirmed closed", () => {
  const spec = specFor("jobs");
  const open = makeDeliveredJob({
    estateDelivery: { reservationID: "living_job_1" },
    estateCloseConfirmedAtMs: 0,
  });
  assert.equal(archive.isArchivable(open, spec, opts()), false);

  const closed = makeDeliveredJob({
    estateDelivery: { reservationID: "living_job_1" },
    estateCloseConfirmedAtMs: NOW - HOUR_MS,
  });
  assert.equal(archive.isArchivable(closed, spec, opts()), true);
});

test("archiving is idempotent - a second pass does not touch the record", () => {
  const spec = specFor("jobs");
  const job = makeDeliveredJob();
  archive.archiveRecord(job, spec, NOW);
  const snapshot = JSON.stringify(job);
  assert.equal(archive.isArchivable(job, spec, opts({ nowMs: NOW + HOUR_MS })), false);
  assert.equal(JSON.stringify(job), snapshot);
});

// Fields read off records of ANY age, by readers with no window at all:
// formatLosses walks every replacement demand, summarizeRuntimeCollections
// counts by status, and pruneOldState decides deletion. These must survive
// archiving or something visibly breaks.
const UNWINDOWED_READS = {
  jobs: ["jobID", "status", "completedAtMs"],
  miningDeposits: ["depositID", "status", "deliveredAtMs"],
  industryJobs: ["jobID", "status", "completedAtMs"],
  salvageJobs: ["jobID", "status", "completedAtMs"],
  replacementDemands: [
    "demandID", "status", "fulfilledAtMs", "createdAtMs", "shipName",
    "requestedUnits", "fulfilledQuantities", "stationID", "encounterID",
  ],
};

for (const [collection, fields] of Object.entries(UNWINDOWED_READS)) {
  test(`${collection}: fields read at any age survive archiving`, () => {
    const spec = specFor(collection);
    for (const field of fields) {
      assert.equal(
        spec.dropFields.has(field),
        false,
        `${collection}.${field} is read without a time window but would be dropped`,
      );
    }
  });
}

// pruneOldState measures retention from these, so archiving must not remove the
// field that decides when a record is finally deleted.
test("every collection keeps the timestamp retention prunes on", () => {
  for (const spec of SPECS) {
    assert.equal(
      spec.dropFields.has(spec.finishedAtField),
      false,
      `${spec.collection}.${spec.finishedAtField} decides pruning and must survive`,
    );
  }
});

test("the archive marker is never itself on a drop-list", () => {
  for (const spec of SPECS) {
    assert.equal(spec.dropFields.has(archive.ARCHIVED_AT_FIELD), false);
  }
});

test("terminal predicates agree with the statuses each collection actually ends in", () => {
  assert.equal(specFor("miningDeposits").isTerminal({ status: "delivered" }), true);
  assert.equal(specFor("miningDeposits").isTerminal({ status: "pending" }), false);
  assert.equal(specFor("industryJobs").isTerminal({ status: "completed" }), true);
  assert.equal(specFor("industryJobs").isTerminal({ status: "running" }), false);
  assert.equal(specFor("salvageJobs").isTerminal({ status: "delivered" }), true);
  assert.equal(specFor("salvageJobs").isTerminal({ status: "outbound" }), false);
  assert.equal(specFor("replacementDemands").isTerminal({ status: "fulfilled" }), true);
  assert.equal(specFor("replacementDemands").isTerminal({ status: "pending" }), false);
});

test("a finished record with no finish timestamp waits rather than archiving early", () => {
  const spec = specFor("miningDeposits");
  const deposit = { depositID: "d1", status: "delivered" };
  assert.equal(archive.isArchivable(deposit, spec, opts()), false);
});
