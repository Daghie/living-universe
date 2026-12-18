"use strict";

const { isPending: isPersistencePending } = require("../../../_secondary/persistencePending");

const fs = require("fs");
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const config = require(path.join(__dirname, "../../../config"));
// Ownership repository (strict): mutations are limited to the tables
// tableOwnership.js assigns to "in-space"; reads pass through unrestricted.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../../gameStore/tableRepository"));
const database = createTableRepository("in-space", { strict: true });
const log = require(path.join(__dirname, "../../../utils/logger"));
const telemetry = require(path.join(__dirname, "./livingEconomyTelemetry"));
const splitStorageModule = require(path.join(__dirname, "./livingEconomySplitStorage"));
const miningDemandWatchState = require(path.join(
  __dirname,
  "./livingEconomyMiningDemandWatch",
));

const manufacturerIdleState = require("../../../_secondary/manufacturerIdleState");

const TABLE_NAME = "npcRuntimeState";
const SOURCE_JOURNAL_TABLE_NAME = "livingEconomyEventJournal";
const ROOT_PATH = "/livingEconomy";
const SCHEMA_VERSION = 3;
const LEGACY_MAX_EVENT_ROWS = 250;
const X_EVE_MAX_EVENT_ROWS = 4096;
const X_EVE_RUNTIME_EVENT_ROWS = 512;
const SOURCE_EVENT_ID_PATTERN = /^LEE-(\d{8,})$/;

// One row per entity for the hot collections, small flat rows for the rest.
// normalizeState and buildDefaultState are hoisted declarations below; the
// storage layer owns the rows, this module still owns the state shape.
const splitStorage = splitStorageModule.createSplitStorage({
  database,
  tableName: TABLE_NAME,
  normalizeState: (raw) => normalizeState(raw),
  buildDefaultState: () => buildDefaultState(),
  log,
});

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function sourceJournalError(pathArg, reason) {
  const error = new Error(
    `Living Economy source journal is invalid at ${pathArg}: ${reason}`,
  );
  error.code = "LIVING_ECONOMY_SOURCE_JOURNAL_INVALID";
  error.path = pathArg;
  error.reason = reason;
  return error;
}

// Returns null when the journal is clean, or `{ nextEventNumber }` naming the
// counter to hoist to when `options.repairLaggingCounter` is set and the only
// thing wrong is a nextEventNumber that has fallen behind its own rows.
//
// That one inconsistency is repairable; nothing else in here is. Every other
// check describes a row that cannot be trusted -- a non-canonical ID, a
// duplicate, an ID out of order, a missing kind -- and for those, reseeding
// from the running state is the only honest answer. A lagging counter says
// nothing about the rows: they are canonical, unique and ordered, and moving
// the counter past the highest of them loses no event. Rejecting on it threw
// away 5,884 reconciled events on 2026-09-08 (meta said 3650, the table held
// LEE-00000001..LEE-00005884) while the caller's own merge, twenty lines into
// reconcileSourceJournal, already computed the same max+1 it needed.
//
// Write paths stay strict -- no option, still throws. A caller staging a
// counter behind its own event is the bug that makes this mess, and the write
// boundary is the last place that can still say so.
function validateSourceJournal(rawState, options = {}) {
  if (!Array.isArray(rawState.events)) {
    throw sourceJournalError("/events", "journal must be an array");
  }

  const seenEventIDs = new Set();
  let maximumEventNumber = 0;
  let previousEventNumber = 0;
  rawState.events.forEach((event, index) => {
    const eventPath = `/events/${index}`;
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw sourceJournalError(eventPath, "event must be an object");
    }
    const eventID = String(event.eventID == null ? "" : event.eventID);
    const eventIDMatch = SOURCE_EVENT_ID_PATTERN.exec(eventID);
    if (!eventIDMatch) {
      throw sourceJournalError(`${eventPath}/eventID`, "event ID is not canonical");
    }
    const eventNumber = Number(eventIDMatch[1]);
    if (
      !Number.isSafeInteger(eventNumber) ||
      eventNumber <= 0 ||
      eventID !== `LEE-${String(eventNumber).padStart(8, "0")}`
    ) {
      throw sourceJournalError(`${eventPath}/eventID`, "event number is invalid");
    }
    if (seenEventIDs.has(eventID)) {
      throw sourceJournalError(`${eventPath}/eventID`, "event ID is duplicated");
    }
    if (eventNumber <= previousEventNumber) {
      throw sourceJournalError(`${eventPath}/eventID`, "event IDs are out of order");
    }
    if (typeof event.kind !== "string" || event.kind.trim().length === 0) {
      throw sourceJournalError(`${eventPath}/kind`, "event kind is required");
    }
    if (!Number.isSafeInteger(event.occurredAtMs) || event.occurredAtMs < 0) {
      throw sourceJournalError(
        `${eventPath}/occurredAtMs`,
        "event timestamp must be a non-negative safe integer",
      );
    }
    seenEventIDs.add(eventID);
    maximumEventNumber = Math.max(maximumEventNumber, eventNumber);
    previousEventNumber = eventNumber;
  });

  if (
    rawState.events.length > 0 &&
    (!Number.isSafeInteger(rawState.createdAtMs) || rawState.createdAtMs <= 0)
  ) {
    throw sourceJournalError(
      "/createdAtMs",
      "a non-empty journal requires a positive source epoch",
    );
  }
  if (!Number.isSafeInteger(rawState.nextEventNumber) || rawState.nextEventNumber < 1) {
    throw sourceJournalError(
      "/nextEventNumber",
      "next event number must be a positive safe integer",
    );
  }
  if (rawState.nextEventNumber <= maximumEventNumber) {
    if (options.repairLaggingCounter !== true) {
      throw sourceJournalError(
        "/nextEventNumber",
        "next event number must be greater than every retained event",
      );
    }
    return { nextEventNumber: maximumEventNumber + 1 };
  }
  return null;
}

// Strict validation for the persisted *state* document, with the lagging
// counter hoisted rather than thrown. Boot reads this under strict:true, so a
// throw here is a server that will not start until someone deletes the store.
function repairLaggingCounterInPlace(state) {
  const repair = validateSourceJournal(state, { repairLaggingCounter: true });
  if (!repair) return false;
  log.warn(
    "[LivingEconomyState] The persisted state's next event number " +
    `(${state.nextEventNumber}) had fallen behind its own retained events; ` +
    `hoisting it to ${repair.nextEventNumber}. No events were dropped.`,
  );
  state.nextEventNumber = repair.nextEventNumber;
  return true;
}

function buildDefaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    catalogRevision: 1,
    industryT1AccessGrants: {},
    createdAtMs: 0,
    updatedAtMs: 0,
    nextJobNumber: 1,
    nextIndustryJobNumber: 1,
    nextIndustryPilotNumber: 1,
    nextIndustryBlueprintNumber: 1,
    nextReplacementDemandNumber: 1,
    nextCampaignDemandNumber: 1,
    nextSalvageJobNumber: 1,
    nextReprocessingRunNumber: 1,
    nextEventNumber: 1,
    lastPulseAtMs: 0,
    stageFailures: {},
    jobs: {},
    miningDeposits: {},
    // Both are small and short-lived — a reprocessing run settles within a
    // pulse or two, a mining demand is one row per corporation per ore — so
    // they ride in the meta row rather than taking a split collection each.
    reprocessingRuns: {},
    miningDemands: {},
    // How long each corporation:ore shortage has been standing. It is not a
    // demand -- it is the clock that decides whether one is worth raising, and
    // it must survive a restart or every shortage's age resets to zero and no
    // stock demand is ever raised at all. Each record can carry one clock per
    // scan scope because corporate procurement rotates while lowsec reserves
    // are checked every pulse.
    miningDemandWatch: {},
    stockInputWatch: {},
    // b22 R2 (Perf N10): NPC lines restocked in the last 48 h, one saved row each. Filled by the stage, only when the switch is on.
    npcRestockLines: {},
    // Where the stock input row budget stopped last pulse (one station ID per
    // class), so the next pulse starts at the next station.
    stockInputCursor: {},
    // Minerals refined for a factory request, earmarked for freight from the ore
    // dock to that factory (livingRefineEarmarks).
    refineEarmarks: {},
    events: [],
    productionClocks: {},
    industryJobs: {},
    industryDailyTotals: {},
    industryHistory: null,
    factionShipCopies: null,
    industryPilots: {},
    industryBlueprints: {},
    industryWorkforceSeededAtMs: 0,
    industryWorkforceEmployerPolicyRevision: 0,
    industryCareerCoverage: null,
    manufacturerIdentityBridge: null,
    manufacturerResearchSkillPolicy: null,
    replacementDemands: {},
    campaignDemands: {},
    factionShipyardSeedCounters: {},
    salvageSites: {},
    salvageJobs: {},
    procurement: {
      lastReviewAtMs: 0,
      corporations: {},
      orders: {},
    },
    telemetry: telemetry.buildDefaultTelemetryState(),
    metrics: {
      jobsCreated: 0,
      jobsDelivered: 0,
      jobsLost: 0,
      jobsCancelled: 0,
      unitsReserved: 0,
      unitsDelivered: 0,
      unitsLost: 0,
      cargoVolumeReservedM3: 0,
      cargoVolumeDeliveredM3: 0,
      cargoVolumeLostM3: 0,
      jobsByLogisticsClass: {},
      deliveredByLogisticsClass: {},
      lostByLogisticsClass: {},
      unitsProduced: 0,
      productionRuns: 0,
      industryJobsInstalled: 0,
      industryJobsCompleted: 0,
      industryInputUnitsConsumed: 0,
      industryInputValueISK: 0,
      industryOutputUnitsProduced: 0,
      industryOutputValueISK: 0,
      industryAdjustmentNamespaceMigrations: 0,
      industryAdjustmentConflictsQuarantined: 0,
      industryBlueprintSecondsScheduled: 0,
      industryPilotsCreated: 0,
      industryBlueprintOriginalsAcquired: 0,
      industryBlueprintCopiesCreated: 0,
      industryBlueprintCopyRunsCreated: 0,
      industryBlueprintCopyRunsConsumed: 0,
      industryMaterialResearchJobsCompleted: 0,
      industryTimeResearchJobsCompleted: 0,
      marketAdjustments: 0,
      failedAdjustments: 0,
      reprices: 0,
      miningRuns: 0,
      oreUnitsMined: 0,
      oreVolumeMinedM3: 0,
      mineralUnitsRefined: 0,
      oreReprocessingRunsPlanned: 0,
      oreReprocessingRunsSettled: 0,
      oreReprocessingRunsQuarantined: 0,
      oreReprocessingAdjustmentCollisionRetries: 0,
      oreUnitsReprocessed: 0,
      mineralUnitsReprocessed: 0,
      miningDemandsRaised: 0,
      miningStockDemandsRaised: 0,
      miningDemandMissionsAccepted: 0,
      miningDepositsDelivered: 0,
      miningDepositSettlementFailures: 0,
      miningRefineAdjustmentCollisionRetries: 0,
      miningDepositsQuarantined: 0,
      miningDepositsHeld: 0,
      minerGrossMarketValue: 0,
      traderSpend: 0,
      traderRevenue: 0,
      traderGrossMargin: 0,
      traderCargoLossValue: 0,
      traderJobsValued: 0,
      procurementOrdersPlaced: 0,
      procurementOrdersRepriced: 0,
      procurementOrdersCancelled: 0,
      procurementUnitsBought: 0,
      procurementIskSpent: 0,
      procurementPlayerUnitsBought: 0,
      procurementPlayerIskSpent: 0,
      procurementWarSubsidyISK: 0,
      dynamicRoutesAssigned: 0,
      freightRepositionsAssigned: 0,
      freightRepositionsCompleted: 0,
      freightRepositionsAbandoned: 0,
      freightRepositionJumps: 0,
      replacementFreightJobsAssigned: 0,
      replacementFreightJobsDelivered: 0,
      replacementFreightUnitsAssigned: 0,
      replacementFreightUnitsDelivered: 0,
      replacementDirectFreightUnitsDelivered: 0,
      replacementInputFreightUnitsDelivered: 0,
      generalFreightJobsAssigned: 0,
      generalFreightJobsDelivered: 0,
      replacementFreightRepositionsAssigned: 0,
      replacementFreightRepositionsCompleted: 0,
      replacementFreightRepositionsAbandoned: 0,
      staleFreightJobsDetected: 0,
      freightRouteMismatchesDetected: 0,
      freightRoutesRecovered: 0,
      freightRoutesReplanned: 0,
      freightProgressWakeups: 0,
      freightRecoveryDeferred: 0,
      freightRecoveryUnloads: 0,
      freightRecoveryUnitsUnloaded: 0,
      freightRecoveryFailures: 0,
      replacementDemandsCreated: 0,
      replacementDemandsFulfilled: 0,
      replacementUnitsRequested: 0,
      replacementUnitsFulfilled: 0,
      replacementValueISK: 0,
      replacementValueFulfilledISK: 0,
      replacementHullValueISK: 0,
      replacementFittingValueISK: 0,
      replacementHullLosses: 0,
      replacementHullLossesByType: {},
      replacementDemandValidationFailures: 0,
      replacementRequirementUnitsRejected: 0,
      replacementDemandLinksReconciled: 0,
      replacementAdjustmentNamespaceMigrations: 0,
      replacementAdjustmentCollisionRetries: 0,
      freightJobCapSaturatedPulses: 0,
      industryInstallBudgetSaturatedPulses: 0,
      industryCandidatesSkippedNoWorker: 0,
      industryStationsSkippedNoWorker: 0,
      factionShipyardHullsSeeded: 0,
      factionShipyardSeedFailures: 0,
      factionShipyardSeedCollisionRetries: 0,
      factionSmugglerHullsDelivered: 0,
      campaignDemandsCreated: 0,
      campaignDemandsFulfilled: 0,
      campaignUnitsRequested: 0,
      campaignUnitsConsumed: 0,
      campaignSupplyValueISK: 0,
      campaignAdjustmentNamespaceMigrations: 0,
      campaignAdjustmentConflictsQuarantined: 0,
      salvageSitesCreated: 0,
      salvageJobsCreated: 0,
      salvageJobsCompleted: 0,
      salvageJobsExhausted: 0,
      salvageWrecksRecovered: 0,
      salvageWrecksClaimedByPlayers: 0,
      salvageUnitsRecovered: 0,
      salvageDepositsDelivered: 0,
    },
  };
}

function resetReplacementAdjustmentConflicts(demands) {
  // Replacement collisions heal via namespace promotion and epoch salting;
  // unlike campaign and industry, "adjustment_conflict" is not a valid
  // terminal status for a replacement demand (it would strand the held
  // flight forever). Any persisted conflict row returns to pending.
  for (const demand of Object.values(demands)) {
    if (String(demand && demand.status || "") !== "adjustment_conflict") {
      continue;
    }
    demand.status = "pending";
    demand.lastError = null;
  }
  return demands;
}

function normalizeState(rawState) {
  const defaults = buildDefaultState();
  const raw = rawState && typeof rawState === "object" ? rawState : {};
  return {
    ...defaults,
    ...cloneValue(raw),
    nextJobNumber: Math.max(1, Math.trunc(Number(raw.nextJobNumber) || 1)),
    nextIndustryJobNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextIndustryJobNumber) || 1),
    ),
    nextIndustryPilotNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextIndustryPilotNumber) || 1),
    ),
    nextIndustryBlueprintNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextIndustryBlueprintNumber) || 1),
    ),
    nextReplacementDemandNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextReplacementDemandNumber) || 1),
    ),
    nextCampaignDemandNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextCampaignDemandNumber) || 1),
    ),
    nextSalvageJobNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextSalvageJobNumber) || 1),
    ),
    nextReprocessingRunNumber: Math.max(
      1,
      Math.trunc(Number(raw.nextReprocessingRunNumber) || 1),
    ),
    nextEventNumber: Math.max(1, Math.trunc(Number(raw.nextEventNumber) || 1)),
    jobs: raw.jobs && typeof raw.jobs === "object" ? cloneValue(raw.jobs) : {},
    reprocessingRuns:
      raw.reprocessingRuns && typeof raw.reprocessingRuns === "object"
        ? cloneValue(raw.reprocessingRuns)
        : {},
    miningDemands:
      raw.miningDemands && typeof raw.miningDemands === "object"
        ? cloneValue(raw.miningDemands)
        : {},
    miningDemandWatch: miningDemandWatchState.normalizeWatch(raw.miningDemandWatch),
    stockInputWatch: require(path.join(__dirname, "./livingStockInputWatch")).normalizeWatch(raw.stockInputWatch),
    npcRestockLines: require("../../../_secondary/factionMarkets/npcRestock").normalizeLines(raw.npcRestockLines),
    ...(raw.npcRestock ? { npcRestock: require("../../../_secondary/factionMarkets/npcRestock").normalizeState(raw.npcRestock) } : {}),
    stockInputCursor: require(path.join(__dirname, "./livingStockInputWatch")).normalizeCursor(raw.stockInputCursor),
    refineEarmarks: require(path.join(__dirname, "./livingRefineEarmarks")).normalize(raw.refineEarmarks),
    miningDeposits:
      raw.miningDeposits && typeof raw.miningDeposits === "object"
        ? cloneValue(raw.miningDeposits)
        : {},
    events: Array.isArray(raw.events)
      ? cloneValue(raw.events).slice(-(
        config.xEveEnabled === true
          ? X_EVE_RUNTIME_EVENT_ROWS
          : LEGACY_MAX_EVENT_ROWS
      ))
      : [],
    productionClocks:
      raw.productionClocks && typeof raw.productionClocks === "object"
        ? cloneValue(raw.productionClocks)
        : {},
    industryJobs:
      raw.industryJobs && typeof raw.industryJobs === "object"
        ? cloneValue(raw.industryJobs)
        : {},
    industryDailyTotals: raw.industryDailyTotals && typeof raw.industryDailyTotals === "object"
      ? cloneValue(raw.industryDailyTotals) : {},
    industryHistory: raw.industryHistory && typeof raw.industryHistory === "object"
      ? cloneValue(raw.industryHistory) : null,
    factionShipCopies: raw.factionShipCopies && typeof raw.factionShipCopies === "object"
      ? cloneValue(raw.factionShipCopies) : null,
    industryPilots:
      raw.industryPilots && typeof raw.industryPilots === "object"
        ? Object.fromEntries(Object.entries(cloneValue(raw.industryPilots)).map(([id, row]) =>
          [id, manufacturerIdleState.normalize(row)]))
        : {},
    industryBlueprints:
      raw.industryBlueprints && typeof raw.industryBlueprints === "object"
        ? cloneValue(raw.industryBlueprints)
        : {},
    industryWorkforceSeededAtMs: Math.max(
      0,
      Number(raw.industryWorkforceSeededAtMs) || 0,
    ),
    industryWorkforceEmployerPolicyRevision: Math.max(
      0, Math.trunc(Number(raw.industryWorkforceEmployerPolicyRevision) || 0),
    ),
    industryCareerCoverage:
      raw.industryCareerCoverage && typeof raw.industryCareerCoverage === "object" &&
      !Array.isArray(raw.industryCareerCoverage)
        ? cloneValue(raw.industryCareerCoverage)
        : null,
    manufacturerIdentityBridge:
      raw.manufacturerIdentityBridge &&
      typeof raw.manufacturerIdentityBridge === "object" &&
      !Array.isArray(raw.manufacturerIdentityBridge)
        ? cloneValue(raw.manufacturerIdentityBridge)
        : null,
    manufacturerResearchSkillPolicy:
      raw.manufacturerResearchSkillPolicy &&
      typeof raw.manufacturerResearchSkillPolicy === "object" &&
      !Array.isArray(raw.manufacturerResearchSkillPolicy)
        ? cloneValue(raw.manufacturerResearchSkillPolicy)
        : null,
    replacementDemands: resetReplacementAdjustmentConflicts(
      raw.replacementDemands && typeof raw.replacementDemands === "object"
        ? cloneValue(raw.replacementDemands)
        : {},
    ),
    campaignDemands:
      raw.campaignDemands && typeof raw.campaignDemands === "object"
        ? cloneValue(raw.campaignDemands)
        : {},
    factionShipyardSeedCounters:
      raw.factionShipyardSeedCounters &&
      typeof raw.factionShipyardSeedCounters === "object"
        ? cloneValue(raw.factionShipyardSeedCounters)
        : {},
    salvageSites:
      raw.salvageSites && typeof raw.salvageSites === "object"
        ? cloneValue(raw.salvageSites)
        : {},
    salvageJobs:
      raw.salvageJobs && typeof raw.salvageJobs === "object"
        ? cloneValue(raw.salvageJobs)
        : {},
    procurement: {
      ...defaults.procurement,
      ...(raw.procurement && typeof raw.procurement === "object"
        ? cloneValue(raw.procurement)
        : {}),
      corporations:
        raw.procurement && raw.procurement.corporations &&
        typeof raw.procurement.corporations === "object"
          ? cloneValue(raw.procurement.corporations)
          : {},
      orders:
        raw.procurement && raw.procurement.orders &&
        typeof raw.procurement.orders === "object"
          ? cloneValue(raw.procurement.orders)
          : {},
    },
    telemetry: telemetry.normalizeTelemetryState(raw.telemetry),
    metrics: {
      ...defaults.metrics,
      ...(raw.metrics && typeof raw.metrics === "object" ? cloneValue(raw.metrics) : {}),
    },
  };
}

function diagnosticsDirectory() {
  return process.env.EVEJS_GAMESTORE_DATA_DIR
    ? path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR, "..", "diagnostics")
    : path.join(__dirname, "../../../../..", "_local", "diagnostics");
}

// A rebuild-from-defaults wipes the replacement backlog, releases every held
// flight, and silently invalidates any in-progress observation — it has struck
// three times (2026-07-27) on stress-boot/abort cycles. It must never again be
// silent: log at ERROR with an unmistakable marker, and preserve whatever
// document was rejected so the root cause can be diagnosed after the fact.
function reportDefaultStateRebuild(reason, rejectedData) {
  try {
    log.error(
      "[LivingEconomyState] REBUILDING FROM DEFAULTS — the persisted living-economy " +
      `state was unusable (${reason}). The replacement backlog and economy metrics ` +
      "reset; universe state, accounts, and market stock are unaffected.",
    );
  } catch (error) {
    /* logging must never block the fallback */
  }
  if (rejectedData === undefined || rejectedData === null) return;
  try {
    const diagnosticsDir = diagnosticsDirectory();
    fs.mkdirSync(diagnosticsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rejectedPath = path.join(
      diagnosticsDir,
      `living-economy-rejected-state-${stamp}.json`,
    );
    fs.writeFileSync(rejectedPath, JSON.stringify(rejectedData, null, 2), "utf8");
    log.error(`[LivingEconomyState] Rejected state document preserved at ${rejectedPath}`);
  } catch (error) {
    try {
      log.error(
        `[LivingEconomyState] Failed to preserve the rejected state document: ${error.message}`,
      );
    } catch (ignored) {
      /* best-effort */
    }
  }
}

// A durable journal that fails validation cannot be repaired by reading it
// again: every later boot repeats the same rejection, so the server never
// reaches its first tick. Preserve the raw rows for diagnosis so the caller can
// reseed. Returns the path written, or null.
//
// The case this was written for — 2026-08-22, a fresh source epoch appending one
// event on top of the previous epoch's 4,096 retained rows, leaving
// nextEventNumber below every stored event ID — no longer reaches here:
// validateSourceJournal hoists a lagging counter on the read paths instead. What
// still reaches here is a journal whose *rows* cannot be trusted, and for those
// reseeding really is the only answer.
function preserveRejectedSourceJournal(reason) {
  try {
    log.error(
      "[LivingEconomyState] REJECTING THE PERSISTED SOURCE JOURNAL — it failed " +
      `validation (${reason}). Unreconciled Living Economy events are dropped and ` +
      "the journal is reseeded from the running state; accounts and market stock " +
      "are unaffected.",
    );
  } catch (error) {
    /* logging must never block the repair */
  }
  try {
    const metaResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/meta");
    const eventsResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/eventsByID");
    const diagnosticsDir = diagnosticsDirectory();
    fs.mkdirSync(diagnosticsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rejectedPath = path.join(
      diagnosticsDir,
      `living-economy-rejected-journal-${stamp}.json`,
    );
    fs.writeFileSync(rejectedPath, JSON.stringify({
      reason: String(reason || "UNKNOWN"),
      meta: metaResult && metaResult.success === true ? metaResult.data : null,
      eventsByID: eventsResult && eventsResult.success === true ? eventsResult.data : null,
    }, null, 2), "utf8");
    log.error(`[LivingEconomyState] Rejected source journal preserved at ${rejectedPath}`);
    return rejectedPath;
  } catch (error) {
    try {
      log.error(
        `[LivingEconomyState] Failed to preserve the rejected source journal: ${error.message}`,
      );
    } catch (ignored) {
      /* best-effort */
    }
    return null;
  }
}

// The split snapshot is the authority when it is present and valid. The legacy
// /livingEconomy blob is still read - as the migration source on the first boot
// after the upgrade, and as the answer if an older build wrote it more recently
// than the split snapshot - but it is never written again once the split exists.
function readState(options = {}) {
  const snapshot = splitStorage.readSnapshot(ROOT_PATH);
  if (snapshot.source === "refused") {
    // A save torn between two row layouts. Starting from defaults or the legacy copy would let the
    // next save overwrite the real economy: the economy does not start (and writes nothing).
    const error = new Error(`LIVING_ECONOMY_ROW_SPLIT_TORN: ${snapshot.reason}`);
    error.code = "LIVING_ECONOMY_ROW_SPLIT_TORN";
    throw error;
  }
  if (snapshot.source === "v2") {
    if (options.strict === true) {
      repairLaggingCounterInPlace(snapshot.state);
    }
    return snapshot.state;
  }
  if (snapshot.source === "default") {
    return buildDefaultState();
  }
  const raw = snapshot.state;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (options.strict === true) {
      const error = new Error("LIVING_ECONOMY_STATE_INVALID");
      error.code = "LIVING_ECONOMY_STATE_INVALID";
      throw error;
    }
    reportDefaultStateRebuild(
      `document shape invalid: ${Array.isArray(raw) ? "array" : typeof raw}`,
      raw,
    );
    return buildDefaultState();
  }
  if (options.strict === true) {
    repairLaggingCounterInPlace(raw);
  }
  return normalizeState(raw);
}

function writeState(state, options = {}) {
  const nextState = options.borrowReference === true && state && typeof state === "object"
    ? state
    : options.trustedNormalizedState === true
    ? cloneValue(state)
    : normalizeState(state);
  nextState.schemaVersion = SCHEMA_VERSION;
  return splitStorage.writeState(nextState, options, ROOT_PATH);
}

function readSourceJournal(options = {}) {
  const metaResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/meta");
  const eventsResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/eventsByID");
  const missing = (result) => result && ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(
    result.errorMsg,
  );
  if (missing(metaResult) && missing(eventsResult)) {
    return { exists: false, sourceEpochMs: 0, nextEventNumber: 1, events: [] };
  }
  if (!metaResult || metaResult.success !== true || !eventsResult || eventsResult.success !== true) {
    const error = sourceJournalError(
      "/",
      metaResult && metaResult.errorMsg || eventsResult && eventsResult.errorMsg ||
        "journal rows are incomplete",
    );
    if (options.strict === true) throw error;
    return { exists: false, sourceEpochMs: 0, nextEventNumber: 1, events: [] };
  }
  const meta = metaResult.data;
  const eventsByID = eventsResult.data;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw sourceJournalError("/meta", "metadata must be an object");
  }
  if (!eventsByID || typeof eventsByID !== "object" || Array.isArray(eventsByID)) {
    throw sourceJournalError("/eventsByID", "event rows must be an object");
  }
  const events = Object.entries(eventsByID)
    .map(([eventID, event]) => {
      if (!event || typeof event !== "object" || event.eventID !== eventID) {
        throw sourceJournalError(`/eventsByID/${eventID}`, "event key does not match eventID");
      }
      return cloneValue(event);
    })
    .sort((left, right) => {
      const leftMatch = SOURCE_EVENT_ID_PATTERN.exec(String(left.eventID || ""));
      const rightMatch = SOURCE_EVENT_ID_PATTERN.exec(String(right.eventID || ""));
      return Number(leftMatch && leftMatch[1] || 0) - Number(rightMatch && rightMatch[1] || 0);
    });
  const snapshot = {
    createdAtMs: Number(meta.sourceEpochMs),
    nextEventNumber: Number(meta.nextEventNumber),
    events,
  };
  const repair = validateSourceJournal(snapshot, { repairLaggingCounter: true });
  if (repair) {
    log.warn(
      "[LivingEconomyState] The stored source journal's next event number " +
      `(${snapshot.nextEventNumber}) had fallen behind its own rows; hoisting it ` +
      `to ${repair.nextEventNumber} and keeping all ${events.length} retained ` +
      "event(s). The journal was NOT reseeded.",
    );
    snapshot.nextEventNumber = repair.nextEventNumber;
  }
  return {
    exists: true,
    // Tells reconcileSourceJournal to write the hoisted counter back even when
    // its merge lands on the same number. Without it the repair happens in
    // memory on every boot for the life of the store and the rows keep leading
    // a counter that never catches up.
    repaired: Boolean(repair),
    sourceEpochMs: snapshot.createdAtMs,
    nextEventNumber: snapshot.nextEventNumber,
    events,
  };
}

function replaceSourceJournal(state, options = {}) {
  const snapshot = {
    createdAtMs: Number(state && state.createdAtMs),
    nextEventNumber: Number(state && state.nextEventNumber),
    events: cloneValue(state && state.events || []),
  };
  validateSourceJournal(snapshot);
  const eventsByID = Object.fromEntries(snapshot.events.map((event) => [event.eventID, event]));
  const existingResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/eventsByID");
  const existingMissing = existingResult && ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(
    existingResult.errorMsg,
  );
  if (
    !existingMissing &&
    (!existingResult || existingResult.success !== true ||
      !existingResult.data || typeof existingResult.data !== "object" ||
      Array.isArray(existingResult.data))
  ) {
    return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_JOURNAL_READ_FAILED" };
  }
  const existingEventIDs = existingMissing ? [] : Object.keys(existingResult.data);
  for (const eventID of existingEventIDs) {
    if (Object.prototype.hasOwnProperty.call(eventsByID, eventID)) continue;
    const removeResult = database.remove(
      SOURCE_JOURNAL_TABLE_NAME,
      `/eventsByID/${eventID}`,
    );
    if (!removeResult || removeResult.success !== true) return removeResult;
  }
  if (snapshot.events.length === 0 && existingMissing) {
    const containerResult = database.write(SOURCE_JOURNAL_TABLE_NAME, "/eventsByID", {});
    if (!containerResult || containerResult.success !== true) return containerResult;
  }
  for (const event of snapshot.events) {
    const eventResult = database.write(
      SOURCE_JOURNAL_TABLE_NAME,
      `/eventsByID/${event.eventID}`,
      event,
    );
    if (!eventResult || eventResult.success !== true) return eventResult;
  }
  const metaResult = database.write(SOURCE_JOURNAL_TABLE_NAME, "/meta", {
    schemaVersion: 1,
    sourceEpochMs: snapshot.createdAtMs,
    nextEventNumber: snapshot.nextEventNumber,
    updatedAtMs: Math.max(0, Math.trunc(Number(options.nowMs) || simNow())),
  });
  if (!metaResult || metaResult.success !== true) return metaResult;
  if (options.durable === true) {
    return database.flushTableSync(SOURCE_JOURNAL_TABLE_NAME);
  }
  return { success: true, events: snapshot.events.length };
}

// Refuses a `/meta` write that would move the counter backwards inside one
// source epoch. Returns null when the write may proceed, or a failure result.
//
// This is the hole that produced the 2026-09-08 store (meta 3650 against rows
// LEE-00000001..LEE-00005884). appendSourceEvent's own validation only ever saw
// a snapshot of the ONE event it was staging, so "next event number must be
// greater than every retained event" meant greater than that single event --
// never greater than what /meta or the table already held. A caller whose
// in-memory counter had regressed therefore wrote the lower number straight
// over the higher one, and did it while re-minting an event ID the table
// already had: the `/eventsByID/<id>` write below overwrites rather than
// appends, and the caller's prune (`eventNumber > X_EVE_MAX_EVENT_ROWS`) does
// not fire on a low counter, which is why nothing was pruned and the rows above
// the counter survived as orphans.
//
// That regression can start anywhere -- a stale state document, a restored
// snapshot, a test harness installing a hand-built state. The journal cannot
// stop it from happening in memory. It can stop it from becoming durable, and
// this is the only place that sees both numbers.
//
// A fresh epoch legitimately restarts at 1, so the guard is scoped to an
// unchanged epoch. An epoch that moves *backwards* is its own fault and is
// refused too: it would let a stale process overwrite a newer epoch's journal.
function rejectSourceCounterRegression(snapshot) {
  const metaResult = database.read(SOURCE_JOURNAL_TABLE_NAME, "/meta");
  if (!metaResult || metaResult.success !== true) return null;
  const stored = metaResult.data;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const storedEpochMs = Number(stored.sourceEpochMs);
  if (!Number.isSafeInteger(storedEpochMs) || storedEpochMs <= 0) return null;
  if (storedEpochMs > snapshot.createdAtMs) {
    log.error(
      "[LivingEconomyState] REFUSING A SOURCE JOURNAL APPEND — the caller's source " +
      `epoch (${snapshot.createdAtMs}) is older than the stored one ` +
      `(${storedEpochMs}). A stale process must not overwrite a newer epoch's journal.`,
    );
    return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_EPOCH_REGRESSION" };
  }
  if (storedEpochMs < snapshot.createdAtMs) return null;
  const storedNextEventNumber = Number(stored.nextEventNumber);
  if (!Number.isSafeInteger(storedNextEventNumber)) return null;
  if (snapshot.nextEventNumber < storedNextEventNumber) {
    log.error(
      "[LivingEconomyState] REFUSING A SOURCE JOURNAL APPEND — the caller's next " +
      `event number (${snapshot.nextEventNumber}) is behind the stored one ` +
      `(${storedNextEventNumber}) in the same epoch (${storedEpochMs}). Letting it ` +
      "through would re-mint event IDs the journal already holds and orphan every " +
      "row above the counter.",
    );
    return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_COUNTER_REGRESSION" };
  }
  return null;
}

function appendSourceEvent(event, options = {}) {
  const snapshot = {
    createdAtMs: Number(options.sourceEpochMs),
    nextEventNumber: Number(options.nextEventNumber),
    events: [cloneValue(event)],
  };
  validateSourceJournal(snapshot);
  const regression = rejectSourceCounterRegression(snapshot);
  if (regression) return regression;
  const writeResult = database.write(
    SOURCE_JOURNAL_TABLE_NAME,
    `/eventsByID/${event.eventID}`,
    event,
  );
  if (!writeResult || writeResult.success !== true) return writeResult;
  for (const eventID of Array.isArray(options.removedEventIDs) ? options.removedEventIDs : []) {
    if (!SOURCE_EVENT_ID_PATTERN.test(String(eventID || ""))) {
      return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_EVENT_ID_INVALID" };
    }
    const removeResult = database.remove(
      SOURCE_JOURNAL_TABLE_NAME,
      `/eventsByID/${eventID}`,
    );
    if (
      !removeResult ||
      (removeResult.success !== true && removeResult.errorMsg !== "ENTRY_NOT_FOUND")
    ) {
      return removeResult;
    }
  }
  return database.write(SOURCE_JOURNAL_TABLE_NAME, "/meta", {
    schemaVersion: 1,
    sourceEpochMs: snapshot.createdAtMs,
    nextEventNumber: snapshot.nextEventNumber,
    updatedAtMs: Math.max(0, Math.trunc(Number(options.nowMs) || simNow())),
  });
}

// #438: the event reached its ack (or failed hard), so its row stops being a pending producer intent. Removes only the
// producerKey member; a row that is already gone or has no key is fine.
function clearSourceEventIntent(eventID) {
  if (!SOURCE_EVENT_ID_PATTERN.test(String(eventID || ""))) return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_EVENT_ID_INVALID" };
  const result = database.remove(SOURCE_JOURNAL_TABLE_NAME, `/eventsByID/${eventID}/producerKey`);
  return result && (result.success === true || result.errorMsg === "ENTRY_NOT_FOUND") ? { success: true } : result;
}

// b24 epoch-ack window: a pending fence stores the mark (batches taken, in flight included);
// the epoch read later must pass it. Storing the epoch let an OLDER in-flight batch's ack pass.
function journalMarkOf(table) {
  return typeof database.getTableJournalMark === "function"
    ? database.getTableJournalMark(table) : database.getTableJournalEpoch?.(table);
}

function flushSourceJournalDurably(options = {}) {
  // Tick source records stay behind their own queued receipt; a blocked source
  // must never move the wait to a synchronous fallback on the shared writer.
  if (options.background !== false || options.tick === true) {
    const epoch = journalMarkOf(SOURCE_JOURNAL_TABLE_NAME);
    const result = database.flushTableAsync(SOURCE_JOURNAL_TABLE_NAME, { queue: true, syncFallback: false });
    if (result?.success === true && (result.blocked === true || result.pendingDirty === true) ||
        isPersistencePending(result)) {
      return { ...result, success: false, pending: true, busy: true, table: SOURCE_JOURNAL_TABLE_NAME, epoch };
    }
    return result;
  }
  return database.flushTableSync(SOURCE_JOURNAL_TABLE_NAME, { caller: options.caller || "economy.source-admin" });
}

function flushDurably(options = {}) {
  // Durable on return, which the X-Eve rejection backup and every faction
  // checkpoint depend on: stock moves only after its source record is on disk.
  // The handoff's journal insert is synchronous, so an accepted handoff already
  // is; only one blocked behind the worker's in-flight batch falls back to the
  // synchronous reconcile, instead of every checkpoint applying the 4.2 MB
  // telemetry row on the tick's thread.
  if (typeof database.flushTableAsync === "function") {
    const handoff = database.flushTableAsync(TABLE_NAME);
    if (handoff && handoff.success === true && handoff.blocked !== true && handoff.pendingDirty !== true) {
      return handoff;
    }
  }
  return database.flushTableSync(TABLE_NAME, options);
}

// #272: hand the staged rows to the journal without reconciling the worker's
// in-flight batch on the tick thread. Durable now when the handoff landed;
// otherwise `pending` with the journal epoch it waits past (see
// isStagedDurable). Without the queue switch or the epoch API this is the
// synchronous flushDurably, so a caller never mistakes a pending save for done.
function stageDurably() {
  return stageTable(TABLE_NAME, flushDurably);
}

function isStagingEnabled() {
  return typeof database.getTableJournalEpoch === "function" && typeof database.flushTableAsync === "function" &&
    database.isDurableFenceQueueEnabled?.() === true;
}

function stageTable(table, syncFlush) {
  if (!isStagingEnabled()) {
    return syncFlush();
  }
  const epoch = journalMarkOf(table);
  const result = database.flushTableAsync(table, { queue: true });
  if (!result || result.success !== true) return result || { success: false, errorMsg: "FLUSH_FAILED" };
  if (result.blocked !== true && result.pendingDirty !== true) return { ...result, durable: true };
  return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", table, epoch };
}

function isStagedDurable(staged) {
  if (!staged || staged.pending !== true) return Boolean(staged && staged.success === true);
  return database.getTableJournalEpoch(staged.table) > staged.epoch;
}

function suspendPersistence(reason) {
  return database.suspendTableFlush(TABLE_NAME, reason);
}

function removeState() {
  return splitStorage.removeSnapshot(ROOT_PATH);
}

function getPersistenceStatus() {
  return splitStorage.getPersistenceStatus();
}

module.exports = {
  SCHEMA_VERSION,
  STORAGE_SCHEMA_VERSION: splitStorageModule.STORAGE_SCHEMA_VERSION,
  SOURCE_JOURNAL_TABLE_NAME,
  appendSourceEvent,
  clearSourceEventIntent,
  buildDefaultState,
  flushSourceJournalDurably,
  flushDurably,
  stageDurably,
  isStagingEnabled,
  stageTable,
  isStagedDurable,
  getPersistenceStatus,
  preserveRejectedSourceJournal,
  readSourceJournal,
  readState,
  replaceSourceJournal,
  removeState,
  suspendPersistence,
  writeState,
  _testing: {
    COLLECTION_SPECS: splitStorageModule.COLLECTION_SPECS,
    V2_PATHS: splitStorageModule.V2_PATHS,
    assembleState: (components) => splitStorage.assembleState(components),
    buildMeta: (state) => splitStorage.buildMeta(state),
    inspectSnapshot: (options) => splitStorage.inspectSnapshot(options),
    normalizeState,
    readComponents: () => splitStorage.readComponents(),
    readLegacySnapshot: () => splitStorage.readLegacySnapshot(ROOT_PATH),
    validateCollection: (collection, spec) =>
      splitStorage.validateCollection(collection, spec),
    validateComponents: (components, options) =>
      splitStorage.validateComponents(components, options),
    // The journal validator, reachable without going through storage. Corruption
    // used to be tested by writing a mangled state and reading it back strict,
    // which the per-row split made impossible: writeState normalises on the way
    // in and snapshot assembly rebuilds the ring on the way out, so the damage
    // never reached the validator and the test passed on nothing.
    validateSourceJournal,
  },
};
