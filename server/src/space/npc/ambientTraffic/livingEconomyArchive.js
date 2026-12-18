"use strict";

// Compacting finished economy records.
//
// The row-per-entity split fixed how MUCH a write costs. It did not change how
// many rows there are, or how big each one is. On the played world 8.4 MB of a
// 12 MB economy was finished history: 2,291 of 2,443 freight jobs delivered,
// 2,942 of 2,943 mining deposits delivered, 640 of 960 industry jobs completed.
//
// A delivered freight job is ~2,131 bytes, and roughly two thirds of that is
// scaffolding the simulation needed while the job was moving and will never
// read again - the route spec, the flight assignment, the progress fingerprint,
// the priority-demand weighting, the recovery signatures, the accounting
// latches. This module strips exactly those fields once a record is terminal,
// leaving identity, money and timestamps behind.
//
// WHAT MAKES IT SAFE. Telemetry is the only thing that reads a finished
// record's detail, and it reads a narrow window: every period builder in
// livingEconomyTelemetry.js spans (telemetry.lastSnapshotAtMs, nowMs]. Some of
// the fields dropped below ARE read that way - industry inputs feed
// inputUnitsConsumed, deposit outputValuations feed the mineral breakdown,
// salvage outputs feed the material tally - so "nothing reads this" would be
// the wrong claim. The right one is that telemetry has ALREADY read it and
// kept the totals: archiving is gated on telemetry.lastSnapshotAtMs, so a
// record is only compacted once a snapshot has reported it. Telemetry then
// carries the history forward as 24 rolled-up snapshots, four hours at the
// default ten-minute interval (the 1,008 / seven-day window it used to keep was
// a ~33 MB row rewritten whole every interval; see xeve.js).
//
// Measured on a copy of the played world: every period builder returns
// byte-identical output before and after a full archive pass.
//
// WHY A DROP-LIST AND NOT A KEEP-LIST. Same reasoning as buildMeta() in
// livingEconomySplitStorage.js: a keep-list silently discards any field added
// to a record later by someone who never read this file. A drop-list can only
// lose what it names. A forgotten field costs bytes, which is recoverable; a
// silently dropped one costs data.
//
// This does NOT change retention. Records still live for their full window
// (seven days for freight), they just stop carrying dead weight through it.

const ARCHIVED_AT_FIELD = "archivedAtMs";

// Terminal freight statuses are everything ACTIVE_JOB_STATES in
// livingEconomyRuntime.js is not. That set is passed in rather than duplicated
// here, so the two cannot drift apart.
const FREIGHT_DROP_FIELDS = Object.freeze([
  // Route: rebuilt from the station pair by livingEconomyRoutePlanner whenever
  // a live job needs it, and meaningless once the cargo has landed.
  "routeSpec",
  "routeID",
  "routeClass",
  "dynamicRoute",
  "jumps",
  "originalRouteID",
  "routeReplannedFromStationID",
  "routeRecoveryAttempts",
  "routeRecoveryDeferredAtMs",
  "routeRecoveryError",
  "lastRouteMismatchMetricSignature",
  // In-flight progress and stale-job recovery. recoverStaleFreightJobs filters
  // on status === "in_transit", so none of this is reachable for a finished job.
  "lastFreightProgressAtMs",
  "lastFreightProgressFingerprint",
  "freightRecoveryDeferralSignature",
  "freightRecoveryIssueDetectedAtMs",
  "freightRecoveryIssueSignature",
  "lastFreightRecoveryIssueSignature",
  "freightRecoveryResolvedAtMs",
  "staleRecoveryUnloadedAtMs",
  "staleRecoveryUnloadedAtStationID",
  // Carrier and capacity planning. The flight released this job when it
  // delivered; getFlightJob only resolves through flight.freightJobID.
  "assignedFlightID",
  "destinationName",
  "capacityUtilization",
  "cargoCapacityM3",
  "maximumCargoValueISK",
  "estimatedTravelMinutes",
  "sourceReservationStatus",
  "reservationAttempts",
  "deliveryAttempts",
  "reservationRecoveryError",
  "procurementError",
  "procurementQuantity",
  "sourceQuantityBefore",
  "sourceHubTier",
  "destinationHubTier",
  "unitPriceAnchor",
  "estimatedValue",
  // Demand weighting: inputs to choosing this job over another one, spent at
  // creation time.
  "priorityDemandUnits",
  "priorityDemandKinds",
  "priorityDemandClasses",
  "priorityDemandUnitsByClass",
  "priorityItemKinds",
  "replacementPriorityUnits",
  "oldestPriorityDemandAtMs",
  // Write-once accounting latches. Each guards a counter bump that already
  // happened ("if (job.purchaseAccountingAtMs) return false"). Dropping them is
  // only safe because an archived job is unreachable from every path that calls
  // those six functions - which is exactly what isTerminal plus the archive
  // delay guarantee. Unresolved estate jobs are never archived for this reason.
  "purchaseAccountingAtMs",
  "saleAccountingAtMs",
  "cargoReservationAccountingAtMs",
  "cargoDeliveryAccountingAtMs",
  "freightPriorityAssignmentAccountingAtMs",
  "freightPriorityDeliveryAccountingAtMs",
  "cargoLossAccountingAtMs",
  "lossAccountingAtMs",
  "lossAccountingReversedAtMs",
  "deliveryMetricAccountingAtMs",
]);

const MINING_DEPOSIT_DROP_FIELDS = Object.freeze([
  // buildMinerPeriod sums outputValuations in-period only; grossMarketValue,
  // oreUnits and oreVolumeM3 survive as the rolled-up totals.
  "outputValuations",
  "outputs",
  "ore",
  "creditedTypeIDs",
  "assignedFlightID",
  "refineryEfficiency",
  "accountingRecordedAtMs",
  "lastError",
]);

const INDUSTRY_JOB_DROP_FIELDS = Object.freeze([
  // Material reservations and the completion scheduler. getStatus only reads
  // endsAtMs for status === "running"; format() filters on isActiveJob.
  "inputs",
  "reservedInputTypeIDs",
  "ignoredTypeIDs",
  "nextCompletionAttemptAtMs",
  "endsAtMs",
  "durationSeconds",
  "timePerRunSeconds",
  "lastError",
  "adjustmentEpochMs",
  "adjustmentConflictAtMs",
  "adjustmentNamespaceVersion",
  "adjustmentNamespaceMigratedAtMs",
  // Denormalized display copies of live entities. blueprintTypeID and pilotID
  // stay, so the link back is intact.
  "blueprintName",
  "blueprintAssetID",
  "blueprintMaterialEfficiency",
  "blueprintTimeEfficiency",
  "blueprintRunsCommitted",
  "productQuantityPerRun",
  "pilotName",
  "activityGroup",
  "copyRuns",
  "targetLevel",
  "updatedAtMs",
]);

const SALVAGE_JOB_DROP_FIELDS = Object.freeze([
  // buildSalvagePeriod counts wrecks and sums outputs in-period only.
  "recoveredActorIDs",
  "claimedByPlayerActorIDs",
  "missingActorIDs",
  "outputs",
  "recoveryClaimedAtMs",
  "recoveryCompletesAtMs",
  "recoveryStartedAtMs",
  "recoveredSettlementAtMs",
  "returnsAtMs",
  "arrivesAtMs",
  "lastError",
]);

const REPLACEMENT_DEMAND_DROP_FIELDS = Object.freeze([
  // requirements is the fitting bill of materials - 4.1 KB of a 4.8 KB record.
  // formatLosses reports fulfilledQuantities against requestedUnits, both kept.
  "requirements",
  "missingActorIDs",
  "lastProgressAtMs",
  "flightID",
  "lastError",
  "fulfillmentValueAccountingAtMs",
  "adjustmentEpochMs",
  "adjustmentConflictAtMs",
  "adjustmentCollisionAtMs",
  "adjustmentCollisionEpoch",
  "adjustmentNamespaceVersion",
  "adjustmentNamespaceMigratedAtMs",
]);

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function statusIn(record, statuses) {
  return statuses.has(String(record && record.status || ""));
}

/**
 * The collections that accumulate finished records, and what "finished" means
 * for each. `finishedAtField` is the timestamp the archive delay is measured
 * from; a record missing it is treated as finished now, so it archives one
 * delay later rather than never.
 */
function buildArchiveSpecs({ isUnresolvedEstateJob }) {
  return Object.freeze([
    Object.freeze({
      collection: "jobs",
      finishedAtField: "completedAtMs",
      dropFields: new Set(FREIGHT_DROP_FIELDS),
      // Anything not in flight, except an estate delivery whose receipt
      // reconciliation has not closed yet - reconcileEstateDeliveryReceipts
      // still mutates those every pulse.
      isTerminal: (record, isActiveJob) => Boolean(
        record &&
        !isActiveJob(record) &&
        !isUnresolvedEstateJob(record),
      ),
    }),
    Object.freeze({
      collection: "miningDeposits",
      finishedAtField: "deliveredAtMs",
      dropFields: new Set(MINING_DEPOSIT_DROP_FIELDS),
      isTerminal: (record) => statusIn(record, new Set(["delivered"])),
    }),
    Object.freeze({
      collection: "industryJobs",
      // #302, owner 12 Oct: complete recent records, including inputs and the
      // worker/copy details. The Industry owner expires them after 24 hours.
      preserveFullDetail: true,
      finishedAtField: "completedAtMs",
      dropFields: new Set(INDUSTRY_JOB_DROP_FIELDS),
      isTerminal: (record) => statusIn(record, new Set(["completed", "failed"])),
    }),
    Object.freeze({
      collection: "salvageJobs",
      finishedAtField: "completedAtMs",
      dropFields: new Set(SALVAGE_JOB_DROP_FIELDS),
      isTerminal: (record) => statusIn(record, new Set(["delivered", "exhausted"])),
    }),
    Object.freeze({
      collection: "replacementDemands",
      finishedAtField: "fulfilledAtMs",
      dropFields: new Set(REPLACEMENT_DEMAND_DROP_FIELDS),
      isTerminal: (record) => statusIn(record, new Set(["fulfilled"])),
    }),
  ]);
}

function isArchived(record) {
  return Boolean(record) && hasOwn(record, ARCHIVED_AT_FIELD);
}

/**
 * Is this record finished, and has telemetry already reported it?
 *
 * Two conditions, and the second is the load-bearing one.
 *
 * capturedThroughMs is telemetry.lastSnapshotAtMs. Every period builder spans
 * (lastSnapshotAtMs, nowMs] via inPeriod(), so a record that finished at or
 * before that stamp can never appear in a future snapshot - telemetry has
 * already rolled it up and kept the totals. That makes "safe to compact" a
 * fact about what has been reported rather than a bet on how fast a pulse
 * runs, which matters because several fields (industry inputs, deposit
 * outputValuations, salvage outputs) ARE read off finished records, just only
 * inside that window. A brand-new economy has no snapshot yet, so nothing is
 * archived until the first capture lands.
 *
 * delayMs is a plain margin on top, so a record is not compacted the instant
 * the snapshot that reported it is written.
 */
function isArchivable(record, spec, options = {}) {
  const { nowMs, delayMs, capturedThroughMs, isActiveJob } = options;
  if (!record || typeof record !== "object") return false;
  if (spec.preserveFullDetail) return false;
  if (isArchived(record)) return false;
  if (!spec.isTerminal(record, isActiveJob)) return false;
  const capturedThrough = toFiniteNumber(capturedThroughMs, 0);
  if (capturedThrough <= 0) return false;
  const finishedAtMs = toFiniteNumber(record[spec.finishedAtField], nowMs);
  return finishedAtMs <= capturedThrough &&
    finishedAtMs <= nowMs - toFiniteNumber(delayMs, 0);
}

/**
 * Strip the named fields in place and stamp the record. In place rather than by
 * rebuilding so that anything still holding a reference to this object sees the
 * same view the store will.
 */
function archiveRecord(record, spec, nowMs) {
  let dropped = 0;
  for (const field of spec.dropFields) {
    if (!hasOwn(record, field)) continue;
    delete record[field];
    dropped += 1;
  }
  record[ARCHIVED_AT_FIELD] = nowMs;
  return dropped;
}

module.exports = {
  ARCHIVED_AT_FIELD,
  FREIGHT_DROP_FIELDS,
  MINING_DEPOSIT_DROP_FIELDS,
  INDUSTRY_JOB_DROP_FIELDS,
  SALVAGE_JOB_DROP_FIELDS,
  REPLACEMENT_DEMAND_DROP_FIELDS,
  archiveRecord,
  buildArchiveSpecs,
  isArchivable,
  isArchived,
};
