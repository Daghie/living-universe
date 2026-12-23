"use strict";

const { isPending: isFencePending, pendingError } = require("../../../_secondary/persistencePending");
const { getSyncWaitMs } = require("../../../_secondary/persistenceSyncBudget");

const crypto = require("crypto");
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { performance } = require("perf_hooks");

// The seven eager collaborators below are named `default*` at module scope and shadowed inside
// createLivingEconomyRuntime() by locals carrying their old names, so the 7,700 lines of body
// read exactly as they did and a caller can still replace any of them. Renaming here rather
// than rewriting every call site is the whole reason the conversion is an indent and not a
// rewrite.
const defaultConfig = require(path.join(__dirname, "../../../config"));
// The one gate reader. Seventeen reads of livingEconomyEnabled and its
// sub-feature keys used to live in this file.
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const tickProfiler = require(path.join(__dirname, "../../tickProfiler"));
const defaultLog = require(path.join(__dirname, "../../../utils/logger"));
const { marketDaemonClient: defaultMarketDaemonClient } = require(path.join(
  __dirname,
  "../../../services/market/marketDaemonClient",
));
const { collectionOptionName } = require(path.join(__dirname, "../../../gameStore/splitStorage"));
const defaultStateStore = require(path.join(__dirname, "./livingEconomyState"));
const defaultCatalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const telemetry = require(path.join(__dirname, "./livingEconomyTelemetry"));
const routePlanner = require(path.join(__dirname, "./livingEconomyRoutePlanner"));
const freightCarriers = require("./livingFreightCarriers");
const procurement = require(path.join(__dirname, "./livingEconomyProcurement"));
const industry = require(path.join(__dirname, "./livingEconomyIndustry"));
const blueprintGenesis = require(path.join(__dirname, "./livingEconomyBlueprintGenesis"));
const blueprintHoldings = require(path.join(__dirname, "./livingEconomyBlueprintHoldings"));
const demandCoverage = require(path.join(__dirname, "./livingEconomyDemandCoverage"));
const lendableStock = require(path.join(__dirname, "./livingLendableStock"));
const reprocessingStage = require(path.join(__dirname, "./livingEconomyReprocessing"));
const miningDemand = require(path.join(__dirname, "./livingEconomyMiningDemand"));
const stockInputs = require(path.join(__dirname, "./livingStockProductionInputs"));
const workforce = require(path.join(__dirname, "./livingEconomyIndustrialWorkforce"));
const manufacturerIdentity = require(path.join(
  __dirname,
  "./manufacturerIndustryIdentityBridge",
));
const roleWorkContracts = require(path.join(__dirname, "./livingRoleWorkContracts"));
const defaultWorldData = require(path.join(__dirname, "../../worldData"));
const salvageRecovery = require(path.join(__dirname, "./livingEconomySalvage"));
const mobilization = require(path.join(__dirname, "./livingEconomyMobilization"));
// This runtime's clamp declarations, and the one reader that applies them. Every
// number lives in ./livingModuleClamps.js and is checked against
// config/schema/xeve.js by server/tests/livingClampDeclarations.test.js, so a
// literal cannot drift from the schema here the way maxActiveJobs did -- 72 in
// this file against a schema default of 320.
const livingEconomyClamps = require(
  path.join(__dirname, "./livingModuleClamps"),
).livingEconomy;
const { applyClamp } = require(path.join(__dirname, "./livingModuleHost"));
// The read half. Pure projections over a state object plus the job vocabulary
// they and the tick share -- see livingEconomyInspector.js for why the operator
// read model lives outside this file.
const inspector = require(path.join(__dirname, "./livingEconomyInspector"));
const {
  ACTIVE_JOB_STATES,
  getPriorityDemandClasses,
  getReplacementPriorityUnits,
  isActiveJob,
  isReplacementPriority,
  roundMoney,
  roundPrice,
  stockKey,
  getStockRow,
  toFiniteNumber,
  toPositiveInt,
} = inspector;
// The pulse's 23 stages and the order they run in. Declared in
// ./livingEconomyPulseStages/, one file each, instead of being the body of
// runPulse.
const {
  createPulseRegistry,
  registerPulseStages,
} = require(path.join(__dirname, "./livingEconomyPulseRegistry"));
const { createWorkBudget } = require(path.join(__dirname, "./livingEconomyWorkBudget"));
const { attemptStamp } = require(path.join(__dirname, "./livingDeterminism"));
const {
  bumpCollisionEpoch,
  identityErrorMessage,
  isIdentityCollision,
  makeAdjustmentID,
  promoteLegacyNamespace,
  quarantineConflict,
} = require(path.join(__dirname, "./livingEconomyStockAdjustmentIdentity"));
const archive = require(path.join(__dirname, "./livingEconomyArchive"));
// `services/reprocessing` is deliberately NOT required here. See getReprocessing().
const defaultMarketTopology = require(path.join(__dirname, "../../../services/market/marketTopology"));
// Phase 1 local prices and start stock; see factionMarkets/localPricingPolicy.js.
const seedIdentity = require("../../../_secondary/factionMarkets/seedIdentity");
const starterVendorPriceCorrection = require("../../../_secondary/factionMarkets/starterVendorPriceCorrection");
const localPricingPolicy = require(path.join(__dirname, "../../../_secondary/factionMarkets/localPricingPolicy"));
const starterVendor = require(path.join(__dirname, "../../../_secondary/factionMarkets/starterVendor"));
const localPricing = require(path.join(__dirname, "../../../_secondary/factionMarkets/localPricing"));
const localStartStock = require(path.join(__dirname, "../../../_secondary/factionMarkets/localStartStock"));
const seedStations = require(path.join(__dirname, "../../../_secondary/factionMarkets/seedStations"));
const { classifySecurityStatus } = require(path.join(__dirname, "../../securityBands"));
const npcData = require(path.join(__dirname, "../npcData"));
const fittedShipProfile = require(path.join(__dirname, "../governance/fittedShipProfile"));
const { normalizeRole } = require(path.join(__dirname, "../governance/roleTaxonomy"));

const CATALOG_REVISION = 9;
const X_EVE_MAX_EVENT_ROWS = 4096;
const X_EVE_RUNTIME_EVENT_ROWS = 512;
const CAMPAIGN_ADJUSTMENT_NAMESPACE_VERSION = 2;
const REPLACEMENT_ADJUSTMENT_NAMESPACE_VERSION = 2;
const MINING_REFINE_COLLISION_SALT_LIMIT = 3;
const UNPROVEN_QUARANTINE_PASSES = 3;
const FREIGHT_REPOSITION_COOLDOWN_MS = 5 * 60_000;
const FREIGHT_REPOSITION_MAX_OPPORTUNITIES = 64;
const FREIGHT_REPOSITION_MAX_PER_SOURCE = 1;
const REPLACEMENT_REPOSITION_MAX_OPPORTUNITIES = 256;
const REPLACEMENT_REPOSITION_MAX_PER_SOURCE = 3;
const FREIGHT_RECOVERY_MAX_JOBS_PER_PULSE = 32;
const AUTOMATIC_REGIONAL_STOCK_REVISION = 1;
// Well under the daemon's 512-adjustment limit per AdjustSeedStocks call.
const ADJUST_SEED_STOCKS_CHUNK = 256;
// One living economy, with its own state. Everything below this line used to be module scope,
// which is why this module had no unit test that did not first reach into `_testing` and put the
// process-wide singleton back afterwards -- and why two tests could not describe two different
// economies at once.
//
// The model is services/industrialHirelings/industrialHirelingRuntime.js: named seams with lazy
// defaults, and a getDefault...() singleton so production wiring is unchanged. Production still
// gets exactly one instance, built on first use; a test gets as many as it likes, each with its
// own state and its own collaborators.
//
// Not a file split. The file is still one file and the body is unchanged apart from its
// indentation; what stopped being process-wide is the state.
function createLivingEconomyRuntime(options = {}) {
  // Eager seams, shadowing the module-scope `default*` requires above under their original
  // names, so every reference in the body below is untouched.
  const config = options.config || defaultConfig;
  const log = options.log || defaultLog;
  const logisticsTrace = options.logisticsTrace || require("../../../_secondary/logisticsTrace").createLogisticsTrace({
    write: line => log.info(line),
    itemName: typeID => catalog.getGood(typeID)?.name || typeID,
    station: stationID => catalog.getStation(stationID),
  });
  const marketDaemonClient = options.marketDaemonClient || defaultMarketDaemonClient;
  const stateStore = options.stateStore || defaultStateStore;
  const catalog = options.catalog || defaultCatalog;
  const ensureSeedIdentity = seedIdentity.createSeedIdentity({
    call: (method, params) => marketDaemonClient.call(method, params),
    persist: (nowMs) => {
      markEconomyMetaDirty();
      return persistState(nowMs, { durable: true, caller: "economy.seed-identity" });
    },
    log,
  });
  const ensureStarterPriceCorrection = starterVendorPriceCorrection.createStarterPriceCorrection({
    call: (method, params) => marketDaemonClient.call(method, params),
    persist: (nowMs) => {
      markEconomyMetaDirty();
      return persistState(nowMs, { durable: true, caller: "economy.starter-price" });
    },
    log,
    makeAdjustmentID: (...parts) => makeAdjustmentID(...parts),
  });
  let pilotProductionUsage = options.pilotProductionUsage || null;
  const worldData = options.worldData || defaultWorldData;
  const marketTopology = options.marketTopology || defaultMarketTopology;

  // Shorthands over the shared reader, bound to this runtime's config seam --
  // which is why they are locals rather than module-scope helpers: a caller that
  // injects a config must have its gates read from that config too.
  const on = (gateID) => gates.isEnabled(gateID, config);
  const off = (gateID) => gates.disabledResult(gateID, config);

  // Lazy seams. Each of these was already deferred and must stay deferred: `reprocessing` alone
  // is 454 of the 477 modules this file would otherwise load at import (measured 2026-08-29),
  // the estate runtime and the stock ledger both open gameStore tables, and the xEve bridge is
  // reached from five places that each used to re-require it inline. Injecting one replaces the
  // require; injecting none changes nothing.
  let reprocessing = options.reprocessing || null;
  let familyEstateProjectsRuntime = options.familyEstateProjectsRuntime || null;
  let corporationStockLedger = options.corporationStockLedger || null;
  let xEveEventBridge = options.xEveEventBridge || null;

  // These three are derived from catalog.STATIONS, which is itself a memoized
  // getter that loads the whole space world on first read. Built at import they
  // undid that: requiring this module cost a second and 8,490 solar systems
  // before a single assertion ran. Built on first read, they cost the same once,
  // to whoever actually needs a stock key.
  let catalogStockKeys = null;
  let regionalStockShards = null;
  let automaticRegionalStockSpecs = null;
  let automaticRegionalStockSpecsLocal = "";

  // b22 R2: is (station, type) one of the catalog stock keys above (faction production stock)? The same test as
  // getCatalogStockKeys, asked for one key, so the restock never builds the 700 k-key list.
  let economyKeyIndex = null;
  function isEconomyStockKey(stationID, typeID) {
    if (!economyKeyIndex) {
      economyKeyIndex = {
        stations: new Map(catalog.STATIONS.map((station) => [Number(station.stationID), station])),
        goods: new Map(catalog.TRADE_GOODS.map((good) => [Number(good.typeID), good])),
      };
    }
    const station = economyKeyIndex.stations.get(Number(stationID));
    const good = economyKeyIndex.goods.get(Number(typeID));
    if (!station || !good) return false;
    return catalog.getTargetQuantity(station, good) > 0 || catalog.getProducerCeiling(station, good) > 0;
  }

  // b22 R2: the phantom bid universe, loaded once from its file (338 KB) only when the restock is on. The
  // restock needs the ceiling even while phantom bids are off, so a later switch-on never breaks the guard.
  let phantomUniverseForRestock;
  function phantomCeilingOf(typeID) {
    if (phantomUniverseForRestock === undefined) {
      try {
        phantomUniverseForRestock = require("../../../_secondary/phantomBids/universe").loadUniverse(
          path.join(__dirname, "../../../_secondary/phantomBids/phantomBidUniverse.json"), {});
      } catch (error) {
        phantomUniverseForRestock = null;
        defaultLog.warn(`[NpcRestock] phantom bid universe unreadable (${error.message}); no phantom floor`);
      }
    }
    return phantomUniverseForRestock ? phantomUniverseForRestock.ceilingOf(typeID) : 0;
  }

  function getCatalogStockKeys() {
    if (!catalogStockKeys) {
      catalogStockKeys = Object.freeze(catalog.STATIONS.flatMap((station) => (
        catalog.TRADE_GOODS
          .filter((good) => (
            catalog.getTargetQuantity(station, good) > 0 ||
            catalog.getProducerCeiling(station, good) > 0
          ))
          .map((good) => Object.freeze({
            station_id: station.stationID,
            type_id: good.typeID,
            region_id: Number(station.regionID) || 0,
          }))
      )));
    }
    return catalogStockKeys;
  }

  function getRegionalStockShards() {
    if (!regionalStockShards) {
      regionalStockShards = Object.freeze(
        [...getCatalogStockKeys().reduce((groups, key) => {
          const regionID = Number(key.region_id) || 0;
          if (!groups.has(regionID)) groups.set(regionID, []);
          groups.get(regionID).push(key);
          return groups;
        }, new Map()).entries()]
          .map(([regionID, keys]) => Object.freeze({
            regionID,
            regionName: String(
              (catalog.STATIONS.find((station) => Number(station.regionID) === regionID) || {}).regionName ||
              `Region ${regionID}`,
            ),
            keys: Object.freeze(keys),
            stations: Object.freeze(
              catalog.STATIONS.filter((station) => Number(station.regionID) === regionID),
            ),
          }))
          .sort((left, right) => (
            (left.regionID === catalog.PILOT_REGION_ID ? -1 : 0) -
              (right.regionID === catalog.PILOT_REGION_ID ? -1 : 0) ||
            left.regionID - right.regionID
          )),
      );
    }
    return regionalStockShards;
  }

  function getAutomaticRegionalStockSpecs() {
    // A world's start stock is decided once by its local-pricing policy, but the policy is only
    // known after initialize(), so the cached list remembers which rule built it.
    const local = localPricingEnabled();
    // The starter vendor only on a legacy world that already carries it (none is made any more).
    const vendor = local && starterVendor.isEligible(runtimeState && runtimeState.localPricingPolicy) &&
      starterVendor.vendorAllowed(runtimeState && runtimeState.localPricingPolicy);
    // b23 O1: up to five seed stations per region, none in null-sec, only on a world created with
    // that rule. Built once with the cached list below, never per pulse.
    const seeded = local && seedStations.isEligible(runtimeState && runtimeState.localPricingPolicy);
    // Owner, 17 Dec 2026: a world whose seed is left as installed gets no LU start stock at all.
    const leaveAlone = runtimeState?.localPricingPolicy?.seedLeftAsInstalled === true;
    const cacheKey = `${local}:${vendor}:${seeded}:${leaveAlone}`;
    if (!automaticRegionalStockSpecs || automaticRegionalStockSpecsLocal !== cacheKey) {
      automaticRegionalStockSpecsLocal = cacheKey;
      automaticRegionalStockSpecs = leaveAlone ? Object.freeze([]) : local
        // New-world rule: modest mineral stock at the stations with a real use, once, plus the
        // fixed starter vendor at the two former copy stations.
        ? Object.freeze([
          ...localStartStock.planStartStock({ catalog, seedPlan: seeded ? planSeedStations() : null }).rows
            .map(({ station, good, quantity }) => Object.freeze({ station, good, initialQuantity: quantity })),
          ...(vendor ? starterVendor.planStarterVendor({ stations: catalog.STATIONS }).map(Object.freeze) : []),
        ])
        : Object.freeze(
          catalog.REGIONAL_HUBS.flatMap((station) => (
            catalog.GOODS
              .map((good) => ({
                station,
                good,
                initialQuantity: catalog.getInitialQuantity(station, good),
              }))
              .filter((entry) => entry.initialQuantity > 0)
              .map((entry) => Object.freeze(entry))
          )),
        );
    }
    return automaticRegionalStockSpecs;
  }
  function planSeedStations() {
    const stationCountBySystemID = new Map();
    for (const row of worldData.getStations()) {
      const systemID = Number(row && row.solarSystemID) || 0;
      stationCountBySystemID.set(systemID, (stationCountBySystemID.get(systemID) || 0) + 1);
    }
    return seedStations.planSeedStations({
      stations: catalog.STATIONS,
      classify: classifySecurityStatus,
      stationCountOf: (systemID) => stationCountBySystemID.get(systemID) || 0,
      gateCountOf: (systemID) => (typeof marketTopology.getNeighborSystemIDs === "function"
        ? marketTopology.getNeighborSystemIDs(systemID).size : 0),
    });
  }
  const EXTERNAL_ADJUSTMENT_COUNTER_KEYS = Object.freeze([
    "nextJobNumber",
    "nextIndustryJobNumber",
    "nextIndustryPilotNumber",
    "nextIndustryBlueprintNumber",
    "nextReplacementDemandNumber",
    "nextCampaignDemandNumber",
    "nextSalvageJobNumber",
    "nextReprocessingRunNumber",
  ]);

  let initialized = false;
  let runtimeState = null;
  const replacementHandout = require("../../../_secondary/replacementHandout");
  const handoutEmployer = require("./factionProductionOwners").getEmployer;
  const emptyHandoutRequests = Object.freeze([]);
  let handoutRequestRevision = 0, handoutRequestCache = null;
  let handoutIndexRows = null, handoutIndex = null;
  let authoritativeManufacturerActors;
  // The last pulse's ordinary stock input requests (livingStockProductionInputs).
  // Derived every pulse, never persisted: only the age watch is.
  let stockInputPlan = null;
  // What the last freight walk protected for each base's resident pilots. Not saved:
  // factory planning runs before freight in a pulse and reads the previous walk.
  let residentReserveSnapshot = null;
  const currentResidentReserves = () =>
    residentReserveSnapshot?.state === runtimeState ? residentReserveSnapshot.map : null;
  let lastStockInputFingerprint = "";
  // The station list the last production pulse planned against; see getIndustryStationView.
  let industryStationView = null;
  // Station-by-ID index of the view above, rebuilt only when the view is replaced.
  let industryStationLookup = null;
  let allocationRetirementSnapshot = null;
  let pulsePromise = null;
  let startupPulseStateRef = null;
  let startupPulseCheckpointed = false;
  // Set by shutdown(): no new pulse starts after it.
  let shuttingDown = false;
  // Pilot usage published while a pulse runs; undefined when nothing is waiting.
  let pendingPilotProductionUsage;
  let lastStockSnapshot = new Map();
  // #578: +1 whenever the public stock map is cleared or replaced (the one-time starter-seed removal clears it in place and rescans), so a
  // sliced Monitor market build that ran across such a change can say its answer is unsettled and is not kept for minutes.
  let stockCacheGeneration = 0;
  let lastPulseError = null;
  let failureAtMs = 0;
  // #617 A: recordFailure writes state.stageFailures (a meta-row key); name it so a delta write persists it.
  const reportFailure = (stage, item, error) => {
    if (isStoreShuttingDown()) return undefined;
    const row = require("../../../_secondary/economyFailureIsolation")
      .recordFailure(runtimeState, stage, item, error, failureAtMs || simNow(), message => log.warn(message));
    if (row) markEconomyMetaPersistOnly();
    return row;
  };
  let industryProjectionRevision = 1;
  let industryProjectionCache = null;
  // #578 (TickGap): the last finished industry index, kept past invalidation (every economy write drops the cache above), and the
  // sliced rebuild in flight. A caller that allows it (the Monitor) is served the last index, labelled, while the next one is built
  // in time slices, instead of waiting ~0.5 s on the game thread for a cold build.
  let industryLastIndex = null;      // { index, builtAtMs, state }
  let industryIndexBuild = null;     // { revisionKey, state, seq } while a rebuild runs
  let industryIndexSeq = 0;          // +1 each time an index is installed (sync or sliced): a build that started before one must not overwrite it
  let industryRefreshWarnAtMs = 0;   // once-a-minute throttle of the refresh-failed WARN
  // Operator-facing wall-clock durations (the age of the last index and its 60 s cap, a log rate limit), not world time.
  const industryWallNow = () => Date.now();
  const INDUSTRY_STALE_MAX_MS = 60_000;
  // LU JOB M5a: actors auditReplacementCoverageSteps audits between two pauses.
  const REPLACEMENT_AUDIT_PAUSE_ROWS = 200;
  // Everything the economy needs from the world it lives in, in one object.
  //
  // It was three separate `let`s, each guarded at every call site with a
  // `typeof === "function"` check and cleared in a different subset of the four
  // places that clear them — which is how a reset could leave the dirty-flight
  // callback installed while dropping route assignment. One object with a
  // do-nothing default means there is nothing to guard and one thing to clear.
  //
  // It is still module-level rather than a per-tick argument on purpose: the
  // pulse is asynchronous and spans ticks, and the callers that reach the
  // universe most often (notifyFlightLoss, notifyMiningArrival) are driven by
  // the flight pass, not by the economy tick that installed the port.
  const NULL_WORLD_PORT = Object.freeze({
    notifyFetchFreightLoss() { return false; },
    markFlightDirty() {},
    getActorByID() { return null; },
    assignFreightRoute() {
      return false;
    },
    salvageRecoveryAdapters: Object.freeze({}),
  });
  let worldPort = NULL_WORLD_PORT;
  const fetchFreightLoss = require("../../../_secondary/shipFetchFreightLoss").createShipFetchFreightLoss({
    notify: (job, atMs) => worldPort.notifyFetchFreightLoss(job, atMs),
    mark: job => markEconomyDirty("jobs", job),
  });
  const freightRecovery = require("../../../_secondary/capsuleerRecovery/freightRecovery").createFreightRecovery({
    jobs: () => runtimeState?.jobs, job: id => runtimeState?.jobs?.[id], pool: () => getCorporationStockLedger().factionResources,
    persist(job) {
      markEconomyDirty("jobs", job);
      if (!persistState(simNow(), { durable: true, caller: "economy.freight-438" })) throw Error("CAPSULEER_FREIGHT_CHECKPOINT_PENDING");
    },
  });
  let preparedResetToken = null;
  let pulseTiming = createPulseTiming();
  // b30 econ pulse slices: the universe state the last tick handed in. A pulse that
  // paused inside a build checks it before it swaps the result in (R14 MUST 2).
  let lastTickLivingState = null;
  // b30 econ pulse slices Part B: the shape of the last economy state write, for the
  // slowest statePersist slice (taken and cleared by foldStageSlices).
  let lastStateWrite = null;
  let stockCacheRuntime = createStockCacheRuntime();
  let routePlanningRuntime = createRoutePlanningRuntime();
  let marketBatchRuntime = createMarketBatchRuntime();

  function createPulseTiming() {
    return {
      completedPulses: 0,
      totalDurationMs: 0,
      lastDurationMs: 0,
      maxDurationMs: 0,
      lastWorkBudget: null,
      cooperativeYields: 0,
      pulseFailures: 0,
      consecutivePulseFailures: 0,
      // b30 econ pulse slices Part B: every pulse's longest unbroken slice per stage and
      // step, since boot (not only the last pulse a telemetry capture happens to see).
      stageSlices: {},
      statePersistFullRewrites: 0,
      // #617 A: why the pulse restated every row (pulse-blanket = the old every-pulse mark; pulse-periodic = 1 in N; shutdown).
      statePersistFullRewriteReasons: { "pulse-blanket": 0, "pulse-periodic": 0, shutdown: 0 },
      statePersistWorst: null,
    };
  }

  function getNpcData() {
    return require(path.join(__dirname, "../npcData"));
  }

  function createStockCacheRuntime() {
    return {
      ready: false,
      bootstrapStartedAtMs: 0,
      bootstrapCompletedAtMs: 0,
      reconcileRegionIndex: 0,
      reconcileKeyIndex: 0,
      reconcileCursor: null,
      lastReconcileAtMs: 0,
      lastFullReconcileAtMs: 0,
      currentRegionID: null,
      dirtyKeys: new Map(),
      automaticRegionalStock: {
        revision: AUTOMATIC_REGIONAL_STOCK_REVISION,
        // Stamped by initializeMissingRegionalStock. Counting the specs here
        // would load the space world just to fill in a status field nobody has
        // read yet.
        candidateRows: 0,
        missingRows: 0,
        createdRows: 0,
        preservedRows: 0,
        batches: 0,
        attempts: 0,
        failures: 0,
        startedAtMs: 0,
        completedAtMs: 0,
        lastError: null,
      },
      metrics: {
        bootstrapBatches: 0,
        bootstrapRowsRequested: 0,
        bootstrapRowsLoaded: 0,
        reconciliationBatches: 0,
        reconciliationRowsRequested: 0,
        reconciliationRowsLoaded: 0,
        reconciliationCycles: 0,
        dirtyRowsRequested: 0,
        dirtyRowsLoaded: 0,
        knownMutationsApplied: 0,
        cooperativeYields: 0,
      },
    };
  }

  function createRoutePlanningRuntime() {
    return {
      opportunities: [],
      lastBuiltAtMs: 0,
      lastDurationMs: 0,
      maximumDurationMs: 0,
      builds: 0,
      planningRegionIndex: 0,
      lastPlanningRegionID: null,
      repositionsAssignedLastPulse: 0,
    };
  }

  function createMarketBatchRuntime() {
    return {
      batchesAttempted: 0,
      batchesSucceeded: 0,
      batchFallbacks: 0,
      adjustmentsSubmitted: 0,
      maximumBatchSize: 0,
      lastBatchError: null,
    };
  }





  function preserveExternalAdjustmentCounters(previousState, nextState) {
    for (const key of EXTERNAL_ADJUSTMENT_COUNTER_KEYS) {
      // Market adjustment receipts survive an economy reset. Keep their
      // monotonic identity sources advancing so a fresh job can never replay an
      // old external adjustment merely because gameplay state was reset.
      nextState[key] = Math.max(1, toPositiveInt(previousState && previousState[key], 1));
    }
    return nextState;
  }

  // The fitted hauler behind a flight, resolved from the flight's spawn group
  // rather than from its actor rows.
  //
  // The group is the durable identity here: it is persisted on every flight, it
  // survives a world reload, and it names the profiles -- and so the loadouts, and
  // so the fit -- without the economy needing a handle on living-universe actor
  // state it does not otherwise import. Cached by group, so this is a map lookup
  // after the first flight of each group.
  const fittedHaulProfileByGroupID = new Map();

  function getFlightFittedHaulProfile(flight) {
    const spawnGroupID = String(flight && flight.spawnGroupID || "");
    if (!spawnGroupID) {
      return null;
    }
    if (fittedHaulProfileByGroupID.has(spawnGroupID)) {
      return fittedHaulProfileByGroupID.get(spawnGroupID);
    }
    let resolved = null;
    try {
      const group = npcData.getNpcSpawnGroup(spawnGroupID);
      for (const entry of (group && group.entries) || []) {
        const profile = npcData.getNpcProfile(entry && entry.profileID);
        const loadout = profile && profile.loadoutID
          ? npcData.getNpcLoadout(profile.loadoutID)
          : null;
        const governance = (loadout && loadout.governance) || null;
        // The hauler in the group is the ship rated to carry, not the first ship
        // in it. An escorted freight run leads with its escort.
        if (!governance || !governance.logisticsProfile) {
          continue;
        }
        resolved = fittedShipProfile.resolveFittedProfile({
          shipTypeID: profile.shipTypeID,
          modules: loadout.modules || [],
          pilotSkills: governance.pilotSkills || [],
        });
        break;
      }
    } catch (error) {
      resolved = null;
    }
    fittedHaulProfileByGroupID.set(spawnGroupID, resolved);
    return resolved;
  }

  // `capacityM3` used to be whatever the doctrine typed. It is measured now: the
  // cargo hold and fleet hangar of the hauler's own fitted state.
  //
  // The two numbers disagree badly in both directions. The Bustard declared 18,000
  // against a 8,128 m3 hold and a 62,500 m3 fleet hangar nothing could see; the
  // Charon declared 650,000 against a real 1,156,551. `logisticsClass`,
  // `lowSecurityAccess`, `shipmentMultiplier` and the ISK cap stay authored --
  // those are routing intent and risk policy, not measurements.
  //
  // Special holds are not summed in here. They are per-item, and
  // `haulCapacityForTypeM3` adds them once the good is known.
  // How many freighters a wing has to load. Freight families fly nothing but
  // freighters now, so the roster is the answer; anything else carries in one
  // hold and is sized as one.
  function getFlightFreightWingHulls(flight) {
    const carriers = getFlightJob(flight)?.cargoActorIDs;
    if (Array.isArray(carriers)) return Math.max(1, carriers.length);
    if (!["hauler", "convoy"].includes(String(flight && flight.family || ""))) {
      return 1;
    }
    return Math.max(1, (Array.isArray(flight && flight.actorIDs) ? flight.actorIDs : []).length);
  }

  function getMarketFreightProfile(flight, livingState) {
    return { ...getFlightLogisticsProfile(flight, livingState),
      wingHulls: freightCarriers.cargoActorIDs(flight, livingState).length };
  }

  function getFlightLogisticsProfile(flight, livingState) {
    const leadID = flight?.actorIDs?.[0];
    const lead = livingState?.actors?.[leadID] || worldPort.getActorByID(leadID);
    const profile = lead?.role === "hauler" && npcData.getNpcProfile(lead.profileID);
    const loadout = profile && Number(profile.shipTypeID) === Number(lead.shipTypeID) && npcData.getNpcLoadout(profile.loadoutID);
    const authored = loadout?.governance?.logisticsProfile || (flight && flight.logisticsProfile && typeof flight.logisticsProfile === "object"
      ? flight.logisticsProfile
      : {});
    const fitted = loadout ? fittedShipProfile.resolveActorFittedProfile(lead, { npcData }) : getFlightFittedHaulProfile(flight);
    const fittedCapacityM3 = fitted
      ? fittedShipProfile.generalHaulCapacityM3(fitted)
      : 0;
    return {
      logisticsClass: String(authored.logisticsClass || "feeder"),
      capacityM3: fittedCapacityM3 > 0
        ? fittedCapacityM3
        : Math.max(100, toFiniteNumber(authored.capacityM3, 4_500)),
      authoredCapacityM3: Math.max(100, toFiniteNumber(authored.capacityM3, 4_500)),
      // `capacityM3` is one hold. A shipment is planned against the whole wing,
      // and how many of those holds actually sail is decided from the volume the
      // planner settles on.
      wingHulls: getFlightFreightWingHulls(flight),
      fittedProfile: fitted,
      shipmentMultiplier: Math.max(1, toFiniteNumber(authored.shipmentMultiplier, 1)),
      maximumCargoValueISK: Math.max(
        100_000,
        toFiniteNumber(authored.maximumCargoValueISK, 25_000_000),
      ),
      // A pirate's domestic freight operates in its already authorized pirate
      // area. The generic civilian doctrine's highsec flag must not ground it at
      // its own nullsec dock. Territorial route checks still constrain travel.
      lowSecurityAccess: authored.lowSecurityAccess === true ||
        require("./factionProductionOwners").getEmployer(flight && flight.homeCorporationID)?.pirate === true,
    };
  }

  const getFactionFreightProfile = require("../../../_secondary/singleTaskFreightLoad").createFactionFreightProfile({
    baseProfile: getFlightLogisticsProfile,
    getNpcProfile: id => npcData.getNpcProfile(id), getNpcLoadout: id => npcData.getNpcLoadout(id),
    resolveFittedProfile: fittedShipProfile.resolveFittedProfile,
    isPirateFlight: flight => require("./factionProductionOwners").getEmployer(flight?.homeCorporationID)?.pirate === true,
  });

  // What this hauler can carry of this specific good: the general capacity, plus
  // any special hold the good is legal in. A Miasmos gets its 63,000 m3 ore hold
  // for ore and nothing extra for ammunition, which is the distinction the flat
  // authored constant could not make.
  function getCapacityForGoodM3(logisticsProfile, good) {
    const fitted = logisticsProfile && logisticsProfile.fittedProfile;
    if (!fitted) {
      return logisticsProfile.capacityM3;
    }
    return Math.max(
      logisticsProfile.capacityM3,
      fittedShipProfile.haulCapacityForTypeM3(fitted, good && good.typeID),
    );
  }

  // Freight never fills the last tenth of a hold. The derate was on the summed
  // capacity and is on each hold now, which is the same number for a single-hold
  // hauler and a smaller, truer one for a Miasmos -- a unit does not straddle the
  // boundary between the ore hold and the cargo hold.
  const HAUL_FILL_FRACTION = 0.9;

  // How many whole units of this good fit in one trip. `getCapacityForGoodM3`
  // still answers "how much volume is open to this good"; this answers the
  // question the sizing actually asks, and it asks it of a manifest planner rather
  // than of one division.
  function getMaximumUnitsForGood(logisticsProfile, good) {
    const unitVolumeM3 = Math.max(0.000001, toFiniteNumber(good && good.volume, 1));
    const byAuthoredCapacity = Math.max(
      0,
      Math.floor(
        (toFiniteNumber(logisticsProfile && logisticsProfile.capacityM3, 0) *
          HAUL_FILL_FRACTION) / unitVolumeM3,
      ),
    );
    const fitted = logisticsProfile && logisticsProfile.fittedProfile;
    if (!fitted) {
      return byAuthoredCapacity;
    }
    return fittedShipProfile.maximumUnitsForTypeM3(
        fitted,
        good && good.typeID,
        unitVolumeM3,
        { fillFraction: HAUL_FILL_FRACTION },
      );
  }

  // Which hold this shipment rides in, and how many trips the whole outstanding
  // demand would take. One good today, so the manifest has one line -- the planner
  // is what makes a second line a data change rather than a rewrite.
  function planShipmentManifest(logisticsProfile, good, quantity) {
    const fitted = logisticsProfile && logisticsProfile.fittedProfile;
    if (!fitted) {
      return { hold: null, tripCount: 0 };
    }
    const plan = fittedShipProfile.planManifest(
      fitted,
      [{
        typeID: good && good.typeID,
        quantity: Math.max(0, toPositiveInt(quantity, 0)),
        unitVolumeM3: Math.max(0.000001, toFiniteNumber(good && good.volume, 1)),
      }],
      { fillFraction: HAUL_FILL_FRACTION },
    );
    const firstAssignment = plan.trips.length > 0 && plan.trips[0].assignments.length > 0
      ? plan.trips[0].assignments[0]
      : null;
    return {
      hold: firstAssignment ? String(firstAssignment.hold) : null,
      tripCount: plan.tripCount,
    };
  }




  function recordFreightAssignmentClass(job, nowMs = simNow()) {
    if (!job || job.freightPriorityAssignmentAccountingAtMs) return false;
    job.freightPriorityAssignmentAccountingAtMs = nowMs;
    const replacementUnits = getReplacementPriorityUnits(job);
    if (replacementUnits > 0) {
      runtimeState.metrics.replacementFreightJobsAssigned =
        toPositiveInt(runtimeState.metrics.replacementFreightJobsAssigned, 0) + 1;
      runtimeState.metrics.replacementFreightUnitsAssigned =
        toPositiveInt(runtimeState.metrics.replacementFreightUnitsAssigned, 0) +
        replacementUnits;
    } else {
      runtimeState.metrics.generalFreightJobsAssigned =
        toPositiveInt(runtimeState.metrics.generalFreightJobsAssigned, 0) + 1;
    }
    return true;
  }

  function recordFreightDeliveryClass(job, nowMs = simNow()) {
    if (!job || job.freightPriorityDeliveryAccountingAtMs) return false;
    job.freightPriorityDeliveryAccountingAtMs = nowMs;
    const replacementUnits = getReplacementPriorityUnits(job);
    if (replacementUnits > 0) {
      runtimeState.metrics.replacementFreightJobsDelivered =
        toPositiveInt(runtimeState.metrics.replacementFreightJobsDelivered, 0) + 1;
      runtimeState.metrics.replacementFreightUnitsDelivered =
        toPositiveInt(runtimeState.metrics.replacementFreightUnitsDelivered, 0) +
        replacementUnits;
      // Finished goods bound for the demand station and raw inputs bound for a
      // producer both ride the replacement lane, but only the former count
      // against replacementUnitsRequested. Splitting them keeps delivered-unit
      // telemetry comparable with the demand-side counters. The direct bucket
      // is an upper bound: when one station+type key hosts both a direct row
      // and another demand's production_input row, the whole job counts as
      // direct.
      const priorityDemandKinds = Array.isArray(job.priorityDemandKinds)
        ? job.priorityDemandKinds
        : [];
      if (priorityDemandKinds.includes("replacement")) {
        runtimeState.metrics.replacementDirectFreightUnitsDelivered =
          toPositiveInt(
            runtimeState.metrics.replacementDirectFreightUnitsDelivered,
            0,
          ) + replacementUnits;
      } else {
        runtimeState.metrics.replacementInputFreightUnitsDelivered =
          toPositiveInt(
            runtimeState.metrics.replacementInputFreightUnitsDelivered,
            0,
          ) + replacementUnits;
      }
    } else {
      runtimeState.metrics.generalFreightJobsDelivered =
        toPositiveInt(runtimeState.metrics.generalFreightJobsDelivered, 0) + 1;
    }
    return true;
  }

  function incrementClassMetric(metricName, logisticsClass, amount = 1) {
    const key = String(logisticsClass || "unknown");
    const current = runtimeState.metrics[metricName];
    const values = current && typeof current === "object" ? current : {};
    values[key] = toFiniteNumber(values[key], 0) + toFiniteNumber(amount, 0);
    runtimeState.metrics[metricName] = values;
  }

  function recordCargoReservation(job, nowMs = simNow()) {
    if (!job || job.cargoReservationAccountingAtMs) {
      return false;
    }
    job.cargoReservationAccountingAtMs = nowMs;
    runtimeState.metrics.cargoVolumeReservedM3 =
      toFiniteNumber(runtimeState.metrics.cargoVolumeReservedM3, 0) +
      toFiniteNumber(job.cargoVolume, 0);
    incrementClassMetric("jobsByLogisticsClass", job.logisticsClass, 1);
    return true;
  }

  function recordCargoDelivery(job, nowMs = simNow()) {
    if (!job || job.cargoDeliveryAccountingAtMs) {
      return false;
    }
    job.cargoDeliveryAccountingAtMs = nowMs;
    runtimeState.metrics.cargoVolumeDeliveredM3 =
      toFiniteNumber(runtimeState.metrics.cargoVolumeDeliveredM3, 0) +
      toFiniteNumber(job.cargoVolume, 0) * (job.deliveredQuantity === undefined ? 1
        : toFiniteNumber(job.deliveredQuantity, 0) / Math.max(1, toFiniteNumber(job.quantity, 0)));
    incrementClassMetric("deliveredByLogisticsClass", job.logisticsClass, 1);
    return true;
  }

  function recordCargoLoss(job, nowMs = simNow()) {
    if (!job || job.cargoLossAccountingAtMs) {
      return false;
    }
    job.cargoLossAccountingAtMs = nowMs;
    runtimeState.metrics.cargoVolumeLostM3 =
      toFiniteNumber(runtimeState.metrics.cargoVolumeLostM3, 0) +
      toFiniteNumber(job.cargoVolume, 0);
    incrementClassMetric("lostByLogisticsClass", job.logisticsClass, 1);
    return true;
  }

  function getPulseIntervalMs() {
    return applyClamp(livingEconomyClamps.pulseSeconds, config) * 1_000;
  }

  // Reprocessing reaches the whole space world through its type tables, for two
  // calls that only ever run when a mining deposit is refined. Required on first
  // refine instead of at import, the way livingUniverseRuntime reaches back into
  // this module.
  //
  // Measured 2026-08-29: importing this module loads 477 modules in ~800ms, and
  // 454 of those are `services/reprocessing` alone. The deferral is nearly the
  // whole import cost of the economy runtime, which is why there is no top-level
  // require of it -- there was one until 2026-08-29, and it silently paid the
  // cost this helper exists to avoid.
  function getReprocessing() {
    if (!reprocessing) {
      reprocessing = require(path.join(__dirname, "../../../services/reprocessing"));
    }
    return reprocessing;
  }

  function getFamilyEstateProjectsRuntime() {
    if (!familyEstateProjectsRuntime) {
      familyEstateProjectsRuntime = require(path.join(
        __dirname,
        "../../../services/estate/familyEstateProjectsRuntime",
      ));
    }
    return familyEstateProjectsRuntime;
  }

  // The six inline requires of the xEve event bridge this replaces were the last collaborator in
  // the file a test could not stand in for.
  function getXEveEventBridge() {
    if (!xEveEventBridge) {
      xEveEventBridge = require("../../../services/xEve/xEveEventBridge");
    }
    return xEveEventBridge;
  }

  function closeEstateDeliveryForJob(job, status, reason, nowMs = simNow()) {
    if (!job || !job.estateDelivery) return { success: true, unchanged: true };
    try {
      const result = getFamilyEstateProjectsRuntime().closeFamilyEstateNpcDelivery(
        job.jobID,
        status,
        reason,
        nowMs,
      );
      if (result && result.success) {
        job.estateCloseConfirmedAtMs = nowMs;
        job.estateDeliveryError = null;
      } else if (
        result &&
        result.errorMsg === "FAMILY_ESTATE_DELIVERY_NOT_FOUND" &&
        !job.estateReservationConfirmedAtMs
      ) {
        job.estateCloseConfirmedAtMs = nowMs;
        job.estateDeliveryError = null;
        return { success: true, unchanged: true };
      } else {
        job.estateDeliveryError = result && result.errorMsg || "ESTATE_DELIVERY_CLOSE_FAILED";
      }
      return result || { success: false, errorMsg: "ESTATE_DELIVERY_CLOSE_FAILED" };
    } catch (error) {
      reportFailure("estateSettlement", job, error);
      job.estateDeliveryError = error.message;
      return { success: false, errorMsg: error.message, uncertain: true };
    }
  }

  // A warp raises the slice size, not the work: the pulse does the same stages
  // either way, it just yields less often while nothing else needs the thread.
  let workBudgetOverrideMs = null;
  function getWorkBudgetMs() {
    return workBudgetOverrideMs || applyClamp(livingEconomyClamps.workBudgetMs, config);
  }

  function getStockBootstrapBatchSize() {
    return applyClamp(livingEconomyClamps.stockBootstrapBatchSize, config);
  }

  // The reconcile cadence, in milliseconds. Its own reader because the status
  // projection wants the same number and used to write out a second copy of the
  // literal pair to get it.
  function getFullStockReconcileMs() {
    return applyClamp(livingEconomyClamps.fullStockReconcileSeconds, config) * 1_000;
  }

  function getStockReconcileBatchSize() {
    const configured = applyClamp(livingEconomyClamps.stockReconcileBatchSize, config);
    // Not a clamp: the batch is raised when the table is too large to walk
    // inside the reconcile cadence. The declaration is the floor, this is the
    // arithmetic on top of it. Sized by rows that exist, because that is what
    // the scan now pages -- sizing it by the catalog charged the cadence for
    // hundreds of thousands of keys the market has never held a row for.
    const requiredForCadence = Math.ceil(
      (lastStockSnapshot.size * getPulseIntervalMs()) / getFullStockReconcileMs(),
    );
    return Math.max(configured, requiredForCadence);
  }

  // War-economy mobilization (slice W1): freight is the verified #1 replacement
  // binder, so its caps interpolate from the configured peacetime base toward a
  // surge posture by the mobilization freight ramp. Every surge stays inside the
  // pre-existing hard clamps; with mobilization disabled or calm these return
  // exactly the configured values.
  function getRoutePlanningIntervalMs() {
    const base = applyClamp(livingEconomyClamps.routePlanningSeconds, config) * 1_000;
    return mobilization.scaleDown(base, 300 / 90, mobilization.getFreightRamp(), 30_000);
  }

  function getMaxActiveJobs() {
    const base = applyClamp(livingEconomyClamps.maxActiveJobs, config);
    return mobilization.scaleUp(base, 2, mobilization.getFreightRamp(), 1_000);
  }

  function getMaxJobsPerPulse() {
    const base = applyClamp(livingEconomyClamps.maxJobsPerPulse, config);
    return mobilization.scaleUp(base, 64 / 24, mobilization.getFreightRamp(), 100);
  }

  // The declaration is in the schema's units, which are percent. This is the one
  // call site that wants a fraction, so the division happens here rather than
  // inside a clamp whose floor and ceiling would then read 0 and 1 against a
  // schema saying 0 and 100.
  function getReplacementFreightShare() {
    return applyClamp(livingEconomyClamps.replacementFreightSharePercent, config) / 100;
  }

  function getMaxActiveRepositions() {
    const base = applyClamp(livingEconomyClamps.maxActiveRepositions, config);
    return mobilization.scaleUp(base, 6, mobilization.getFreightRamp(), 500);
  }

  function getMaxRepositionsPerPulse() {
    const base = applyClamp(livingEconomyClamps.maxRepositionsPerPulse, config);
    return mobilization.scaleUp(base, 6, mobilization.getFreightRamp(), 50);
  }

  function getStockInputProductsPerStation() {
    return applyClamp(livingEconomyClamps.stockInputProductsPerStation, config);
  }

  function getStockInputMaxRowsPerPulse() {
    return applyClamp(livingEconomyClamps.stockInputMaxRowsPerPulse, config);
  }

  // The empty-hauler redeployment trickle is what connects 1,600 idle haulers to
  // where replacement cargo actually sits — under mobilization the replacement
  // lane fans in wider and haulers turn around faster.
  function getReplacementRepositionMaxPerSource() {
    return mobilization.scaleUp(
      REPLACEMENT_REPOSITION_MAX_PER_SOURCE,
      8 / 3,
      mobilization.getFreightRamp(),
      12,
    );
  }

  function getFreightRepositionCooldownMs() {
    return mobilization.scaleDown(
      FREIGHT_REPOSITION_COOLDOWN_MS,
      2.5,
      mobilization.getFreightRamp(),
      60_000,
    );
  }

  function getMaxRepricesPerPulse() {
    return applyClamp(livingEconomyClamps.maxRepricesPerPulse, config);
  }

  function reconcileSourceJournal(nowMs) {
    let stored;
    try {
      stored = stateStore.readSourceJournal({ strict: true });
    } catch (error) {
      // Only a failed *validation* is repairable here. A read that could not reach
      // the rows is a durability fault and must still stop the boot — reseeding on
      // top of an unreadable journal would destroy events we never saw.
      if (!error || error.code !== "LIVING_ECONOMY_SOURCE_JOURNAL_INVALID") throw error;
      stateStore.preserveRejectedSourceJournal(error.message);
      // Seeding below replaces /eventsByID wholesale, which prunes every stale row.
      stored = { exists: false, sourceEpochMs: 0, nextEventNumber: 1, events: [] };
    }
    const sourceEpochMs = toPositiveInt(runtimeState.createdAtMs, 0);
    if (!stored.exists || stored.sourceEpochMs < sourceEpochMs) {
      const replacement = stateStore.replaceSourceJournal(runtimeState, {
        durable: true,
        nowMs,
      });
      if (!replacement || replacement.success !== true) {
        const error = new Error(
          replacement && replacement.errorMsg || "LIVING_ECONOMY_SOURCE_JOURNAL_SEED_FAILED",
        );
        error.code = replacement && replacement.errorMsg ||
          "LIVING_ECONOMY_SOURCE_JOURNAL_SEED_FAILED";
        throw error;
      }
      return { success: true, seeded: true, events: runtimeState.events.length };
    }
    if (stored.sourceEpochMs > sourceEpochMs) {
      const error = new Error("LIVING_ECONOMY_SOURCE_JOURNAL_EPOCH_AHEAD");
      error.code = "LIVING_ECONOMY_SOURCE_JOURNAL_EPOCH_AHEAD";
      throw error;
    }

    // The source journal is the source-before-sink authority. The split state's
    // shorter event ring can legitimately lag it after a crash, but it must
    // never add an event the durable source does not contain. Doing so revived
    // a pre-repair LEE ID after the journal had been corrected and made the next
    // X-Eve reconciliation collide with its retained observation receipt.
    const sourceEvents = stored.events.slice(-X_EVE_MAX_EVENT_ROWS);
    // b26 #438 B4: event IDs the economy state minted that never reached the durable journal = events lost in a crash
    // between the caller's state save and the journal save (one X-Eve observation count each; no money or stock).
    // Counted and logged once per boot; nothing can replay them.
    {
      const journalNext = Math.max(toPositiveInt(stored.nextEventNumber, 1), sourceEvents.reduce((maximum, event) =>
        Math.max(maximum, (Number(String(event.eventID || "").replace(/^LEE-/, "")) || 0) + 1), 1));
      const lost = toPositiveInt(runtimeState.nextEventNumber, 1) - journalNext;
      if (lost > 0) {
        sourceEventsLostAtBoot = lost;
        log.warn(`[LivingEconomy] ${lost} economy event ID(s) minted before this boot are not in the source journal ` +
          `(a crash between the state save and the journal save, or events made while X-Eve was off); X-Eve observation counts miss them`);
      }
    }
    runtimeState.nextEventNumber = Math.max(
      toPositiveInt(runtimeState.nextEventNumber, 1),
      toPositiveInt(stored.nextEventNumber, 1),
      sourceEvents.reduce((maximum, event) => {
        const eventNumber = Number(String(event.eventID || "").replace(/^LEE-/, "")) || 0;
        return Math.max(maximum, eventNumber + 1);
      }, 1),
    );
    runtimeState.events = sourceEvents.slice(-X_EVE_RUNTIME_EVENT_ROWS);
    rebuildPendingSourceIntents();
    if (
      stored.nextEventNumber !== runtimeState.nextEventNumber ||
      // The read hoisted a lagging counter in memory, so the number above is
      // already the hoisted one and the comparison cannot fire -- and the store
      // would keep the counter that was behind, on every boot for the life of
      // the store.
      stored.repaired === true
    ) {
      const replacement = stateStore.replaceSourceJournal({
        ...runtimeState,
        events: sourceEvents,
      }, {
        durable: true,
        nowMs,
      });
      if (!replacement || replacement.success !== true) {
        const error = new Error(
          replacement && replacement.errorMsg || "LIVING_ECONOMY_SOURCE_JOURNAL_REPAIR_FAILED",
        );
        error.code = replacement && replacement.errorMsg ||
          "LIVING_ECONOMY_SOURCE_JOURNAL_REPAIR_FAILED";
        throw error;
      }
    }
    return {
      success: true,
      authoritative: true,
      events: sourceEvents.length,
      runtimeEvents: runtimeState.events.length,
    };
  }

  // Name the set-aside refinery runs once per start, before the first pulse looks at which of them are owed.
  function reportSetAsideRuns() {
    try {
      const runs = Object.values(runtimeState.reprocessingRuns || {})
        .filter((run) => run && run.status === "adjustment_conflict");
      if (runs.length === 0) return;
      const named = runs.slice(0, 20).map((run) => {
        const credited = new Set(run.creditedTypeIDs || []);
        const missing = (Array.isArray(run.outputs) ? run.outputs : [])
          .filter((output) => !credited.has(output.typeID))
          .map((output) => `${output.typeID} x ${output.quantity}`)
          .join(", ");
        return `${run.runID} station ${run.stationID} ore ${run.oreTypeID} (${run.lastError || "no reason saved"}) ` +
          `not marked delivered ${missing || "none"}`;
      });
      if (runs.length > named.length) named.push(`+${runs.length - named.length} more`);
      log.warn(`[LivingEconomy] ${runs.length} refinery run(s) set aside: ${named.join("; ")}`);
    } catch (error) {
      log.warn(`[LivingEconomy] set-aside refinery run report failed: ${error.message}`);
    }
  }

  function initialize(nowMs = simNow()) {
    if (initialized) {
      return runtimeState;
    }
    initialized = true;
    let reprocessingCounterRecovered = false;
    try {
      runtimeState = stateStore.readState({ strict: true });
      reprocessingCounterRecovered = require("../../../_secondary/refineryIdentity").recoverCounter(
        runtimeState, getCorporationStockLedger().factionResources?.reprocessingRunNumberFloor?.() || 1);
    } catch (error) {
      initialized = false;
      runtimeState = null;
      throw error;
    }
    // A saved economy state always carries createdAtMs (it is stamped before the first save), so a
    // state without one is a world being created now. Read before any migration rebuilds the state.
    const localPricingWorldIsNew = !toPositiveInt(runtimeState.createdAtMs, 0);
    const preservedLocalPricingPolicy = runtimeState.localPricingPolicy
      ? JSON.parse(JSON.stringify(runtimeState.localPricingPolicy)) : null;
    const requiresCatalogMigration = (
      runtimeState.catalogRevision !== CATALOG_REVISION ||
      runtimeState.schemaVersion !== stateStore.SCHEMA_VERSION
    );
    if (requiresCatalogMigration) {
      // A catalog revision is not a new world. Keep its real money, grant
      // receipts and market commitments; clearing them loses escrow custody
      // and allows the once-only opening grant to be paid again.
      const preservedProcurement = JSON.parse(JSON.stringify(runtimeState.procurement || {}));
      const preservedStationTrades = JSON.parse(JSON.stringify(runtimeState.stationTrades || {}));
      const preservedT1AccessGrants = JSON.parse(JSON.stringify(runtimeState.industryT1AccessGrants || {}));
      const preservedManufacturerBuildRights = JSON.parse(JSON.stringify(runtimeState.manufacturerTransportBuildRights || {}));
      const preservedReprocessingRuns = JSON.parse(JSON.stringify(runtimeState.reprocessingRuns || {}));
      const paidCopies = Object.fromEntries(Object.entries(runtimeState.industryJobs || {})
        .filter(([, job]) => job.copyInstallationRequired && job.installationReceipt &&
          ["reserving", "running", "output_pending"].includes(job.status))
        .map(([id, job]) => [id, JSON.parse(JSON.stringify(job))]));
      const copyBlueprints = Object.fromEntries(Object.values(paidCopies)
        .filter(job => runtimeState.industryBlueprints?.[job.blueprintAssetID])
        .map(job => [job.blueprintAssetID, JSON.parse(JSON.stringify(runtimeState.industryBlueprints[job.blueprintAssetID]))]));
      const copyPilots = Object.fromEntries(Object.values(paidCopies)
        .filter(job => runtimeState.industryPilots?.[job.pilotID])
        .map(job => [job.pilotID, JSON.parse(JSON.stringify(runtimeState.industryPilots[job.pilotID]))]));
      const preservedCustodyJobs = Object.fromEntries(Object.entries(
        runtimeState.jobs && typeof runtimeState.jobs === "object" ? runtimeState.jobs : {},
      ).filter(([, job]) => (
        job && (
          (job.estateDelivery && isUnresolvedEstateJob(job)) ||
          (job.stationCollection && !job.collectionClosed) ||
          (job.factionLogistics && !job.factionSettledAtMs &&
            ["planet_trip", "reserving", "in_transit", "delivery_pending"].includes(job.status))
        )
      )).map(([jobID, job]) => [jobID, JSON.parse(JSON.stringify(job))]));
      const preservedCounters = preserveExternalAdjustmentCounters(runtimeState, {});
      // Faction shipyard seed sequences are external adjustment identity, like
      // the numbered counters above: a migration keeps the source epoch when
      // X-Eve is enabled, so resetting these to zero would re-mint tokens the
      // market daemon has already recorded.
      const preservedShipyardSeedCounters =
        runtimeState.factionShipyardSeedCounters &&
        typeof runtimeState.factionShipyardSeedCounters === "object"
          ? JSON.parse(JSON.stringify(runtimeState.factionShipyardSeedCounters))
          : {};
      const replayJournal = Array.isArray(runtimeState.events)
        ? JSON.parse(JSON.stringify(runtimeState.events)).slice(-X_EVE_RUNTIME_EVENT_ROWS)
        : [];
      const sourceEpochMs = toPositiveInt(runtimeState.createdAtMs, 0);
      const nextEventNumber = Math.max(
        toPositiveInt(runtimeState.nextEventNumber, 1),
        replayJournal.reduce((maximum, event) => {
          const match = /^LEE-(\d+)$/.exec(String(event && event.eventID || ""));
          return match ? Math.max(maximum, Number(match[1]) + 1) : maximum;
        }, 1),
      );
      runtimeState = stateStore.buildDefaultState();
      // Faction custody is external stock, too. Keep its active jobs until the
      // loaded crews can be recovered or continue their real delivery.
      runtimeState.jobs = preservedCustodyJobs;
      runtimeState.procurement = preservedProcurement;
      runtimeState.stationTrades = preservedStationTrades;
      runtimeState.industryT1AccessGrants = preservedT1AccessGrants;
      runtimeState.manufacturerTransportBuildRights = preservedManufacturerBuildRights;
      runtimeState.reprocessingRuns = preservedReprocessingRuns;
      runtimeState.industryJobs = paidCopies;
      runtimeState.industryBlueprints = copyBlueprints;
      runtimeState.industryPilots = copyPilots;
      Object.assign(runtimeState, preservedCounters);
      runtimeState.factionShipyardSeedCounters = preservedShipyardSeedCounters;
      if (preservedLocalPricingPolicy) runtimeState.localPricingPolicy = preservedLocalPricingPolicy;
      runtimeState.events = replayJournal;
      runtimeState.nextEventNumber = nextEventNumber;
      runtimeState.createdAtMs = sourceEpochMs;
    }
    runtimeState.catalogRevision = CATALOG_REVISION;
    if (!runtimeState.createdAtMs) {
      runtimeState.createdAtMs = nowMs;
    }
    // Once, like stationTradingPolicy: a new world opens with local prices, an existing one never flips.
    localPricingPolicy.recordPolicy(runtimeState, { isNewWorld: localPricingWorldIsNew, nowMs });
    try {
      reconcileSourceJournal(nowMs);
    } catch (error) {
      initialized = false;
      runtimeState = null;
      throw error;
    }
    // Employer eligibility is startup state, not work that waits for the first
    // market pulse. Played worlds created before the faction boundary can
    // otherwise expose Triglavian and neutral industrialists in LU Monitor for
    // an arbitrary amount of time while the market service is unavailable.
    const employerPolicy = workforce.reconcileEmployerPolicy(runtimeState);
    const requiresEmployerPolicyMigration = employerPolicy.applied === true;
    // #255 owner Q1: on an existing world every faction treasury receives its
    // opening grant once, at the next boot, fenced durably before any pulse can
    // spend it. The receipt on each account makes later boots grant nothing.
    const openingGrants = procurement.grantOpeningToExistingAccounts(runtimeState, nowMs);
    const treasuryMigrations = procurement.migrateTreasuries(runtimeState);
    // Boot restates every row. It is the only pass that can migrate a world off
    // the old single-row format, and unchanged rows are skipped by the store, so
    // on an already-split world it costs a compare and no writes.
    markEconomyFullRewrite();
    const requiresDurableMigration = (
      requiresCatalogMigration || requiresEmployerPolicyMigration || openingGrants > 0 || treasuryMigrations > 0 || reprocessingCounterRecovered
    );
    const persisted = persistState(nowMs, { durable: requiresDurableMigration, caller: "economy.boot-migration" });
    if (requiresDurableMigration && !persisted) {
      initialized = false;
      runtimeState = null;
      const code = requiresCatalogMigration
        ? "LIVING_ECONOMY_MIGRATION_PERSIST_FAILED"
        : requiresEmployerPolicyMigration
          ? "LIVING_ECONOMY_EMPLOYER_POLICY_PERSIST_FAILED"
          : openingGrants > 0 ? "LIVING_ECONOMY_OPENING_GRANT_PERSIST_FAILED"
            : treasuryMigrations > 0 ? "LIVING_ECONOMY_TREASURY_MIGRATION_PERSIST_FAILED"
              : "LIVING_ECONOMY_REPROCESSING_COUNTER_PERSIST_FAILED";
      const error = new Error(code);
      error.code = code;
      throw error;
    }
    // Blueprint genesis is inventory rather than economy state, so it sits after
    // the economy is consistent and never inside the migration path. It is
    // idempotent per corporation, so a boot that has already run it pays 13
    // receipt reads. A failure here must not stop the economy starting: the
    // corporations simply hold nothing, which is what they held yesterday.
    try {
      blueprintGenesis.runGenesis();
    } catch (error) {
      log.warn(`[LivingEconomy] BPO genesis threw: ${error.message}`);
    }
    // Once per corporation, the wing tackler originals a played world's genesis
    // never granted (livingEconomyBlueprintGenesis.runTacklerBlueprintGrant).
    try {
      blueprintGenesis.runTacklerBlueprintGrant();
    } catch (error) {
      log.warn(`[LivingEconomy] tackler BPO grant threw: ${error.message}`);
    }
    try {
      blueprintGenesis.runDroneBlueprintGrant();
    } catch (error) {
      log.warn(`[LivingEconomy] drone BPO grant threw: ${error.message}`);
    }
    // A blueprint original marked installed by a job that did not survive the
    // last shutdown would stay installed forever: the economy's job is gone, so
    // nothing is left to release it. Boot is where that is knowable, because the
    // jobs the economy still believes are live are in the state just restored.
    try {
      blueprintHoldings.reconcileLocks(
        industry.listAdoptedOriginalItemIDs(runtimeState),
        industry.listActiveJobs(runtimeState).map((job) => job.jobID),
      );
    } catch (error) {
      log.warn(`[LivingEconomy] blueprint lock reconciliation threw: ${error.message}`);
    }
    reportSetAsideRuns();
    return runtimeState;
  }

  // Which rows a write actually has to touch.
  //
  // The state is stored one row per entity now, so persistState needs to say what
  // changed or it falls back to restating every row - correct, but it reads and
  // compares the whole economy to do it. Call sites name the entity they touched.
  //
  // The safety net is deliberate: if anything marks the economy dirty WITHOUT
  // naming an entity, buildEconomyPersistenceBatch asks for a full rewrite. A call
  // site nobody converted is slow, never wrong.
  const PERSISTENCE_COLLECTIONS = Object.freeze([
    "stationTrades",
    "jobs",
    "miningDeposits",
    "industryJobs",
    "industryDailyTotals",
    "industryPilots",
    "industryBlueprints",
    "replacementDemands",
    "campaignDemands",
    "salvageSites",
    "salvageJobs",
    "procurementOrders",
    "npcRestockLines",
  ]);
  const PERSISTENCE_ID_FIELDS = Object.freeze({
    stationTrades: "tradeID",
    jobs: "jobID",
    miningDeposits: "depositID",
    industryJobs: "jobID",
    industryDailyTotals: "totalID",
    industryPilots: "pilotID",
    industryBlueprints: "blueprintAssetID",
    replacementDemands: "demandID",
    campaignDemands: "demandID",
    salvageSites: "siteID",
    salvageJobs: "jobID",
    procurementOrders: "orderID",
    npcRestockLines: "lineKey",
  });
  const persistenceDirtyIDs = new Map(
    PERSISTENCE_COLLECTIONS.map((name) => [name, new Set()]),
  );
  const persistenceRemovedIDs = new Map(
    PERSISTENCE_COLLECTIONS.map((name) => [name, new Set()]),
  );
  let persistenceFullRewriteRequired = false;
  let persistenceTelemetryDirty = false;
  let persistenceMetaDirty = false;
  let persistenceClocksDirty = false;
  let persistenceMineralPolicyDirty = false;
  let persistenceNpcRestockDirty = false;
  let economyDirty = false;
  // X3/W20 (port 261126.2, R38 Q4): how many economy writes have been ACKNOWLEDGED (a successful stateStore.writeState).
  // The retention prune's budget window advances on THIS, not on the npcRuntimeState journal mark. The mark moves on every
  // take (flights/actors persist each pass, far more often than the economy flush), so a mark-keyed window reset every pass
  // while the removed rows only left on the economy flush (~2-4 min): one flush carried 6-9 x 150 deletes (900-1350) =
  // the 1.2-2.1 s npc FINALs. Bumped in clearEconomyPersistenceDirtyState, which persistState reaches only AFTER writeState
  // returns success and with NO await between buildEconomyPersistenceBatch and it (both writeState and persistState are
  // synchronous - R38 Q4 T1: see the persistState / writeState row), so the take and the ack are atomic: no prune pass can
  // run between them, so no removals ride a second flush on a fresh 150 (the <=150-per-flush bound is exact, not <=300). A
  // FAILED write never reaches the clear and does not bump, so the window stays closed and the prune cannot over-delete (T2).
  let economyAckEpoch = 0;
  // b28 solo split: bumped by every row, meta or full-rewrite mark (not by clocks or telemetry), so a
  // shared allocation index can be reused while the rows it was built from are unchanged.
  let allocationReferenceEpoch = 0;

  function invalidateIndustryProjection() {
    industryProjectionRevision += 1;
    industryProjectionCache = null;
  }

  // The engine's own derivation, not a second copy of it: this names the option
  // the split writer will read, and a spelling that drifted would silently turn a
  // marked delta back into a full rewrite.
  const persistenceOptionName = collectionOptionName;

  // #617 option A: the pulse-end blanket restate. Off while the delta pulse is being proven (detector runs).
  // Default ON (owner, 24 Nov, .11): xeve key livingEconomyDeltaPulseEnabled (absent = true). Two env names per setting
  // (MK-9): the schema name wins (the config manager has already put it into `config`), then the short name, then the
  // xeve key. The `deltaPulse` option (tests) beats all. Both names set and different = one warning.
  function shortEnvName(shortName, schemaName, shortValue, configValue) {
    if (shortValue === undefined) return undefined;
    if (process.env[schemaName] === undefined) return shortValue;
    if (shortValue !== configValue) {
      log.warn(`[LivingEconomy] ${shortName} and ${schemaName} are both set and differ; ${schemaName} is used.`);
    }
    return undefined;
  }
  function deltaPulseWanted() {
    if (typeof options.deltaPulse === "boolean") return options.deltaPulse;
    const short = { 1: true, 0: false }[process.env.EVEJS_ECONOMY_DELTA_PULSE];
    const configured = config.livingEconomyDeltaPulseEnabled !== false;
    return shortEnvName("EVEJS_ECONOMY_DELTA_PULSE", "EVEJS_LIVING_ECONOMY_DELTA_PULSE_ENABLED", short, configured) ?? configured;
  }
  const pulseBlanketMark = !deltaPulseWanted();
  // In delta-pulse mode the safety net: every Nth pulse restates every row, and so does the shutdown checkpoint.
  // N = 10 (owner, 24 Nov): a hard crash loses at most ~10 pulses (~2.6 min at 15.8 s) of an unmarked write.
  // Precedence: option (tests), env EVEJS_LIVING_ECONOMY_FULL_RESTATE_EVERY_PULSES (in config), env
  // EVEJS_ECONOMY_FULL_RESTATE_EVERY, xeve key livingEconomyFullRestateEveryPulses.
  const shortRestateEvery = process.env.EVEJS_ECONOMY_FULL_RESTATE_EVERY;
  const fullRestateEveryPulses = Math.max(1, Math.floor(Number(
    options.fullRestateEveryPulses ?? shortEnvName("EVEJS_ECONOMY_FULL_RESTATE_EVERY",
      "EVEJS_LIVING_ECONOMY_FULL_RESTATE_EVERY_PULSES", shortRestateEvery === undefined ? undefined : Number(shortRestateEvery),
      Number(config.livingEconomyFullRestateEveryPulses)) ??
    config.livingEconomyFullRestateEveryPulses ?? 10)) || 10);
  let pulsesSinceFullRestate = 0;
  // R0 diag (n1): the reason of the pending full restate, so the statePersist write can say WHY it restated (pulse-periodic /
  // pulse-blanket / shutdown) in the diag line splitStorage logs when EVEJS_DELETE_KEY_CLASSES=1. Diagnostic only.
  let lastFullRestateReason = null;
  function markFullRestate(reason) {
    lastFullRestateReason = reason;
    pulseTiming.statePersistFullRewriteReasons[reason] = (pulseTiming.statePersistFullRewriteReasons[reason] || 0) + 1;
    markEconomyFullRewrite();
  }

  // #617 option A: dev/test detector for unmarked mutations (livingEconomyDeltaDetector.js). Null in production.
  const deltaDetector = options.deltaDetector === true || process.env.EVEJS_ECONOMY_DELTA_DETECTOR === "1"
    ? require(path.join(__dirname, "./livingEconomyDeltaDetector")).createDeltaDetector({
      collections: PERSISTENCE_COLLECTIONS,
      idFields: PERSISTENCE_ID_FIELDS,
      splitKeys: require(path.join(__dirname, "./livingEconomySplitStorage")),
    })
    : null;

  function persistenceRecordID(value, collection) {
    if (value && typeof value === "object") {
      return String(value[PERSISTENCE_ID_FIELDS[collection]] || "").trim();
    }
    return String(value == null ? "" : value).trim();
  }

  function markEconomyDirty(collection, recordOrID) {
    allocationReferenceEpoch += 1;
    invalidateIndustryProjection();
    economyDirty = true;
    if (!persistenceDirtyIDs.has(collection)) {
      persistenceFullRewriteRequired = true;
      if (deltaDetector) deltaDetector.hooks.full();
      return;
    }
    const entityID = persistenceRecordID(recordOrID, collection);
    if (!entityID) {
      persistenceFullRewriteRequired = true;
      if (deltaDetector) deltaDetector.hooks.full();
      return;
    }
    if (deltaDetector) deltaDetector.hooks.dirty(collection, entityID);
    persistenceDirtyIDs.get(collection).add(entityID);
    persistenceRemovedIDs.get(collection).delete(entityID);
  }

  function markEconomyRemoved(collection, recordOrID) {
    allocationReferenceEpoch += 1;
    if (collection === "replacementDemands") handoutRequestRevision++;
    invalidateIndustryProjection();
    economyDirty = true;
    if (!persistenceRemovedIDs.has(collection)) {
      persistenceFullRewriteRequired = true;
      if (deltaDetector) deltaDetector.hooks.full();
      return;
    }
    const entityID = persistenceRecordID(recordOrID, collection);
    if (!entityID) {
      persistenceFullRewriteRequired = true;
      if (deltaDetector) deltaDetector.hooks.full();
      return;
    }
    if (deltaDetector) deltaDetector.hooks.removed(collection, entityID);
    persistenceRemovedIDs.get(collection).add(entityID);
    persistenceDirtyIDs.get(collection).delete(entityID);
  }

  function markEconomyMetaDirty() {
    allocationReferenceEpoch += 1;
    invalidateIndustryProjection();
    economyDirty = true;
    persistenceMetaDirty = true;
    if (deltaDetector) deltaDetector.hooks.meta();
  }

  // #617 A: a stage that changed the mineral reserve policy says so (a delta write otherwise leaves its row alone).
  function markEconomyMineralPolicyDirty() {
    economyDirty = true;
    persistenceMineralPolicyDirty = true;
    if (deltaDetector) deltaDetector.hooks.group("mineralPolicy");
  }

  // #617 A: persist-only meta mark for diagnostics (stage failures): no allocation epoch bump and no industry
  // projection drop, because nothing the allocation index or the projection reads changed (R21).
  function markEconomyMetaPersistOnly() {
    economyDirty = true;
    persistenceMetaDirty = true;
    if (deltaDetector) deltaDetector.hooks.meta();
  }

  function markEconomyTelemetryDirty() {
    invalidateIndustryProjection();
    economyDirty = true;
    persistenceTelemetryDirty = true;
    if (deltaDetector) deltaDetector.hooks.group("telemetry");
  }

  function markEconomyClocksDirty() {
    invalidateIndustryProjection();
    economyDirty = true;
    persistenceClocksDirty = true;
    if (deltaDetector) deltaDetector.hooks.group("clocks");
  }

  // b22 R2: the NPC restock row changed (a restock, a prune or a table wrap); its own flat row is rewritten.
  function markNpcRestockDirty() {
    economyDirty = true;
    persistenceNpcRestockDirty = true;
    if (deltaDetector) deltaDetector.hooks.group("npcRestock");
  }

  function markEconomyFullRewrite() {
    allocationReferenceEpoch += 1;
    invalidateIndustryProjection();
    economyDirty = true;
    persistenceFullRewriteRequired = true;
    persistenceTelemetryDirty = true;
    persistenceClocksDirty = true;
    persistenceMetaDirty = true;
    persistenceMineralPolicyDirty = true;
    if (deltaDetector) deltaDetector.hooks.full();
  }

  function clearEconomyPersistenceDirtyState() {
    // W20 Q4: the prune budget window advances HERE, the ACK of a successful write (persistState calls this only after
    // writeState returns success, with no await between buildEconomyPersistenceBatch and this - so the take and the ack
    // are one synchronous step). A failed write never reaches here, so the window stays closed (see economyAckEpoch).
    economyAckEpoch += 1;
    for (const set of persistenceDirtyIDs.values()) set.clear();
    for (const set of persistenceRemovedIDs.values()) set.clear();
    persistenceFullRewriteRequired = false;
    persistenceTelemetryDirty = false;
    persistenceClocksDirty = false;
    persistenceMineralPolicyDirty = false;
    persistenceNpcRestockDirty = false;
    persistenceMetaDirty = false;
    economyDirty = false;
  }

  // The telemetry row (140 snapshots, 4 MB on a played world) changes only when
  // a snapshot is captured, yet every pulse's full rewrite used to clone and
  // compare it. It is left out while it is provably what was last written: same
  // state object, same capture sequence. Anything else -- a reload, a reset, a
  // capture -- writes it again.
  let writtenTelemetry = null;
  function telemetryFingerprint() {
    const current = runtimeState && runtimeState.telemetry;
    if (!current || typeof current !== "object") return "none";
    return `${current.nextSequence}:${current.lastSnapshotAtMs}:` +
      `${Array.isArray(current.snapshots) ? current.snapshots.length : -1}`;
  }
  function telemetryUnchangedSinceWrite() {
    return writtenTelemetry !== null && writtenTelemetry.state === runtimeState &&
      writtenTelemetry.fingerprint === telemetryFingerprint();
  }

  function buildEconomyPersistenceBatch() {
    let namedMutations = 0;
    for (const collection of PERSISTENCE_COLLECTIONS) {
      namedMutations += persistenceDirtyIDs.get(collection).size;
      namedMutations += persistenceRemovedIDs.get(collection).size;
    }
    // Dirty, but nobody named what changed: restate every row rather than risk
    // dropping a mutation. Counters and telemetry live in flat rows that a delta
    // rewrites anyway, so they do not force this.
    const fallbackFullRewrite = economyDirty && namedMutations === 0 &&
      !persistenceTelemetryDirty && !persistenceClocksDirty && !persistenceMetaDirty && !persistenceMineralPolicyDirty &&
      !persistenceNpcRestockDirty;
    const batch = {
      fullRewrite: persistenceFullRewriteRequired || fallbackFullRewrite,
      fallbackFullRewrite,
      telemetryDirty: persistenceTelemetryDirty && !telemetryUnchangedSinceWrite(),
      clocksDirty: persistenceClocksDirty,
      mineralPolicyDirty: persistenceMineralPolicyDirty,
      npcRestockDirty: persistenceNpcRestockDirty,
    };
    for (const collection of PERSISTENCE_COLLECTIONS) {
      batch[persistenceOptionName("dirty", collection)] =
        [...persistenceDirtyIDs.get(collection)];
      batch[persistenceOptionName("removed", collection)] =
        [...persistenceRemovedIDs.get(collection)];
    }
    return batch;
  }

  let skippedWriteAfterShutdownLogged = false;
  const collisionReported = new Set();
  const collisionSiteReported = new Set();
  const cycleFloorChecked = new Set();
  let deploymentRowTelemetry = null;
  const tombstoneBlockLogged = new Set();
  // A clean cache is not proof that the last durable checkpoint was acknowledged.
  // Non-durable pulse writes deliberately leave this receipt owed.
  let owedDurableFence = null;
  // R38 (W36, owner 19:32; R38 21:39 fix): a retryable durable caller (the faction source
  // checkpoint under a market fill recovery) waits for ITS OWN write's durable ack, and the
  // owed short-circuit applies ONLY to a caller whose rows already rode the owed batch
  // (options.refence === true: the checkpoint verified its source records are unchanged). A
  // force/marking caller takes the normal path (write -> fence -> new receipt), so rows it
  // marked after the owed batch was posted are never reported durable by that older batch's
  // ack. The retry polls the receipt instead of re-writing the dirty economy; 20 s is the
  // bounded total wait, past which one WARN names the give-up and the caller fails closed
  // with its rows still dirty.
  const configuredOwedFenceGiveUpMs = Number(options.owedFenceGiveUpMs);
  const owedFenceGiveUpMs = Number.isFinite(configuredOwedFenceGiveUpMs) && configuredOwedFenceGiveUpMs >= 0
    ? configuredOwedFenceGiveUpMs : 20_000;
  const canStageEconomyFence = () => typeof stateStore.stageDurably === "function" &&
    typeof stateStore.isStagedDurable === "function" && stateStore.isStagingEnabled?.() === true;
  const isStateStagedDurable = staged => typeof stateStore.isStagedDurable === "function"
    ? stateStore.isStagedDurable(staged) : staged?.success === true;
  // Only a fence this code recorded as pending from a retryable caller carries stagedAtMs
  // (the bounded-wait stamp); a pulse/overflow (non-retryable) owed mark keeps the old path.
  const owedFencePending = () => Boolean(owedDurableFence) && owedDurableFence.retryable === true &&
    isFencePending(owedDurableFence) && Number.isFinite(Number(owedDurableFence.stagedAtMs));
  // b24 D1.3 site 2: `boundedWait` opts a resumable non-retryable caller into the
  // shared tick wait budget. A wait that runs out is pending, which such a caller
  // already gets (as false) at the 5 s cap today: nothing is acknowledged early,
  // only the freeze is shorter. Callers that ignore the result, custody, startup
  // and shutdown fences keep the 5 s fence (persistenceSyncBudget's #430a rule).
  let lastFencePending = false; // the last persistState returned false because its fence is pending
  function takeStagedEconomyReceipt() {
    try {
      const staged = stateStore.stageDurably();
      return staged && (staged.success === true || staged.pending === true) ? staged : null;
    } catch (error) { return null; }
  }
  // The owed write is polled, never re-written: no game-thread wait, and no 250 ms cap that
  // re-posts the whole dirty economy behind the same npc chunk train. The staged receipt is
  // taken before the store's handoff, so its journal mark predates the batch it posts. A
  // receipt taken while an older batch of the table was already in flight carries that older
  // batch's mark, which its own ack cannot pass; the poll then takes a fresh receipt (the
  // handoff is a no-op unless newer rows are dirty), so the next batch's ack settles the wait
  // instead of a false give-up.
  function fenceOwedEconomyState(options) {
    const owed = owedDurableFence;
    if (!owed) return true;
    if (owed.staged && isStateStagedDurable(owed.staged)) { owedDurableFence = null; return true; }
    const staged = takeStagedEconomyReceipt();
    if (staged && isStateStagedDurable(staged)) { owedDurableFence = null; return true; }
    if (staged) owedDurableFence = { ...owed, staged };
    const receipt = staged || owed.staged || null;
    const waitedMs = Math.max(0, Date.now() - Number(owed.stagedAtMs || 0));
    if (waitedMs >= owedFenceGiveUpMs) {
      owedDurableFence = null;
      log.warn(`[LivingEconomy] economy checkpoint gave up waiting ${Math.round(waitedMs)} ms for its own save ack; ` +
        `the caller fails closed and the rows stay dirty (caller=${options.caller || "economy.persistState"})`);
      return false;
    }
    throw pendingError({ ...(receipt || {}), errorMsg: receipt?.errorMsg || owed.errorMsg || "FLUSH_PENDING" });
  }
  function fenceEconomyState(options) {
    const retryable = options.retryable === true && options.defaultWait !== true;
    // R38 21:39: only a caller whose rows already rode the owed batch (an unchanged refence
    // retry) polls it. A force/marking caller falls through: its rows are written and fenced
    // by THIS call, so no older batch's ack can report them durable (R2 economy-unmarked).
    if (retryable && options.refence === true && canStageEconomyFence() && owedFencePending()) {
      return fenceOwedEconomyState(options);
    }
    // An unchanged retry's first fence keeps the staged receipt of the batch it posts: the
    // receipt's journal mark is read BEFORE the handoff, so that batch's own ack (or a later
    // one, FIFO) passes it. A first write never stages early: posting its rows before the
    // next persist could let an older commit supersede newer source rows (R2 economy-unmarked).
    const receipt = retryable && options.refence === true && canStageEconomyFence() && !owedDurableFence
      ? takeStagedEconomyReceipt() : null;
    if (receipt && isStateStagedDurable(receipt)) { owedDurableFence = null; return true; }
    const fenceOptions = retryable
      ? { syncWaitMs: getSyncWaitMs(), caller: "economy.persistState" }
      : options.boundedWait === true && process.env.EVEJS_ECONOMY_BOUNDED_FENCE !== "0"
        ? { syncWaitMs: getSyncWaitMs(), caller: options.caller || "economy.checkpoint-bounded" }
        : { caller: options.caller || "economy.checkpoint-438" };
    let result;
    try { result = stateStore.flushDurably(fenceOptions); }
    catch (error) {
      if (!isFencePending(error)) {
        owedDurableFence = { success: false, errorMsg: error.message };
        reportFailure("statePersist", "checkpoint", error);
        return false;
      }
      result = { success: false, pending: true, busy: true, timedOut: error.timedOut === true, errorMsg: error.message };
    }
    if (result?.success === true) { owedDurableFence = null; return true; }
    if (isFencePending(result)) {
      // Stamp when this fence became owed (the bounded total wait) and keep an unchanged
      // retry's receipt: later attempts poll that batch's ack instead of re-writing.
      owedDurableFence = { ...(result || { success: false, errorMsg: "FLUSH_FAILED" }),
        ...(receipt ? { staged: receipt } : {}), stagedAtMs: Date.now(), retryable };
      // R38 21:39 / M2c: W36 gated this throw on its refence-adjusted variable, so the
      // overflow (defaultWait) path turned a pending fence into a hard failure. The
      // checkpoint's retry contract is the caller's own retryable flag.
      if (options.retryable === true) throw pendingError(result);
      lastFencePending = true;
      return false;
    }
    owedDurableFence = result || { success: false, errorMsg: "FLUSH_FAILED" };
    reportFailure("statePersist", "checkpoint", new Error(result?.errorMsg || "FLUSH_FAILED"));
    return false;
  }
  const isStoreShuttingDown = () => typeof options.isShutdownInProgress === "function"
    ? options.isShutdownInProgress() === true
    : require("../../../gameStore").isShutdownInProgress() === true;
  function persistState(nowMs = simNow(), options = {}) {
    lastFencePending = false;
    if (!runtimeState) {
      return false;
    }
    // #388: once the store's shutdown flush has begun, any write is refused. A pulse that
    // outlived the shutdown hook (hung, abandoned) must not report that as a failure: the
    // the dirty marks stay set and the work reruns at the next boot. Returns false (fail closed), one info line.
    if (isStoreShuttingDown()) {
      if (!skippedWriteAfterShutdownLogged) {
        skippedWriteAfterShutdownLogged = true;
        log.info("[LivingEconomy] store is shutting down: economy writes refused, the work reruns at the next boot");
      }
      // Fail closed: persistState is a durable fence, and a caller that sees true goes on to
      // daemon calls / item moves with no durable intent. The work reruns at the next boot.
      return false;
    }
    // R39 1 Dec 12:29 (W57): the retry contract has exactly two legal shapes for a retryable
    // durable caller - refence (its rows already rode the owed batch: poll that ack) or force
    // (its rows are dirty: this call writes and fences them). With neither, a clean economy
    // would fall through '!force && !dirty -> true' below and report a durable intent that no
    // batch carries. Refuse it as a programming error: treating it as a refence would poll a
    // batch the caller says it did not ride (or an empty barrier) and still ack nothing of
    // its own, and dropping an owed receipt first would lose the only real fence in play.
    // The only current retryable caller (livingFactionCheckpoint.js:61) always passes one of
    // the two (refence = unchanged, force = !unchanged), so its behaviour is unchanged.
    if (options.durable === true && options.retryable === true &&
        options.refence !== true && options.force !== true) {
      throw new Error("LIVING_ECONOMY_RETRYABLE_PERSIST_WITHOUT_FENCE: a retryable durable caller " +
        `must pass refence (its rows rode the owed batch) or force (its rows are dirty); caller=${options.caller || "economy.persistState"}`);
    }
    // R38 (W36/W37): a retryable durable caller whose rows already rode the owed batch
    // (refence: the checkpoint verified its source records are unchanged) polls that write's
    // own ack before anything else, and never writes the dirty economy again while it waits.
    // A force/marking caller's rows are not in the owed batch: it comes here only to drop the
    // old receipt, then takes the normal write -> fence path below and the ack it reports
    // covers them, so no later refence poll can report the old receipt for rows it does not
    // carry.
    if (options.durable === true && options.retryable === true && options.defaultWait !== true &&
        canStageEconomyFence() && owedFencePending()) {
      if (options.refence === true) return fenceOwedEconomyState(options);
      owedDurableFence = null;
    }
    if (options.durable === true && !economyDirty && (options.refence === true || owedDurableFence)) {
      return fenceEconomyState(options);
    }
    runtimeState.updatedAtMs = nowMs;
    // Nothing marked dirty means nothing to write. A no-op here is the whole
    // point: the pulse runs constantly whether or not the economy moved.
    if (options.force !== true && !economyDirty) {
      return true;
    }
    const batch = buildEconomyPersistenceBatch();
    try {
        const result = stateStore.writeState(runtimeState, {
          ...batch,
          fullRewrite: options.fullRewrite === true || batch.fullRewrite,
        borrowReference: true,
        force: true,
        trustedNormalizedState: true,
        // R0 diag (n1): WHY this write restates (or "delta"), for the split storage's diag line. Only set when the diag env is on.
        ...(process.env.EVEJS_DELETE_KEY_CLASSES === "1"
          ? { diagRestateReason: batch.fullRewrite ? (lastFullRestateReason || "full-rewrite") : "delta" }
          : {}),
      });
      if (!result || result.success !== true) {
        reportFailure("statePersist", "checkpoint", new Error(result?.errorMsg || "WRITE_FAILED"));
        return false;
      }
      if (batch.telemetryDirty === true) {
        writtenTelemetry = { state: runtimeState, fingerprint: telemetryFingerprint() };
      }
      // b30 econ pulse slices Part B: the write's shape (the store's own counts, no clock),
      // so a slow statePersist slice reads as "compared every row" or "wrote many rows".
      lastStateWrite = describeStateWrite(result, batch);
      if (batch.fullRewrite) lastFullRestateReason = null;   // R0 diag: the reason belonged to this restate
      clearEconomyPersistenceDirtyState();
      if (options.durable === true) {
        return fenceEconomyState(options);
      }
      return true;
    } catch (error) {
      if (isFencePending(error)) {
        if (options.retryable === true) throw error;
        lastFencePending = true;
        return false;
      }
      reportFailure("statePersist", "checkpoint", error);
      return false;
    }
  }

  // b24 review note 2: a bounded checkpoint (boundedWait) whose save is still queued throws a
  // pending-typed error, not a failure: the pulse registry resumes the stage, failItem skips it,
  // so it never reads as STALLED or a failed pulse. One info line a minute per caller says so.
  // A real failure still throws the plain error and is reported as before.
  function checkpointOrThrow(nowMs, options, failedMessage) {
    if (persistState(nowMs, options)) return;
    if (!lastFencePending) throw Error(failedMessage);
    notePendingCheckpoint(options.caller || "economy.checkpoint-bounded");
    throw pendingError({ timedOut: true }, failedMessage.replace(/_FAILED$/, "_PENDING"));
  }
  const pendingCheckpointLines = new Map(); // caller -> { atMs, more }
  function notePendingCheckpoint(caller) {
    // Wall clock on purpose: an operator log rate limit, not world time.
    const pendingLogWallMs = Date.now();
    const row = pendingCheckpointLines.get(caller);
    if (row && pendingLogWallMs - row.atMs < 60_000) { row.more += 1; return; }
    pendingCheckpointLines.set(caller, { atMs: pendingLogWallMs, more: 0 });
    log.info(`[LivingEconomy] checkpoint ${caller} is waiting for the save queue (pending, resumes on the next pass)` +
      (row && row.more > 0 ? `; ${row.more} more since the last line` : ""));
  }

  // #272: the resumable form of persistState(nowMs, { durable: true }). The rows
  // are written exactly as there; the fence is a queued journal handoff, so a
  // busy persistence worker returns `pending` instead of freezing the tick. The
  // caller must not act on the rows until isStagedDurable(result) is true.
  function stageStateDurably(nowMs = simNow()) {
    if (!persistState(nowMs)) return { success: false, errorMsg: "WRITE_FAILED" };
    const staged = typeof stateStore.stageDurably === "function" ? stateStore.stageDurably() : stateStore.flushDurably();
    if (!staged || (staged.success !== true && staged.pending !== true)) {
      reportFailure("statePersist", "checkpoint", new Error(staged?.errorMsg || "FLUSH_FAILED"));
      return staged || { success: false, errorMsg: "FLUSH_FAILED" };
    }
    return staged;
  }

  function checkpointXEveSourceJournal(options = {}) {
    initialize(simNow());
    const result = stateStore.flushSourceJournalDurably({ background: options.background !== false, caller: options.caller });
    if (isFencePending(result)) return result;
    return result && result.success === true
      ? result
      : { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_CHECKPOINT_FAILED" };
  }
  // #438: the producer now owns a durable intent key (producerKey on the journal row), so a pending source fence is
  // resumable: addEvent throws pending, the next tick re-offers the same identity. The checkpoint therefore queues
  // on the shared 250 ms bucket and never falls back to a synchronous 5 s wait.
  // Only an OWNED identity (a job event with a producer key, inside the 4096 cap) may go pending. A jobless event or an
  // overflow event has no key to resume from, so a pending result would re-mint it: those keep the 5 s foreground fence.
  function sourceFenceOptions(owned) {
    return owned ? { background: true, caller: "economy.source-addEvent" }
      : { background: false, caller: "economy.source-addEvent-438" };
  }
  function checkpointAddEventSource(owned) {
    return checkpointXEveSourceJournal(sourceFenceOptions(owned));
  }

  function markLivingStateDirty(changedFlight = null) {
    worldPort.markFlightDirty(changedFlight);
  }

  // Merge, not replace: tick() and forcePulse() are both entry points and
  // forcePulse is routinely called with no options at all. A caller that names
  // one member must not silently uninstall the other two.
  function installWorldPort(options = {}) {
    const next = {
      notifyFetchFreightLoss: typeof options.notifyFetchFreightLoss === "function"
        ? options.notifyFetchFreightLoss : worldPort.notifyFetchFreightLoss,
      markFlightDirty: typeof options.markLivingStateDirty === "function"
        ? options.markLivingStateDirty
        : worldPort.markFlightDirty,
      assignFreightRoute: typeof options.assignFreightRoute === "function"
        ? options.assignFreightRoute
        : worldPort.assignFreightRoute,
      salvageRecoveryAdapters:
        options.salvageRecoveryAdapters && typeof options.salvageRecoveryAdapters === "object"
          ? options.salvageRecoveryAdapters
          : worldPort.salvageRecoveryAdapters,
      syncManufacturerWorkplaces: typeof options.syncManufacturerWorkplaces === "function"
        ? options.syncManufacturerWorkplaces : worldPort.syncManufacturerWorkplaces,
      manufacturerWorkplaceMatches: typeof options.manufacturerWorkplaceMatches === "function"
        ? options.manufacturerWorkplaceMatches : worldPort.manufacturerWorkplaceMatches,
      getActorByID: typeof options.getActorByID === "function"
        ? options.getActorByID : worldPort.getActorByID,
    };
    worldPort = Object.freeze(next);
    return worldPort;
  }

  // THE ONE STATION VIEW MANUFACTURER ELIGIBILITY IS STAMPED AGAINST.
  //
  // A worker may be handed factory work only where the scheduler will install a
  // line, and the scheduler installs against the faction industry view: the
  // authorized industry bases with their planning production profile, plus the
  // stations of factions that have no employer. Eligibility used to be stamped by
  // two writers reading two lists -- this sync against the raw catalog, the
  // pulse's seed() against that view -- so four empire stations whose raw catalog
  // entry has no production flipped between eligible and ineligible each time the
  // other writer ran (48 rows against 70), and every flip rewrote the workforce.
  // Both writers now read this view. It is recomputed by the production pulse
  // and held between pulses, so the per-tick sync costs nothing extra. Before the
  // territory plan exists the raw catalog IS the view (nothing is carved out of it).
  function getIndustryStationView() {
    if (industryStationView) return industryStationView;
    if (!getCorporationStockLedger().factionAccess.active()) return catalog.STATIONS;
    industryStationView = createFactionSupply().stations();
    return industryStationView;
  }

  const pilotUsageRevision = usage => usage ? `${usage.state}:${usage.revision}` : "none";
  // Revision, not identity: the index republishes only when a faction gains or
  // loses a type. A change landing mid-pulse would swap the station view under
  // later stages and clear route opportunities mid-plan, so it waits for the
  // next tick outside a pulse, which is where the next pulse starts.
  let industryAccessGrantFencePending = false;
  function ensureIndustryT1Access(nowMs) {
    if (!runtimeState || pilotProductionUsage?.state !== "available") return;
    const access = require("./livingExoticMaterials").t1Access;
    if (!access.complete(runtimeState)) {
      if (!getCorporationStockLedger().factionAccess.active()) return;
      const granted = access.grant(runtimeState, createFactionSupply().stations(), nowMs);
      industryAccessGrantFencePending ||= granted > 0;
    }
    const transport = require("./livingExoticMaterials").manufacturerBuildRights;
    if (!transport.complete(runtimeState) && getCorporationStockLedger().factionAccess.active()) {
      industryAccessGrantFencePending = transport.grant(runtimeState, nowMs) > 0 || industryAccessGrantFencePending;
    }
    if (!industryAccessGrantFencePending) return;
    markEconomyMetaDirty();
    // Resumable: the pending flag stays set and the next pass fences again (b24 bounded wait).
    checkpointOrThrow(nowMs, { force: true, durable: true, boundedWait: true, caller: "economy.industry-grant" },
      "INDUSTRY_T1_ACCESS_GRANT_PERSIST_FAILED");
    industryAccessGrantFencePending = false;
  }
  function syncPilotProductionUsage(usage, nowMs = simNow()) {
    if (usage === undefined) return;
    if (pulsePromise) {
      pendingPilotProductionUsage = usage;
      return;
    }
    pendingPilotProductionUsage = undefined;
    const changed = pilotUsageRevision(usage) !== pilotUsageRevision(pilotProductionUsage);
    pilotProductionUsage = usage;
    // b24 review note 1: the invalidation must run even when the grant's fence throws
    // (pending): the retry sees `changed` false and would otherwise never invalidate.
    try {
      ensureIndustryT1Access(nowMs);
    } finally {
      if (changed) {
        industryStationView = null;
        industryStationLookup = null;
        invalidateIndustryProjection();
        notifyExternalFreightDemandMutation();
      }
    }
  }

  // A design grant must be durable before startup publishes the pilots, even
  // when no production pulse will run. This installs no jobs and consumes no inputs.
  function prepareIndustryT1Access(usage, nowMs = simNow()) {
    if (!on("livingEconomy") || usage?.state !== "available" ||
        !getCorporationStockLedger().factionAccess.active()) return;
    initialize(nowMs);
    syncPilotProductionUsage(usage, nowMs);
  }

  let manufacturerResearchPlanner = null;
  function planManufacturerResearchCollections() {
    if (!runtimeState || pulsePromise || !on("livingEconomy")) return [];
    manufacturerResearchPlanner ||= require("../../../_secondary/manufacturerTransport/researchPlanner").createResearchPlanner({
      goods: require("./factionProductionGoods.json"), industry: require("./livingExoticMaterials").industry,
      schedulable: require("./livingEconomyIndustrialWorkforce").isSchedulablePilotRow,
      factionOf: corporationID => Number(require("./factionProductionOwners").getEmployer(corporationID)?.factionID) || 0,
      activeJobs: industry.listActiveJobs,
      producerCeiling: (station, good) => catalog.getProducerCeiling({
        ...catalog.getFactionIndustryStation(station), pilotProductionUsage: station.pilotProductionUsage,
      }, good),
    });
    return manufacturerResearchPlanner.plans({ state: runtimeState, usage: pilotProductionUsage,
      ledger: getCorporationStockLedger() });
  }

  // Station lookup over the SAME view (see getIndustryStationView), for readers
  // that ask "is there a facility here" one station at a time, such as the census
  // role-work evaluation. The public catalog is the wrong authority for that: it
  // lists the four empire industry bases and the pirate headquarters without a
  // production profile although the scheduler runs lines there. The index is
  // built once per view (the production pulse replaces the view), so the census
  // pays a Map read per Manufacturer and no scan. A station the view does not
  // contain is not a place the scheduler will install, so its raw catalog
  // production profile is withheld rather than taken as a facility.
  function getIndustryStationLookup() {
    const view = getIndustryStationView();
    if (view === catalog.STATIONS) return (stationID) => catalog.getStation(stationID);
    if (!industryStationLookup || industryStationLookup.view !== view) {
      industryStationLookup = {
        view,
        byID: new Map(view.map((entry) => [Number(entry.stationID), entry])),
      };
    }
    const byID = industryStationLookup.byID;
    return (stationID) => {
      const inView = byID.get(Number(stationID));
      if (inView) return inView;
      const raw = catalog.getStation(stationID);
      return raw ? { ...raw, production: {} } : null;
    };
  }

  function syncManufacturerActors(actors, nowMs = simNow()) {
    if (actors === undefined) return null;
    initialize(nowMs);
    authoritativeManufacturerActors = actors;
    const result = workforce.syncAuthoritativeManufacturers(
      runtimeState,
      actors,
      nowMs,
      { stations: getIndustryStationView(), authorizeWorkplace: createFactionSupply().authorizeWorkplace,
        workplaceProjectionMatches: worldPort.manufacturerWorkplaceMatches },
    );
    if (result && (result.changed || result.workplaceActorUpdates?.length)) {
      markEconomyFullRewrite();
      // Identity rows are needed by the first production pulse and must not
      // disappear if the server stops before that pulse reaches persistence.
      if (persistState(nowMs, { durable: result.workplaceActorUpdates?.length > 0, caller: "economy.workforce-sync" })) {
        // The workforce station is the durable authority. If population saving
        // stops here, the next sync repairs only the actor/contract projection.
        worldPort.syncManufacturerWorkplaces?.(result.workplaceActorUpdates || []);
      }
    }
    return result;
  }

  const pendingSourceEvents = new Map();
  let pendingSourceEpoch = null, pendingIntentMaxEntries = 0;
  // #452 S1e: producers mutate the job BEFORE addEvent and the caller swallows a pending result, so some offers are never
  // re-made and their frozen entry would sit until a restart. Age is counted in COMPLETED economy pulses with event
  // production available, never in wall ms: a slow pulse, a late first pulse after boot or an X-Eve pause must not
  // age a real retry. An entry not re-offered for ORPHAN_AFTER_PULSES such pulses is released (with its journal key)
  // once the source journal is durable and X-Eve holds the event. Swept once per completed pulse, outside addEvent.
  const pendingSourceSince = new Map(); // key -> economyPulseSeq when it was held (a re-offer re-stamps it)
  let economyPulseSeq = 0, sweepCursor = 0;
  // 128 kernel lookups (each clones a stored record, ~7 us) keep a sweep near 1 ms; Perf's bound is <= 256.
  const ORPHAN_AFTER_PULSES = 4, SWEEP_CHECKS_MAX = 128, CATCHUP_MAX = 8;
  // b26 #438 option B: held JOBLESS events (key "jobless:<eventID>") are never re-offered and were never published
  // live, so the sweep replays them directly (idempotent by sourceEventID; no receipt lookup) at the first completed
  // pulse after they were held, up to JOBLESS_REPLAYS_MAX per sweep: a stall of a few hundred industry starts drains in
  // a few pulses, not at 8 a pulse. They may hold at most JOBLESS_HELD_MAX of the 4096 slots, so a long stall never
  // pushes keyed job events (which need their key for the re-offer) onto the 5 s overflow path.
  const JOBLESS_PREFIX = "jobless:", JOBLESS_AFTER_PULSES = 1, JOBLESS_REPLAYS_MAX = 64, JOBLESS_HELD_MAX = 2048;
  let pendingJoblessCount = 0, joblessReplays = 0, sourceEventsLostAtBoot = 0;
  const isJoblessKey = key => typeof key === "string" && key.startsWith(JOBLESS_PREFIX);
  let maxSweepMs = 0;
  function holdSourceIntent(key, event) {
    if (isJoblessKey(key) && !pendingSourceEvents.has(key)) pendingJoblessCount++;
    pendingSourceEvents.set(key, event);
    pendingSourceSince.set(key, economyPulseSeq);
    pendingIntentMaxEntries = Math.max(pendingIntentMaxEntries, pendingSourceEvents.size);
  }
  // Called by tick once per pulse that finished with no failed stage. A pulse that ends with production paused does not
  // count: the producers could not re-offer in it.
  function completeEconomyPulse(nowMs) {
    if (getXEveEventBridge().getStatus?.({ nowMs })?.productionPaused === true) return 0;
    economyPulseSeq++;
    return sweepOrphanedSourceIntents(nowMs);
  }
  function sweepOrphanedSourceIntents(nowMs) {
    // A changed epoch empties the map at the next addEvent; never release rows of the old epoch from here.
    if (pendingSourceEvents.size === 0 || pendingSourceEpoch !== runtimeState.createdAtMs) return 0;
    const sweepStart = process.hrtime.bigint(); // whole sweep: age scan, flush call, lookups, catch-up
    const aged = [], joblessDue = [];
    for (const [key, heldAtSeq] of pendingSourceSince) {
      if (isJoblessKey(key)) { if (economyPulseSeq - heldAtSeq >= JOBLESS_AFTER_PULSES) joblessDue.push(key); }
      else if (economyPulseSeq - heldAtSeq >= ORPHAN_AFTER_PULSES) aged.push(key);
    }
    if (aged.length === 0 && joblessDue.length === 0) return 0;
    // An entry goes only when its row is durable AND the kernel has acknowledged the event (live ingest, or the bridge
    // reconcile replay): until then a restart re-offer must still reuse the ID. At most SWEEP_CHECKS_MAX receipt lookups
    // per sweep keep the work bounded; the rest wait for the next sweep.
    const flushed = stateStore.flushSourceJournalDurably({ background: true, caller: "economy.source-addEvent" });
    if (!flushed || flushed.success !== true) return 0;
    const bridge = getXEveEventBridge();
    let released = 0, catchUps = 0;
    // Rotate the start so a run of never-acknowledged entries cannot starve the ones behind it.
    const checks = Math.min(SWEEP_CHECKS_MAX, aged.length);
    for (let n = 0; n < checks; n++) {
      const key = aged[(sweepCursor + n) % aged.length];
      const event = pendingSourceEvents.get(key);
      if (!event) continue;
      let acked = bridge.isLivingEconomyEventObserved?.(event, runtimeState.createdAtMs) === true;
      if (!acked && catchUps < CATCHUP_MAX) {
        // The ack must come from X-Eve itself: when it never took the row (the offer died at the journal fence before
        // publish) replay the row once, exactly as the bridge's reconcile does. Idempotent by sourceEventID.
        catchUps++;
        try {
          const replay = bridge.publishLivingUniverseEvent(event, { force: true, reconciling: true, nowMs,
            sourceEpochMs: runtimeState.createdAtMs, durable: false, batchHandoff: false, sourceAlreadyDurable: true });
          acked = Boolean(replay && replay.success === true);
        } catch (_error) { acked = false; }
      }
      if (acked) { releaseSourceIntent(event, key); released++; }
    }
    sweepCursor += checks;
    // Held jobless events, oldest first: the journal row is durable (checked above), so replay it to X-Eve and release.
    // An event X-Eve already holds is a no-op there (sourceEventID dedupe). A failed replay stays held for the next sweep.
    for (const key of joblessDue.slice(0, JOBLESS_REPLAYS_MAX)) {
      const event = pendingSourceEvents.get(key);
      if (!event) continue;
      let acked = false;
      try {
        joblessReplays++;
        const replay = bridge.publishLivingUniverseEvent(event, { force: true, reconciling: true, nowMs,
          sourceEpochMs: runtimeState.createdAtMs, durable: false, batchHandoff: false, sourceAlreadyDurable: true });
        acked = Boolean(replay && replay.success === true);
      } catch (_error) { acked = false; }
      if (acked) { releaseSourceIntent(event, key); released++; }
    }
    maxSweepMs = Math.max(maxSweepMs, Number(process.hrtime.bigint() - sweepStart) / 1e6);
    return released;
  }
  // Ack or hard failure: the event no longer owes its identity. Drop the in-memory entry and the journal row's key so
  // a later identical offer is a NEW event. A failed key removal only warns: the row keeps the key until the next boot.
  function releaseSourceIntent(event, sourceKey) {
    if (sourceKey === null) return;
    if (isJoblessKey(sourceKey) && pendingSourceEvents.has(sourceKey)) pendingJoblessCount--;
    pendingSourceEvents.delete(sourceKey);
    pendingSourceSince.delete(sourceKey);
    if (event.producerKey === undefined) return;
    delete event.producerKey;
    try {
      const cleared = stateStore.clearSourceEventIntent?.(event.eventID);
      if (cleared && cleared.success === false) log.warn(`[LivingEconomy] source intent key not cleared for ${event.eventID}: ${cleared.errorMsg}`);
    } catch (error) { log.warn(`[LivingEconomy] source intent key not cleared for ${event.eventID}: ${error.message}`); }
  }
  // After a restart the journal rows that still carry a producerKey are the events that never reached their ack.
  function rebuildPendingSourceIntents() {
    pendingSourceEvents.clear(); pendingSourceSince.clear(); pendingSourceEpoch = runtimeState.createdAtMs;
    pendingJoblessCount = 0;
    for (const row of runtimeState.events) {
      if (typeof row.producerKey !== "string") continue;
      if (pendingSourceEvents.size >= X_EVE_MAX_EVENT_ROWS) break;
      // Stamped with the CURRENT pulse seq, not the row's occurredAtMs: the age starts at the boot reconcile, so the
      // producer's re-offer in the first pulses after the restart always finds the entry.
      holdSourceIntent(row.producerKey, row);
    }
    pendingIntentMaxEntries = Math.max(pendingIntentMaxEntries, pendingSourceEvents.size);
  }
  let pendingSourceOverflowCount = 0, pendingSourceOverflowWarnAtMs = -Infinity;
  // `occurrence` (#452 S1d) is an optional per-job monotonic token for a kind a job can emit repeatedly with identical
  // details (freight_route_recovered). It joins the producer intent key only; it is never part of the event.
  function addEvent(kind, job, details = {}, nowMs = simNow(), occurrence = null) {
    initialize(nowMs);
    if (pendingSourceEpoch !== runtimeState.createdAtMs) {
      pendingSourceEvents.clear(); pendingSourceSince.clear(); pendingSourceEpoch = runtimeState.createdAtMs;
      pendingSourceOverflowCount = 0; pendingSourceOverflowWarnAtMs = -Infinity; pendingJoblessCount = 0;
    }
    // #438: the producer intent key is a fixed-size hash of (epoch, kind, job, details). It is saved on the journal
    // row (producerKey) in the same batch as the event, so a re-offer after a RESTART finds the pending row and
    // reuses its eventID instead of minting a second one.
    let sourceKey = job?.jobID
      ? crypto.createHash("sha1").update(JSON.stringify(occurrence === null ? [runtimeState.createdAtMs, kind, job.jobID, details] : [runtimeState.createdAtMs, kind, job.jobID, details, occurrence])).digest("hex") : null;
    // b26 #438 (option B): a JOBLESS event has no producer that re-offers it (every caller moves its state on before
    // addEvent), so a pending throw only skipped the caller's later writes and left X-Eve without the event until a boot
    // reconcile. It now takes its own key (its eventID, minted below), is held while the worker is busy, and is
    // published by the S1e sweep; addEvent returns normally. Plan: PLAN-b26-438-jobless-addEvent-20261117.md.
    const jobless = sourceKey === null;
    if (jobless) sourceKey = `jobless:LEE-${String(Math.max(1, toPositiveInt(runtimeState.nextEventNumber, 1))).padStart(8, "0")}`;
    const frozen = pendingSourceEvents.get(sourceKey);
    if (sourceKey !== null && !frozen &&
        (pendingSourceEvents.size >= X_EVE_MAX_EVENT_ROWS || (jobless && pendingJoblessCount >= JOBLESS_HELD_MAX))) {
      // Never evict an owed identity. Overflow retains the original 5 s path
      // without another frozen entry; durable producer identity belongs to #438.
      pendingSourceOverflowCount++;
      const wallNowMs = Date.now();
      if (wallNowMs - pendingSourceOverflowWarnAtMs >= 60000) {
        log.warn(`[LivingEconomy] pending source identity limit=${X_EVE_MAX_EVENT_ROWS}; count=${pendingSourceOverflowCount}; caller=economy.source-addEvent-438`);
        pendingSourceOverflowWarnAtMs = wallNowMs;
      }
      sourceKey = null;
    }
    // A held jobless event is owed to the sweep, not to a re-offer: return it instead of throwing pending.
    const heldJobless = () => jobless && sourceKey !== null;
    const eventNumber = Math.max(1, toPositiveInt(runtimeState.nextEventNumber, 1));
    if (!frozen) runtimeState.nextEventNumber = eventNumber + 1;
    const event = frozen || {
      eventID: `LEE-${String(eventNumber).padStart(8, "0")}`,
      kind: String(kind || "event"),
      jobID: job && job.jobID ? job.jobID : null,
      occurredAtMs: nowMs,
      ...details,
      ...(sourceKey !== null ? { producerKey: sourceKey } : {}),
    };
    if (!frozen) runtimeState.events.push(event);
    let removedEventIDs = [];
    if (runtimeState.events.length > X_EVE_RUNTIME_EVENT_ROWS) {
      runtimeState.events = runtimeState.events.slice(-X_EVE_RUNTIME_EVENT_ROWS);
    }
    if (eventNumber > X_EVE_MAX_EVENT_ROWS) {
      removedEventIDs = [
        `LEE-${String(eventNumber - X_EVE_MAX_EVENT_ROWS).padStart(8, "0")}`,
      ];
    }
    const eventBridge = getXEveEventBridge();
    const staged = frozen ? { success: true } : stateStore.appendSourceEvent(event, {
      sourceEpochMs: runtimeState.createdAtMs,
      nextEventNumber: runtimeState.nextEventNumber,
      removedEventIDs,
      nowMs,
    });
    if (!staged || staged.success !== true) {
      const reason = staged && staged.errorMsg || "LIVING_ECONOMY_SOURCE_JOURNAL_STAGE_FAILED";
      reportFailure("sourceEvent", event.eventID, new Error(reason));
      eventBridge.reportLivingEconomyDurabilityFailure(reason, {
        nowMs,
        eventID: event.eventID,
        sourceEpochMs: runtimeState.createdAtMs,
      });
      const error = new Error(reason);
      error.code = reason;
      error.xEveProductionPaused = true;
      throw error;
    }
    let bridgeResult;
    try {
      bridgeResult = eventBridge.publishLivingUniverseEvent(event, {
          nowMs,
          sourceEpochMs: runtimeState.createdAtMs,
          journalRows: runtimeState.events.length,
          sourceCheckpoint: () => checkpointAddEventSource(sourceKey !== null),
        });
    } catch (error) {
      if (isFencePending(error)) { if (sourceKey !== null) holdSourceIntent(sourceKey, event); if (heldJobless()) return event; throw error; }
      const sourceResult = stateStore.flushSourceJournalDurably(sourceFenceOptions(sourceKey !== null));
      if (isFencePending(sourceResult)) { if (sourceKey !== null) holdSourceIntent(sourceKey, event); if (heldJobless()) return event; throw pendingError(sourceResult); }
      releaseSourceIntent(event, sourceKey);
      const sourceDurable = Boolean(sourceResult && sourceResult.success === true);
      const reason = sourceDurable
        ? error && (error.code || error.message) || "X_EVE_EVENT_BRIDGE_EXCEPTION"
        : "X_EVE_SOURCE_JOURNAL_FLUSH_FAILED";
      try {
        eventBridge.reportLivingEconomyDurabilityFailure(reason, {
          nowMs,
          eventID: event.eventID,
          sourceEpochMs: runtimeState.createdAtMs,
        });
      } catch (reportError) {
        reportFailure("sourceEvent", event.eventID, reportError);
      }
      reportFailure("sourceEvent", event.eventID, new Error(reason));
      const pausedError = new Error(reason);
      pausedError.code = reason;
      pausedError.xEveProductionPaused = true;
      throw pausedError;
    }
    if (!bridgeResult || bridgeResult.success !== true) {
      const sourceResult = stateStore.flushSourceJournalDurably(sourceFenceOptions(sourceKey !== null));
      if (isFencePending(bridgeResult) || isFencePending(sourceResult)) {
        if (sourceKey !== null) holdSourceIntent(sourceKey, event);
        if (heldJobless()) return event;
        throw pendingError(isFencePending(sourceResult) ? sourceResult : bridgeResult);
      }
      releaseSourceIntent(event, sourceKey);
      const sourceDurable = Boolean(sourceResult && sourceResult.success === true);
      const reason = sourceDurable
        ? bridgeResult && bridgeResult.errorMsg || "X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN"
        : "X_EVE_SOURCE_JOURNAL_FLUSH_FAILED";
      eventBridge.reportLivingEconomyDurabilityFailure(reason, {
        nowMs,
        eventID: event.eventID,
        sourceEpochMs: runtimeState.createdAtMs,
        countRejected: false,
      });
      reportFailure("sourceEvent", event.eventID, new Error(reason));
      const error = new Error(reason);
      error.code = reason;
      error.xEveProductionPaused = true;
      throw error;
    }
    releaseSourceIntent(event, sourceKey);
    return event;
  }

  function assertEventProductionAvailable(nowMs = simNow()) {
    const bridgeResult = getXEveEventBridge()
      .checkLivingEconomyProduction({
        nowMs,
        journalRows: Array.isArray(runtimeState && runtimeState.events)
          ? runtimeState.events.length
          : 0,
        sourceCheckpoint: checkpointXEveSourceJournal,
      });
    if (!bridgeResult || bridgeResult.success !== true) {
      if (isFencePending(bridgeResult)) throw pendingError(bridgeResult);
      const error = new Error(
        bridgeResult && bridgeResult.errorMsg || "X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN",
      );
      error.code = bridgeResult && bridgeResult.errorMsg ||
        "X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN";
      error.xEveProductionPaused = true;
      throw error;
    }
    return true;
  }

  function isEventProductionPaused(nowMs = simNow()) {
    return getXEveEventBridge()
      .getStatus({ nowMs }).productionPaused === true;
  }

  function buildReplacementRequirementPackage(victim) {
    const npcData = getNpcData();
    const requested = new Map();
    const add = (typeID, quantity, kind) => {
      const normalizedTypeID = toPositiveInt(typeID, 0);
      const normalizedQuantity = toPositiveInt(quantity, 0);
      if (normalizedTypeID <= 0 || normalizedQuantity <= 0) return;
      const current = requested.get(normalizedTypeID) || {
        typeID: normalizedTypeID,
        quantity: 0,
        kind: String(kind || "unknown"),
      };
      current.quantity += normalizedQuantity;
      requested.set(normalizedTypeID, current);
    };
    const hullTypeID = toPositiveInt(victim && victim.shipTypeID, 0);
    add(hullTypeID, 1, "hull");
    const profile = npcData.getNpcProfile(victim && victim.profileID) || {};
    const loadout = npcData.getNpcLoadout(profile.loadoutID) || {};
    let largestModuleStack = 1;
    for (const module of Array.isArray(loadout.modules) ? loadout.modules : []) {
      const quantity = Math.max(1, toPositiveInt(module && module.quantity, 1));
      largestModuleStack = Math.max(largestModuleStack, quantity);
      add(module && module.typeID, quantity, "module");
    }
    for (const charge of Array.isArray(loadout.charges) ? loadout.charges : []) {
      add(
        charge && charge.typeID,
        Math.max(1, toPositiveInt(charge && charge.quantityPerModule, 1)) *
          largestModuleStack,
        "charge",
      );
    }
    const drones = victim && Object.prototype.hasOwnProperty.call(victim, "droneBay")
      ? victim.droneBay
      : loadout.droneBay;
    for (const drone of Array.isArray(drones) ? drones : []) {
      add(drone && drone.typeID, drone && drone.quantity, "drone");
    }

    if (Array.isArray(victim && victim.deploymentItems)) {
      requested.clear();
      for (const item of victim.deploymentItems) add(item.typeID, item.quantity, item.typeID === hullTypeID ? "hull" : "fitting");
    }
    const requirements = [];
    const missing = [];
    for (const item of requested.values()) {
      const good = catalog.getGood(item.typeID);
      if (!good) {
        missing.push({ ...item });
        continue;
      }
      requirements.push({
        typeID: good.typeID,
        typeName: good.name,
        quantity: item.quantity,
        kind: item.kind,
        unitValueISK: toFiniteNumber(good.priceAnchor, 0),
      });
    }
    return {
      complete: missing.length <= 0,
      hullCovered: hullTypeID > 0 && Boolean(catalog.getGood(hullTypeID)),
      hullTypeID,
      requirements: requirements.sort((left, right) => left.typeID - right.typeID),
      missing: missing.sort((left, right) => left.typeID - right.typeID),
    };
  }

  function buildReplacementRequirements(victim) {
    return buildReplacementRequirementPackage(victim).requirements;
  }

  // One actor's replacement package, reduced to what the coverage audit counts.
  // Pure in the actor's hull, profile, drone bay and deployment items (plus static
  // catalogs), which is what lets the Monitor keep the audit as running totals
  // instead of re-auditing every actor (b22 A1b).
  function auditReplacementActor(actor) {
    const replacementPackage = buildReplacementRequirementPackage(actor);
    if (replacementPackage.complete) return null;
    return {
      hullGap: !replacementPackage.hullCovered,
      missing: replacementPackage.missing.map(item => ({
        typeID: item.typeID, kind: item.kind, quantity: item.quantity,
      })),
    };
  }

  // The audit's answer from its running parts: how many actors, how many have a
  // gap and a hull gap, and the missing quantities by item type.
  function foldReplacementCoverage(actorCount, actorsWithGaps, actorsWithHullGaps, missingByTypeID) {
    return {
      actors: actorCount,
      actorsFullyCovered: Math.max(0, actorCount - actorsWithGaps),
      actorsWithGaps,
      actorsWithHullGaps,
      coveragePercent: actorCount > 0
        ? roundMoney((actorCount - actorsWithGaps) * 100 / actorCount)
        : 100,
      hullCoveragePercent: actorCount > 0
        ? roundMoney((actorCount - actorsWithHullGaps) * 100 / actorCount)
        : 100,
      missingTypeCount: missingByTypeID.size,
      missing: [...missingByTypeID.values()]
        .sort((left, right) => right.actors - left.actors || left.typeID - right.typeID),
    };
  }

  function auditReplacementCoverage(actors) {
    const steps = auditReplacementCoverageSteps(actors);
    for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
  }

  // LU JOB M5a (21 Nov 2026): the same audit as a generator, pausing every REPLACEMENT_AUDIT_PAUSE_ROWS actors, for a time-sliced
  // reader (LU Monitor's coverage column, R14 FINAL 10k read: 144-155 ms in one piece). A pause changes nothing it computes.
  function* auditReplacementCoverageSteps(actors) {
    const rows = Array.isArray(actors)
      ? actors
      : Object.values(actors && typeof actors === "object" ? actors : {});
    const missingByTypeID = new Map();
    let actorsWithGaps = 0;
    let actorsWithHullGaps = 0;
    let sincePause = 0;
    for (const actor of rows) {
      if (++sincePause % REPLACEMENT_AUDIT_PAUSE_ROWS === 0) yield "coverage:audit";
      const gap = auditReplacementActor(actor);
      if (!gap) continue;
      actorsWithGaps += 1;
      if (gap.hullGap) actorsWithHullGaps += 1;
      for (const item of gap.missing) {
        const current = missingByTypeID.get(item.typeID) || {
          typeID: item.typeID,
          kind: item.kind,
          actors: 0,
          quantity: 0,
        };
        current.actors += 1;
        current.quantity += item.quantity;
        missingByTypeID.set(item.typeID, current);
      }
    }
    return foldReplacementCoverage(rows.length, actorsWithGaps, actorsWithHullGaps, missingByTypeID);
  }

  // The corporation stock ledger, required lazily: this module loads inside the
  // space runtime's require graph and the ledger opens a gameStore table.
  // The shared ledger, not a second instance. This used to call
  // createCorporationStockLedger() with no options, taking the 20,000 receipt
  // default, while livingUniverseRuntime built its own honouring
  // livingUniverseCorporationStockReceiptMaxRows -- two instances over one table,
  // each trimming it against its own in-memory ring.
  function getCorporationStockLedger() {
    if (!corporationStockLedger) {
      const livingCorporationStock = require(path.join(__dirname, "./livingCorporationStock"));
      corporationStockLedger =
        livingCorporationStock.getDefaultCorporationStockLedger(config);
      // MARKETS LANE D: a pirate faction's surplus really delivered at its sell point is custody, so the freight
      // delivery allowance asks the sell-only station check as well. Everything else (pickup, buys, industry,
      // procurement) keeps the ordinary station rules.
      corporationStockLedger.factionResources?.setSellPointDestination?.(sellStationAllowed);
    }
    return corporationStockLedger;
  }

  // MARKETS LANE D: one seller-side station question shared by the exchange placement/close/recovery seams and the
  // freight delivery allowance. Rebound when the runtime state object is replaced (reset / live resize).
  let sellStationChecker = null, sellStationCheckerRoot = null;
  function sellStationAllowed(corporationID, stationID) {
    const employer = require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID);
    if (employer?.pirate !== true) return false;
    if (!sellStationChecker || sellStationCheckerRoot !== runtimeState) {
      sellStationChecker = require("../../../_secondary/factionMarkets/sellPoints").sellStationCheck({
        root: runtimeState, config, nowMs: simNow(), markDirty: () => markEconomyMetaDirty() });
      sellStationCheckerRoot = runtimeState;
    }
    return sellStationChecker(employer, stationID);
  }

  const miningDestinationAccess = require("../../../_secondary/miningDestinationAccess").createMiningDestinationAccess({
    employer: require("./factionProductionOwners").getEmployer,
    access: () => getCorporationStockLedger().factionAccess,
  });

  let miningRefitFitResolver;
  const miningRefitRequests = require("../../../_secondary/miningRefitRequests").createMiningRefitRequests({
    state: () => runtimeState, ledger: getCorporationStockLedger,
    employer: require("./factionProductionOwners").getEmployer,
    reserveDepth: require("./livingFactionLogistics").configuredReserveDepth,
    resolveFit: actor => {
      miningRefitFitResolver ||= require("./livingDeploymentFits").createDeploymentFitResolver(getNpcData());
      return miningRefitFitResolver(actor);
    },
    isModule: typeID => require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.categoryID === 7,
    requirement: typeID => { const good = catalog.getGood(typeID);
      return { typeName: good?.name, unitValueISK: good?.priceAnchor || 0, kind: "fitting" }; },
    requirements: () => [...listReplacementRequirements(), ...listStockInputRows()],
    reachable: (corporationID, sourceID, destinationID) => {
      const employer = require("./factionProductionOwners").getEmployer(corporationID);
      const access = getCorporationStockLedger().factionAccess;
      const source = catalog.getStation(sourceID), destination = catalog.getStation(destinationID);
      return Boolean(source && destination && access.authorizeTransport(employer, sourceID) &&
        access.authorizeTransport(employer, destinationID) && routePlanner.buildRouteSpec(source, destination, employer.factionID));
    },
    register: registerReplacementLoss, credit: creditCorporationStockForDemand,
    creditOwed: demand => require(path.join(__dirname, "./livingDeploymentSettlement")).owedDeferral(demand),
    recover: (demand, nowMs) => {
      const recovery = { units: 0, lookups: 0 }, pool = getCorporationStockLedger().factionResources;
      for (const item of demand.requirements || []) {
        const fulfilled = toPositiveInt(demand.fulfilledQuantities?.[item.typeID], 0);
        if (fulfilled >= item.quantity) continue;
        recovery.lookups++;
        const op = pool.getOperation(demand.corporationID,
          makeReplacementAdjustmentID(demand, { stationID: demand.stationID }, item, fulfilled));
        const quantity = op?.status === "consumed"
          ? toPositiveInt(op.items.find(row => Number(row.typeID) === Number(item.typeID))?.quantity, 0) : 0;
        if (!quantity) continue;
        demand.fulfilledQuantities ||= {};
        demand.fulfilledQuantities[item.typeID] = fulfilled + quantity;
        recovery.units += quantity;
      }
      if (recovery.units) {
        demand.lastProgressAtMs = nowMs;
        runtimeState.metrics.replacementUnitsFulfilled += recovery.units;
        markEconomyMetaDirty();
      }
      return recovery;
    },
    mark: id => markEconomyDirty("replacementDemands", id), notify: notifyExternalFreightDemandMutation,
    persist: nowMs => persistState(nowMs, { durable: true, force: true, caller: "economy.replacement-recovery" }),
  });

  const readFactionSourceRecord = (collection, id) => (collection === "procurementOrders"
    ? runtimeState?.procurement?.orders : runtimeState?.[collection])?.[id];
  // R39 W79 (fill livelock): the exchange checkpoint's job source record must not carry the
  // station collection's per-pass clocks. The reconcile stage rewrites progressAtMs/lastSeenAtMs
  // on the job every pass (livingStationCollection noteProgress), so fingerprinting them made a
  // fill-recovery retry that changed no saga state read as changed and re-force a fenced write
  // each attempt (the field's FLUSH_PENDING loop). Only the checkpoint's fingerprint read is
  // projected; the row itself and the persisted batch keep both fields. STRIP LIST (closed):
  // jobs rows, exactly these two fields. Nothing is stripped from stationTrades or any other row.
  const projectFillJobRecord = row => {
    if (row == null || typeof row !== "object") return row;
    const projected = { ...row };
    delete projected.progressAtMs;
    delete projected.lastSeenAtMs;
    return projected;
  };
  const commitFactionSource = (details, options = {}) => {
    const overrides = Array.isArray(options.recordOverrides) ? options.recordOverrides : [];
    const readRecord = overrides.length
      ? (collection, id) => {
          const override = overrides.find(record => record.collection === collection && record.id === id);
          return override ? override.record : readFactionSourceRecord(collection, id);
        }
      : readFactionSourceRecord;
    return require(path.join(__dirname, "livingFactionCheckpoint")).checkpoint({
      markRecord: markEconomyDirty, markMeta: markEconomyMetaDirty, markClocks: markEconomyClocksDirty, persist: persistState,
      epoch: runtimeState?.createdAtMs, readRecord, warn: log.warn,
    }, details);
  };

  /**
   * A fulfilled demand has already debited its complete package from local
   * faction custody. Credit that staged package to deployment custody so the
   * waiting pilot can draw it; this is not a new production receipt.
   *
   * Refuses to credit a demand twice: `stockCreditedAtMs` is written on the
   * demand itself, which is the same latch idiom the value accounting beside it
   * uses, and it survives a restart because the demand is persisted.
   */
  function creditCorporationStockForDemand(demand, nowMs) {
    return require(path.join(__dirname, "./livingDeploymentSettlement"))
      .creditDemand(getCorporationStockLedger(), demand, nowMs);
  }

  function registerReplacementLoss(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    initialize(nowMs);
    const demandIDs = [];
    const existingDemands = new Map(Object.values(runtimeState.replacementDemands || {}).map(demand =>
      [`${demand.encounterID || ""}|${demand.actorID || ""}`, demand]));
    for (const victim of Array.isArray(details.victims) ? details.victims : []) {
      const encounterID = String(victim?.miningRefit?.requestID || details.encounterID || "");
      const identity = `${encounterID}|${victim?.actorID || ""}`;
      const existing = existingDemands.get(identity);
      if (existing) {
        demandIDs.push(existing.demandID);
        continue;
      }
      const station = catalog.getStation(victim && victim.homeStationID);
      const replacementPackage = buildReplacementRequirementPackage(victim);
      const requirements = replacementPackage.requirements;
      if (
        !station ||
        !replacementPackage.complete ||
        !replacementPackage.hullCovered ||
        requirements.length <= 0
      ) {
        runtimeState.metrics.replacementDemandValidationFailures =
          toPositiveInt(
            runtimeState.metrics.replacementDemandValidationFailures,
            0,
          ) + 1;
        runtimeState.metrics.replacementRequirementUnitsRejected =
          toPositiveInt(
            runtimeState.metrics.replacementRequirementUnitsRejected,
            0,
          ) + replacementPackage.missing.reduce(
            (sum, item) => sum + toPositiveInt(item && item.quantity, 0),
            0,
          );
        addEvent("replacement_demand_rejected", null, {
          encounterID: String(details.encounterID || ""),
          actorID: String(victim && victim.actorID || ""),
          flightID: String(victim && victim.flightID || ""),
          shipTypeID: replacementPackage.hullTypeID,
          stationResolved: Boolean(station),
          missing: replacementPackage.missing,
        }, nowMs);
        continue;
      }
      const demandNumber = Math.max(1, toPositiveInt(runtimeState.nextReplacementDemandNumber, 1));
      runtimeState.nextReplacementDemandNumber = demandNumber + 1;
      const demandID = `LER-${String(demandNumber).padStart(8, "0")}`;
      const requestedUnits = requirements.reduce((sum, item) => sum + item.quantity, 0);
      const valueISK = roundMoney(requirements.reduce(
        (sum, item) => sum + (item.quantity * item.unitValueISK),
        0,
      ));
      const shipTypeID = toPositiveInt(victim.shipTypeID, 0);
      const replacementKind = require("../../../_secondary/replacementNeedsProjection").demandKind(details);
      const hullName = catalog.getGood(shipTypeID)?.name || `Type ${shipTypeID}`;
      const lostIssuePrefix = `${victim.actorID}:`;
      const lostIssueToken = String(victim.stockReservationID || "");
      const lostGeneration = lostIssueToken.startsWith(lostIssuePrefix)
        ? Number(lostIssueToken.slice(lostIssuePrefix.length).split(":")[0]) : NaN;
      const hullValueISK = roundMoney(requirements
        .filter((item) => Number(item.typeID) === shipTypeID)
        .reduce(
          (sum, item) => sum + (item.quantity * item.unitValueISK),
          0,
        ));
      const fittingValueISK = roundMoney(Math.max(0, valueISK - hullValueISK));
      runtimeState.replacementDemands[demandID] = {
        demandID,
        encounterID,
        ...(victim.miningRefit ? { miningRefit: { ...victim.miningRefit } } : {}),
        actorID: String(victim.actorID || ""),
        flightID: String(victim.flightID || ""),
        profileID: String(victim.profileID || ""),
        shipTypeID,
        shipName: hullName,
        profileLabel: String(victim.profileLabel || victim.shipName || ""),
        replacementKind,
        lostStockReservationID: lostIssueToken,
        ...(Number.isSafeInteger(lostGeneration) && lostGeneration >= 0 && replacementKind === "destroyed"
          ? { requiredStockGeneration: lostGeneration + 1 } : {}),
        corporationID: toPositiveInt(victim.corporationID, 0),
        corporationName: String(victim.corporationName || ""),
        factionID: toPositiveInt(victim.factionID, 0),
        stationID: station.stationID,
        systemID: station.systemID,
        status: "pending",
        requirements,
        fulfilledQuantities: {},
        requestedUnits,
        valueISK,
        createdAtMs: nowMs,
        fulfilledAtMs: 0,
        lastError: null,
        adjustmentNamespaceVersion: REPLACEMENT_ADJUSTMENT_NAMESPACE_VERSION,
      };
      existingDemands.set(identity, runtimeState.replacementDemands[demandID]);
      runtimeState.metrics.replacementDemandsCreated += 1;
      runtimeState.metrics.replacementUnitsRequested += requestedUnits;
      runtimeState.metrics.replacementValueISK = roundMoney(
        toFiniteNumber(runtimeState.metrics.replacementValueISK, 0) + valueISK,
      );
      runtimeState.metrics.replacementHullValueISK = roundMoney(
        toFiniteNumber(runtimeState.metrics.replacementHullValueISK, 0) +
          hullValueISK,
      );
      runtimeState.metrics.replacementFittingValueISK = roundMoney(
        toFiniteNumber(runtimeState.metrics.replacementFittingValueISK, 0) +
          fittingValueISK,
      );
      if (replacementKind === "destroyed") {
        runtimeState.metrics.replacementHullLosses += 1;
        const hullLossesByType = runtimeState.metrics.replacementHullLossesByType &&
          typeof runtimeState.metrics.replacementHullLossesByType === "object"
          ? runtimeState.metrics.replacementHullLossesByType
          : {};
        const hullKey = String(shipTypeID || "unknown");
        const hullRow = hullLossesByType[hullKey] &&
          typeof hullLossesByType[hullKey] === "object"
          ? hullLossesByType[hullKey]
          : {
              shipTypeID,
              shipName: hullName,
              losses: 0,
              replacementValueISK: 0,
            };
        hullRow.losses = toPositiveInt(hullRow.losses, 0) + 1;
        hullRow.replacementValueISK = roundMoney(
          toFiniteNumber(hullRow.replacementValueISK, 0) + valueISK,
        );
        hullLossesByType[hullKey] = hullRow;
        runtimeState.metrics.replacementHullLossesByType = hullLossesByType;
      }
      addEvent("replacement_demand_created", null, {
        demandID,
        encounterID: String(details.encounterID || ""),
        actorID: String(victim.actorID || ""),
        stationID: station.stationID,
        shipTypeID: toPositiveInt(victim.shipTypeID, 0),
        requestedUnits,
        valueISK,
      }, nowMs);
      demandIDs.push(demandID);
    }
    if (demandIDs.length > 0) {
      for (const demandID of demandIDs) {
        markEconomyDirty("replacementDemands", demandID);
      }
      notifyExternalFreightDemandMutation();
      persistState(nowMs);
    }
    return demandIDs;
  }

  // A read-only request index can be used during universe recovery, before the
  // economy initializes. Do not start economy migrations from a boarding read.
  function getReplacementHandoutRequests() {
    if (!on("livingEconomy")) return emptyHandoutRequests;
    const state = runtimeState || (allocationRetirementSnapshot ||= stateStore.readState({ strict: true }));
    if (!state) return emptyHandoutRequests;
    if (handoutRequestCache?.state !== state || handoutRequestCache.revision !== handoutRequestRevision ||
        handoutRequestCache.collection !== state.replacementDemands ||
        handoutRequestCache.nextNumber !== state.nextReplacementDemandNumber) {
      handoutRequestCache = { state, revision: handoutRequestRevision,
        collection: state.replacementDemands, nextNumber: state.nextReplacementDemandNumber,
        rows: Object.values(state.replacementDemands || {}) };
    }
    return handoutRequestCache.rows;
  }

  function getHandoutIndex() {
    const rows = getReplacementHandoutRequests();
    if (rows !== handoutIndexRows) {
      handoutIndexRows = rows;
      handoutIndex = replacementHandout.indexRequests(rows, handoutEmployer);
    }
    return handoutIndex;
  }

  function handoutCoverage(livingState = null) {
    return replacementHandout.coverage(getHandoutIndex(), {
      actor: id => livingState?.actors?.[id] || worldPort.getActorByID(id),
      ledger: getCorporationStockLedger(), employer: handoutEmployer,
    });
  }

  function recordReplacementHandout(actor, details) {
    if (!on("livingEconomy") || !runtimeState) return;
    const issue = getCorporationStockLedger().deployments.getIssue(actor.corporationID, details.token);
    if (issue?.status !== "issued" || String(issue.actorID) !== String(actor.actorID) ||
        Number(issue.shipTypeID) !== Number(details.shipTypeID)) return;
    const demand = getHandoutIndex().latest.get(`${actor.actorID}:${details.shipTypeID}`);
    if (!demand || demand.pilotIssuedToken || !["pending", "fulfilled"].includes(demand.status)) return;
    demand.pilotIssuedToken = details.token;
    demand.pilotIssuedAtMs = details.nowMs || simNow();
    // Like fetch boarding, an untouched request no longer needs to build a
    // second package. Staged goods still finish into the shared spare pool.
    if (!details.fetching && demand.status === "pending" &&
        !Object.values(demand.fulfilledQuantities || {}).some(quantity => quantity > 0)) {
      demand.status = "cancelled";
      demand.cancelledAtMs = demand.pilotIssuedAtMs;
      demand.closedByHandout = { token: details.token, atMs: demand.pilotIssuedAtMs };
    }
    markEconomyDirty("replacementDemands", demand);
    notifyExternalFreightDemandMutation();
    persistState(demand.pilotIssuedAtMs);
  }

  function reconcileReplacementHandouts(livingState, nowMs) {
    const plan = handoutCoverage(livingState);
    for (const { demand, token } of plan.issued) {
      const actor = livingState?.actors?.[demand.actorID] || worldPort.getActorByID(demand.actorID);
      recordReplacementHandout(actor, { shipTypeID: demand.shipTypeID, token, nowMs, fetching: Boolean(actor.fetch) });
    }
    const reopened = replacementHandout.reopenUncovered(plan, nowMs,
      demand => markEconomyDirty("replacementDemands", demand));
    if (reopened) {
      runtimeState.metrics.replacementDemandsReopened = toPositiveInt(runtimeState.metrics.replacementDemandsReopened, 0) + reopened;
      notifyExternalFreightDemandMutation();
      // Fence the restock revision before any of its new shelf debits. A crash
      // then replays the same revision rather than spending the old receipt.
      if (!persistState(nowMs, { durable: true, force: true, caller: "economy.replacement-restock" })) {
        throw Error("REPLACEMENT_RESTOCK_CHECKPOINT_FAILED");
      }
    }
    return plan;
  }

  // What a lost ship's replacement demand looks like to a pilot that could fetch a
  // ship instead: actorID -> the demand still open or already delivered. One pass
  // over the demands, so a wave of hundreds of pilots does not scan them per pilot.
  function getReplacementDemandSnapshot() {
    const rows = new Map();
    if (!on("livingEconomy")) return rows;
    initialize();
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      const status = String(demand && demand.status || "");
      if (!demand || !demand.actorID || demand.pilotIssuedToken || !["pending", "fulfilled"].includes(status)) continue;
      const row = { demandID: demand.demandID, status, createdAtMs: toFiniteNumber(demand.createdAtMs, 0),
        inProgress: Object.values(demand.fulfilledQuantities || {}).some(units => toPositiveInt(units, 0) > 0) };
      const previous = rows.get(String(demand.actorID));
      if (!previous || row.createdAtMs >= previous.createdAtMs) rows.set(String(demand.actorID), row);
    }
    return rows;
  }

  // The demand one loss raised for one pilot, whatever its status. A pilot that
  // still waits for a finite fit asks this before its demand is raised again:
  // pending or fulfilled already owns the replacement package (fulfilled is in
  // deployment custody and will be drawn at the home), so a new raise would be a
  // second claim on the same loss.
  function replacementDemandForLoss(encounterID, actorID) {
    if (!on("livingEconomy")) return null;
    initialize();
    const wanted = String(encounterID || ""), actor = String(actorID || "");
    let found = null;
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      if (!demand || String(demand.encounterID || "") !== wanted || String(demand.actorID || "") !== actor) continue;
      if (!found || toFiniteNumber(demand.createdAtMs, 0) >= toFiniteNumber(found.createdAtMs, 0)) found = demand;
    }
    return found ? { demandID: found.demandID, status: String(found.status || "") } : null;
  }

  // A pilot that flew home in a fetched ship no longer needs the replacement its
  // loss raised. A demand with nothing staged is cancelled, with a journal event as
  // the receipt. One whose goods are already being staged is left alone: it finishes
  // into stock as spare fits, and the pilot, who has a ship, never draws it.
  function closeReplacementDemandForFetch(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    if (!on("livingEconomy")) return { action: "none" };
    initialize(nowMs);
    const demand = runtimeState.replacementDemands[String(details.demandID || "")];
    if (!demand || String(demand.actorID) !== String(details.actorID) ||
        String(demand.status || "") !== "pending") return { action: "none" };
    if (Object.values(demand.fulfilledQuantities || {}).some(units => toPositiveInt(units, 0) > 0)) {
      if (!demand.fetchServedAtMs) {
        demand.fetchServedAtMs = nowMs;
        demand.fetchServedToken = String(details.token || "");
        markEconomyDirty("replacementDemands", demand.demandID);
      }
      return { action: "kept", demandID: demand.demandID };
    }
    demand.status = "cancelled";
    demand.cancelledAtMs = nowMs;
    demand.closedByFetch = { actorID: String(details.actorID), token: String(details.token || ""), atMs: nowMs };
    runtimeState.metrics.replacementDemandsClosedByFetch =
      toPositiveInt(runtimeState.metrics.replacementDemandsClosedByFetch, 0) + 1;
    addEvent("replacement_demand_closed_by_fetch", null, {
      demandID: demand.demandID, actorID: String(details.actorID), token: String(details.token || ""),
      stationID: demand.stationID, shipTypeID: toPositiveInt(demand.shipTypeID, 0),
      requestedUnits: toPositiveInt(demand.requestedUnits, 0),
    }, nowMs);
    markEconomyDirty("replacementDemands", demand.demandID);
    notifyExternalFreightDemandMutation();
    persistState(nowMs);
    return { action: "closed", demandID: demand.demandID };
  }

  function buildCampaignSupplyRequirements(intensity = 1) {
    const scale = Math.max(0.5, Math.min(2, toFiniteNumber(intensity, 1)));
    return [
      { typeID: 210, quantity: Math.ceil(480 * scale) },
      { typeID: 222, quantity: Math.ceil(480 * scale) },
      { typeID: 2464, quantity: Math.ceil(2 * scale) },
      { typeID: 28668, quantity: Math.ceil(40 * scale) },
    ].map((entry) => {
      const good = catalog.getGood(entry.typeID);
      return {
        ...entry,
        typeName: good ? good.name : `type ${entry.typeID}`,
        unitValueISK: good ? toFiniteNumber(good.priceAnchor, 0) : 0,
      };
    });
  }

  function registerCampaignDemand(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    initialize(nowMs);
    if (!details.campaignID || !details.encounterID) return null;
    const existing = Object.values(runtimeState.campaignDemands || {}).find(
      (demand) => String(demand.encounterID || "") === String(details.encounterID),
    );
    if (existing) return existing.demandID;
    const station = catalog.getStation(details.stationID) ||
      catalog.getStationForSystem(details.systemID) ||
      catalog.getStation(60003760);
    if (!station) return null;
    const requirements = buildCampaignSupplyRequirements(details.intensity);
    const demandNumber = Math.max(1, toPositiveInt(runtimeState.nextCampaignDemandNumber, 1));
    runtimeState.nextCampaignDemandNumber = demandNumber + 1;
    const demandID = `LEC-${String(demandNumber).padStart(8, "0")}`;
    const requestedUnits = requirements.reduce((sum, item) => sum + item.quantity, 0);
    const valueISK = roundMoney(requirements.reduce(
      (sum, item) => sum + (item.quantity * item.unitValueISK),
      0,
    ));
    runtimeState.campaignDemands[demandID] = {
      demandID,
      campaignID: String(details.campaignID),
      campaignName: String(details.campaignName || details.campaignID),
      encounterID: String(details.encounterID),
      stationID: station.stationID,
      systemID: station.systemID,
      status: "pending",
      requirements,
      fulfilledQuantities: {},
      requestedUnits,
      valueISK,
      createdAtMs: nowMs,
      fulfilledAtMs: 0,
      lastError: null,
      adjustmentNamespaceVersion: CAMPAIGN_ADJUSTMENT_NAMESPACE_VERSION,
    };
    runtimeState.metrics.campaignDemandsCreated += 1;
    runtimeState.metrics.campaignUnitsRequested += requestedUnits;
    runtimeState.metrics.campaignSupplyValueISK = roundMoney(
      toFiniteNumber(runtimeState.metrics.campaignSupplyValueISK, 0) + valueISK,
    );
    addEvent("campaign_supply_demand_created", null, {
      demandID,
      campaignID: String(details.campaignID),
      encounterID: String(details.encounterID),
      stationID: station.stationID,
      requestedUnits,
      valueISK,
    }, nowMs);
    markEconomyDirty("campaignDemands", demandID);
    notifyExternalFreightDemandMutation();
    persistState(nowMs);
    return demandID;
  }

  function listReplacementRequirements() {
    initialize();
    const rows = [];
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      if (String(demand.status || "") !== "pending") continue;
      for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
        const fulfilled = toPositiveInt(demand.fulfilledQuantities && demand.fulfilledQuantities[item.typeID], 0);
        const remainingQuantity = Math.max(0, toPositiveInt(item.quantity, 0) - fulfilled);
        if (remainingQuantity <= 0) continue;
        rows.push({
          demandID: demand.demandID,
          corporationID: demand.corporationID,
          stationID: demand.stationID,
          systemID: demand.systemID,
          typeID: item.typeID,
          remainingQuantity,
          ...(demand.miningRefit ? { stockAlreadyNetted: true } : {}),
          demandKind: "replacement",
          demandClass: "replacement",
          requirementKind: String(
            item.kind ||
            (Number(item.typeID) === Number(demand.shipTypeID)
              ? "hull"
              : "fitting"),
          ),
          demandCreatedAtMs: toFiniteNumber(demand.createdAtMs, 0),
          preferredProducerStationID: toPositiveInt(
            item.supply && item.supply.producerStationID,
            0,
          ),
        });
        for (const input of Array.isArray(item.supply && item.supply.inputRequirements)
          ? item.supply.inputRequirements
          : []) {
          const requiredQuantity = toPositiveInt(
            input && input.requiredQuantity,
            0,
          );
          const producerStationID = toPositiveInt(item.supply && item.supply.producerStationID, 0);
          if (!requiredQuantity || !producerStationID) continue;
          const producerStation = catalog.getStation(producerStationID);
          rows.push({
            demandID: `${demand.demandID}:input:${item.typeID}:${input.typeID}`,
            corporationID: demand.corporationID,
            parentDemandID: demand.demandID,
            stationID: producerStationID,
            systemID: producerStation && producerStation.systemID || 0,
            typeID: input.typeID,
            remainingQuantity: requiredQuantity,
            demandKind: "production_input",
            demandClass: "replacement",
            outputTypeID: item.typeID,
            outputRequirementKind: String(
              item.kind ||
              (Number(item.typeID) === Number(demand.shipTypeID)
                ? "hull"
                : "fitting"),
            ),
            demandCreatedAtMs: toFiniteNumber(demand.createdAtMs, 0),
          });
        }
      }
    }
    for (const demand of Object.values(runtimeState.campaignDemands || {})) {
      if (String(demand.status || "") !== "pending") continue;
      for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
        const fulfilled = toPositiveInt(
          demand.fulfilledQuantities && demand.fulfilledQuantities[item.typeID],
          0,
        );
        const remainingQuantity = Math.max(0, toPositiveInt(item.quantity, 0) - fulfilled);
        if (remainingQuantity <= 0) continue;
        rows.push({
          demandID: demand.demandID,
          stationID: demand.stationID,
          systemID: demand.systemID,
          typeID: item.typeID,
          remainingQuantity,
          demandKind: "campaign_supply",
          demandClass: "campaign",
          demandCreatedAtMs: toFiniteNumber(demand.createdAtMs, 0),
          preferredProducerStationID: toPositiveInt(
            item.supply && item.supply.producerStationID,
            0,
          ),
        });
        for (const input of Array.isArray(item.supply && item.supply.inputRequirements)
          ? item.supply.inputRequirements
          : []) {
          const requiredQuantity = toPositiveInt(
            input && input.requiredQuantity,
            0,
          );
          const producerStationID = toPositiveInt(item.supply && item.supply.producerStationID, 0);
          if (!requiredQuantity || !producerStationID) continue;
          const producerStation = catalog.getStation(producerStationID);
          rows.push({
            demandID: `${demand.demandID}:input:${item.typeID}:${input.typeID}`,
            parentDemandID: demand.demandID,
            stationID: producerStationID,
            systemID: producerStation && producerStation.systemID || 0,
            typeID: input.typeID,
            remainingQuantity: requiredQuantity,
            demandKind: "production_input",
            demandClass: "campaign",
            outputTypeID: item.typeID,
            demandCreatedAtMs: toFiniteNumber(demand.createdAtMs, 0),
          });
        }
      }
    }
    return rows;
  }

  async function collectPendingSorted(collection, predicate, timestampSelector, workBudget) {
    const rows = [];
    let scanned = 0;
    for (const key in collection) {
      if (!Object.prototype.hasOwnProperty.call(collection, key)) continue;
      scanned += 1;
      if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
      const row = collection[key];
      if (predicate(row)) rows.push(row);
    }
    rows.sort((left, right) => (
      toFiniteNumber(timestampSelector(left), 0) - toFiniteNumber(timestampSelector(right), 0)
    ));
    return rows;
  }

  function makeReplacementAdjustmentID(demand, station, item, fulfilledQuantity) {
    const demandID = String(demand && demand.demandID || "unknown");
    const typeID = toPositiveInt(item && item.typeID, 0);
    if (
      toPositiveInt(demand && demand.adjustmentNamespaceVersion, 1) <
        REPLACEMENT_ADJUSTMENT_NAMESPACE_VERSION
    ) {
      // A demand written by the all-or-nothing implementation must try its
      // original token first. If that exact mutation committed before a crash,
      // the market daemon replays its receipt instead of consuming stock twice;
      // a content mismatch collides and promotes the demand to the v2 namespace.
      return makeAdjustmentID("living-replacement", demandID, typeID);
    }
    const fulfilled = Math.max(0, Math.trunc(toFiniteNumber(fulfilledQuantity, 0)));
    const demandCreatedAtMs = toPositiveInt(demand && demand.createdAtMs, 1);
    const stationID = toPositiveInt(
      station && station.stationID,
      toPositiveInt(demand && demand.stationID, 0),
    );
    // The collision epoch salts the token after an identity collision — a
    // committed-but-unpersisted attempt whose delta no longer matches. The
    // salted retry trades a bounded, observable re-consume for what would
    // otherwise be a permanently wedged demand and a stranded flight.
    const collisionEpoch = toPositiveInt(demand && demand.adjustmentCollisionEpoch, 0);
    const parts = [demandCreatedAtMs, demandID, stationID, typeID, fulfilled];
    if (collisionEpoch > 0) parts.push(`r${collisionEpoch}`);
    if (demand.stockCreditRevision > 0) parts.push(`restock${demand.stockCreditRevision}`);
    return makeAdjustmentID("living-replacement", "v2", ...parts);
  }

  function promoteLegacyReplacementAdjustmentNamespace(demand, nowMs) {
    return promoteLegacyNamespace(demand, nowMs, {
      to: REPLACEMENT_ADJUSTMENT_NAMESPACE_VERSION,
      metrics: runtimeState.metrics,
      metric: "replacementAdjustmentNamespaceMigrations",
    });
  }

  function bumpReplacementAdjustmentCollisionEpoch(demand, nowMs) {
    return bumpCollisionEpoch(demand, nowMs, {
      metrics: runtimeState.metrics,
      metric: "replacementAdjustmentCollisionRetries",
    });
  }

  function getFactionShipyardHullsPerPulse() {
    const base = applyClamp(livingEconomyClamps.factionShipyardHullsPerPulse, config);
    // Mobilization sympathy: pirate hull supply keeps step with the surged
    // empire pipeline during loss bursts. Hard clamp 48 preserved.
    return mobilization.scaleUp(base, 4, mobilization.getLevel(), 48);
  }

  // The age at which a faction smuggler run is considered delivered. Was inline
  // inside replenishFactionShipyards, which is why it never appeared in a count of
  // this file's clamp readers.
  function getSmugglerDeliveryAgeMs() {
    return applyClamp(livingEconomyClamps.factionSmugglerDeliveryMinutes, config) * 60_000;
  }

  async function replenishFactionShipyards(stockMap, nowMs, workBudget = null) {
    if (!on("livingEconomy.factionShipyard")) return;
    // Pirate faction hulls are not manufactured from empire minerals; the
    // owning faction supplies its own shipyards. Seeding is demand-driven:
    // stock only appears while pending replacement demand for the hull type
    // exceeds what already exists in the modeled network plus what freight
    // already has in transit, so the faction never floods the market. Only
    // replacement demands are scanned: campaign supply requirements never
    // include pirate faction hulls (buildCampaignSupplyRequirements is a
    // fixed consumables list) — extend this scan if that ever changes.
    const baseSmugglerAgeMs = getSmugglerDeliveryAgeMs();
    // Mobilization: smugglers deliver sooner while the war economy is surged
    // (30 min -> ~10 min at full level), floored at the config minimum of 5.
    const smugglerAgeMs = mobilization.scaleDown(
      baseSmugglerAgeMs,
      3,
      mobilization.getLevel(),
      5 * 60_000,
    );
    const remainingByTypeID = new Map();
    const smugglerNeedByKey = new Map();
    let scanned = 0;
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      try {
        scanned += 1;
        if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
        if (String(demand && demand.status || "") !== "pending") continue;
        const hullTypeID = toPositiveInt(demand.shipTypeID, 0);
        if (!catalog.isPirateFactionHull(hullTypeID)) continue;
        const hullItem = (Array.isArray(demand.requirements) ? demand.requirements : [])
          .find((item) => toPositiveInt(item && item.typeID, 0) === hullTypeID);
        const fulfilled = toPositiveInt(
          demand.fulfilledQuantities && demand.fulfilledQuantities[hullTypeID],
          0,
        );
        const remaining = Math.max(
          0,
          toPositiveInt(hullItem && hullItem.quantity, 0) - fulfilled,
        );
        if (remaining <= 0) continue;
        remainingByTypeID.set(
          hullTypeID,
          toPositiveInt(remainingByTypeID.get(hullTypeID), 0) + remaining,
        );
        // Lowsec and nullsec routes admit only secure convoys, so hull freight
        // from the faction shipyard may never materialize. A demand that has
        // waited past the smuggler window is served off-screen: the hull is
        // delivered directly at the demand's home station.
        if (nowMs - toFiniteNumber(demand.createdAtMs, nowMs) >= smugglerAgeMs) {
          const key = `${toPositiveInt(demand.stationID, 0)}:${hullTypeID}`;
          smugglerNeedByKey.set(
            key,
            toPositiveInt(smugglerNeedByKey.get(key), 0) + remaining,
          );
        }
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "factionShipyard", demand, error, nowMs, reportFailure);
      }
    }
    if (remainingByTypeID.size <= 0) return;

    const inTransitByTypeID = new Map();
    const inTransitToStationByKey = new Map();
    for (const job of Object.values(runtimeState.jobs || {})) {
      try {
        if (!isActiveJob(job)) continue;
        const typeID = toPositiveInt(job.typeID, 0);
        if (!remainingByTypeID.has(typeID)) continue;
        const quantity = toPositiveInt(job.quantity, 0);
        inTransitByTypeID.set(
          typeID,
          toPositiveInt(inTransitByTypeID.get(typeID), 0) + quantity,
        );
        const destinationKey =
          `${toPositiveInt(job.destinationStationID, 0)}:${typeID}`;
        inTransitToStationByKey.set(
          destinationKey,
          toPositiveInt(inTransitToStationByKey.get(destinationKey), 0) + quantity,
        );
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "factionShipyard", job, error, nowMs, reportFailure);
      }
    }

    const shortfalls = [];
    for (const [typeID, remaining] of remainingByTypeID.entries()) {
      try {
        let networkQuantity = 0;
        for (const station of catalog.STATIONS) {
          networkQuantity += toPositiveInt(
            getStockRow(stockMap, station.stationID, typeID).quantity,
            0,
          );
          scanned += 1;
          if (workBudget && scanned % 256 === 0) await workBudget.checkpoint();
        }
        const shortfall = remaining -
          networkQuantity -
          toPositiveInt(inTransitByTypeID.get(typeID), 0);
        if (shortfall > 0) shortfalls.push({ typeID, shortfall });
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "factionShipyard", typeID, error, nowMs, reportFailure);
      }
    }
    if (shortfalls.length <= 0 && smugglerNeedByKey.size <= 0) return;
    shortfalls.sort((left, right) => right.shortfall - left.shortfall);

    runtimeState.factionShipyardSeedCounters =
      runtimeState.factionShipyardSeedCounters &&
      typeof runtimeState.factionShipyardSeedCounters === "object"
        ? runtimeState.factionShipyardSeedCounters
        : {};
    let budget = getFactionShipyardHullsPerPulse();
    const requests = [];
    const buildSeedEntry = (stationEntry, typeID, good, quantity, kind) => {
      const counterKey = `${stationEntry.stationID}:${typeID}`;
      const sequence = toPositiveInt(
        runtimeState.factionShipyardSeedCounters[counterKey],
        0,
      );
      const row = stockMap.get(stockKey(stationEntry.stationID, typeID));
      const rowExists = Boolean(row) && toFiniteNumber(row.quantity, -1) >= 0;
      // The quantity rides in the token: a crash-replay that recomputes a
      // different quantity mints a fresh token instead of colliding. The worst
      // case is a bounded over-seed, which the shortfall math absorbs on the
      // next pulse. runtimeState.createdAtMs salts the token across economy
      // resets; catalog migrations preserve the counters.
      const adjustmentID = makeAdjustmentID(
        "living-faction-import",
        "v1",
        toPositiveInt(runtimeState.createdAtMs, 1),
        stationEntry.stationID,
        typeID,
        sequence,
        `q${quantity}`,
      );
      return {
        counterKey,
        sequence,
        quantity,
        kind,
        typeID,
        stationID: stationEntry.stationID,
        stationName: String(stationEntry.name || stationEntry.stationID),
        request: rowExists
          ? {
              station_id: stationEntry.stationID,
              type_id: typeID,
              delta_quantity: quantity,
              new_price: seedStockPrice(
                good,
                stationEntry,
                toPositiveInt(row && row.quantity, 0) + quantity,
                stockMap,
              ),
              reason: "living economy faction shipyard supply",
              adjustment_id: adjustmentID,
            }
          : {
              station_id: stationEntry.stationID,
              type_id: typeID,
              delta_quantity: null,
              new_quantity: quantity,
              new_price: seedStockPrice(good, stationEntry, quantity, stockMap),
              reason: "living economy faction shipyard supply",
              adjustment_id: adjustmentID,
              allow_create: true,
              create_only: true,
            },
      };
    };

    // Smuggler deliveries take the budget first: they serve demands the
    // freight network has already failed to reach within the delivery window.
    // Need is measured against the demand station's local stock only — remote
    // shipyard stock is exactly what could not be routed.
    const smugglerNeeds = [...smugglerNeedByKey.entries()]
      .map(([key, need]) => {
        const [stationIDText, typeIDText] = String(key).split(":");
        return {
          stationID: toPositiveInt(stationIDText, 0),
          typeID: toPositiveInt(typeIDText, 0),
          need,
        };
      })
      .sort((left, right) => right.need - left.need);
    const usedCounterKeys = new Set();
    const smugglerSeededByTypeID = new Map();
    for (const entry of smugglerNeeds) {
      try {
        if (budget <= 0) break;
        const good = catalog.getGood(entry.typeID);
        const stationEntry = catalog.getStation(entry.stationID);
        if (!good || !stationEntry) continue;
        const localQuantity = toPositiveInt(
          getStockRow(stockMap, entry.stationID, entry.typeID).quantity,
          0,
        );
        const inbound = toPositiveInt(
          inTransitToStationByKey.get(`${entry.stationID}:${entry.typeID}`),
          0,
        );
        const need = Math.min(
          Math.max(0, entry.need - localQuantity - inbound),
          budget,
        );
        if (need <= 0) continue;
        const seedEntry = buildSeedEntry(
          stationEntry, entry.typeID, good, need, "smuggler",
        );
        if (usedCounterKeys.has(seedEntry.counterKey)) continue;
        usedCounterKeys.add(seedEntry.counterKey);
        budget -= need;
        smugglerSeededByTypeID.set(
          entry.typeID,
          toPositiveInt(smugglerSeededByTypeID.get(entry.typeID), 0) + need,
        );
        requests.push(seedEntry);
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "factionShipyard", entry, error, nowMs, reportFailure);
      }
    }

    for (const entry of shortfalls) {
      try {
        if (budget <= 0) break;
        const good = catalog.getGood(entry.typeID);
        if (!good) continue;
        const factionID = catalog.getPirateFactionID(entry.typeID);
        const shipyard =
          catalog.getFactionShipyardStations(factionID, good)[0] || null;
        if (!shipyard) continue;
        // Smuggler deliveries this pulse already cover part of the type's
        // shortfall; seeding the remainder at the shipyard on top of them would
        // strand duplicate hulls at a station freight cannot serve.
        const adjustedShortfall = entry.shortfall -
          toPositiveInt(smugglerSeededByTypeID.get(entry.typeID), 0);
        if (adjustedShortfall <= 0) continue;
        const quantity = Math.min(adjustedShortfall, budget);
        const seedEntry = buildSeedEntry(
          shipyard, entry.typeID, good, quantity, "shipyard",
        );
        if (usedCounterKeys.has(seedEntry.counterKey)) continue;
        usedCounterKeys.add(seedEntry.counterKey);
        budget -= quantity;
        requests.push(seedEntry);
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "factionShipyard", entry, error, nowMs, reportFailure);
      }
    }
    if (requests.length <= 0) return;

    const { failItem, settleBatch } = require("../../../_secondary/economyFailureIsolation");
    const responses = await settleBatch(requests, async (entries) => {
      const call = () => marketDaemonClient.call("AdjustSeedStocks", {
        adjustments: entries.map((entry) => entry.request),
      });
      const rows = workBudget && typeof workBudget.waitFor === "function"
        ? await workBudget.waitFor("market.AdjustSeedStocks.factionShipyard", call)
        : await call();
      if (!Array.isArray(rows) || rows.length !== entries.length) {
        throw new Error("faction shipyard replenishment returned an invalid response count");
      }
      return rows.map(response => ({ success: true, response }));
    }, (entry, error) => {
      runtimeState.metrics.factionShipyardSeedFailures = Math.min(1_000_000_000,
        toPositiveInt(runtimeState.metrics.factionShipyardSeedFailures, 0) + 1);
      if (isIdentityCollision(error)) {
        // A committed-but-unpersisted batch replayed with different content, so
        // this exact token can never succeed. Move its sequence on so the next
        // pulse mints a fresh token; the cost is a bounded over-seed the
        // shortfall math absorbs. Without this the counterKey is wedged forever.
        runtimeState.factionShipyardSeedCounters[entry.counterKey] = entry.sequence + 1;
        runtimeState.metrics.factionShipyardSeedCollisionRetries = Math.min(1_000_000_000,
          toPositiveInt(runtimeState.metrics.factionShipyardSeedCollisionRetries, 0) + 1);
      }
      failItem(runtimeState, "factionShipyard", entry, error, nowMs, reportFailure);
    }, workBudget);
    for (let index = 0; index < requests.length; index += 1) {
      const entry = requests[index];
      try {
        if (!responses[index]?.success) continue;
        const response = responses[index].response;
        updateStockMap(stockMap, response);
        runtimeState.factionShipyardSeedCounters[entry.counterKey] = entry.sequence + 1;
        if (response && response.applied === true) {
          const metric = entry.kind === "smuggler" ? "factionSmugglerHullsDelivered" : "factionShipyardHullsSeeded";
          runtimeState.metrics[metric] = toPositiveInt(runtimeState.metrics[metric], 0) + entry.quantity;
          addEvent(entry.kind === "smuggler" ? "faction_smuggler_hull_delivered" : "faction_shipyard_hull_seeded",
            null, { stationID: entry.stationID, stationName: entry.stationName,
              typeID: entry.typeID, quantity: entry.quantity }, nowMs);
        }
      } catch (error) {
        failItem(runtimeState, "factionShipyard", entry, error, nowMs, reportFailure);
      }
    }
  }

  async function processReplacementDemands(stockMap, nowMs, workBudget = null, supply = { getStockRow, adjustStocks }, livingState = null) {
    // The budget counts SUBMITTED lines, not successes: under a market-daemon
    // outage every submission fails, and a success-only counter would walk the
    // entire pending backlog issuing doomed RPCs each pulse.
    let submitted = 0;
    const maximumAdjustments = 24;
    require(path.join(__dirname, "./livingDeploymentSettlement"))
      .retryCompleted(runtimeState, getCorporationStockLedger(), nowMs, reportFailure);
    reconcileReplacementHandouts(livingState, nowMs);
    const pending = await collectPendingSorted(
      runtimeState.replacementDemands || {},
      (entry) => String(entry && entry.status || "") === "pending",
      (entry) => entry && entry.createdAtMs,
      workBudget,
    );
    let handouts = handoutCoverage(livingState);
    for (const demand of pending) {
      try {
        const yielded = workBudget ? await workBudget.checkpoint() : false;
        if (yielded || !handouts) handouts = handoutCoverage(livingState);
        if (submitted >= maximumAdjustments) break;
        if (demand.status !== "pending") continue;
        // Refresh after the cooperative yield: a pilot may have boarded while
        // staging was suspended. Only complete fits count; loose parts can stage.
        if (handouts.covered.has(demand.demandID)) continue;
        const availableStock = replacementHandout.stockReader(supply.getStockRow, handouts.all, handoutEmployer);
        const station = catalog.getStation(demand.stationID);
        if (!station) {
          demand.lastError = "REPLACEMENT_STATION_NOT_FOUND";
          continue;
        }
        demand.fulfilledQuantities = demand.fulfilledQuantities && typeof demand.fulfilledQuantities === "object"
          ? demand.fulfilledQuantities
          : {};
        // Each line stages independently: delivered goods are consumed from the
        // market as soon as they are locally available and are earmarked on the
        // demand through fulfilledQuantities, oldest demand first. This keeps
        // staged fittings out of reach of campaign consumption and outbound
        // freight while the hull line is still in production. The doctrine is
        // released as one unit regardless: the flight respawns only when every
        // line completes (the `complete` check below), so partial staging never
        // fields a partially fitted ship.
        const wasLegacyBatch =
          toPositiveInt(demand.adjustmentNamespaceVersion, 1) <
            REPLACEMENT_ADJUSTMENT_NAMESPACE_VERSION;
        const pendingItems = [];
        for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
          if (submitted + pendingItems.length >= maximumAdjustments) break;
          const fulfilled = toPositiveInt(demand.fulfilledQuantities[item.typeID], 0);
          const remaining = Math.max(0, toPositiveInt(item.quantity, 0) - fulfilled);
          if (remaining <= 0) continue;
          const row = availableStock(stockMap, station.stationID, item.typeID, demand.corporationID);
          const availableForDemand = miningRefitRequests.availableForDemand(demand, item.typeID, toPositiveInt(row.quantity, 0));
          const consumed = supply.getCommittedQuantity?.(makeReplacementAdjustmentID(demand, station, item, fulfilled),
            demand.corporationID, item.typeID) || Math.min(remaining, availableForDemand);
          if (consumed <= 0) continue;
          const good = catalog.getGood(item.typeID);
          if (!good) continue;
          pendingItems.push({
            item,
            fulfilled,
            consumed,
            adjustment: {
              adjustmentID: makeReplacementAdjustmentID(
                demand,
                station,
                item,
                fulfilled,
              ),
              station,
              good,
              deltaQuantity: -consumed,
              corporationID: demand.corporationID,
              sourceRecords: [{ collection: "replacementDemands", id: demand.demandID }],
              reason: `living replacement package ${demand.demandID}`,
              stockMap,
            },
          });
        }
        if (pendingItems.length > 0) {
          submitted += pendingItems.length;
          const results = await supply.adjustStocks(
            pendingItems.map((entry) => entry.adjustment),
            workBudget,
          );
          let packageError = null;
          let consumedAnyLine = false;
          let sawCollision = false;
          handouts = null;
          // Credit every success row before interpreting failures: with the
          // per-row fallback inside adjustStocks, success rows are individually
          // committed market mutations and must never be dropped.
          for (let index = 0; index < pendingItems.length; index += 1) {
            const entry = pendingItems[index];
            const result = results[index];
            if (!result || result.success !== true) {
              if (isIdentityCollision(result)) sawCollision = true;
              packageError = identityErrorMessage(result) ||
                "REPLACEMENT_STOCK_ADJUSTMENT_FAILED";
              continue;
            }
            demand.fulfilledQuantities[entry.item.typeID] =
              entry.fulfilled + entry.consumed;
            // Progress stamp: the mobilization age signal excludes demands that
            // have gone hours without any staging progress (poisoned-row guard).
            demand.lastProgressAtMs = nowMs;
            runtimeState.metrics.replacementUnitsFulfilled += entry.consumed;
            consumedAnyLine = true;
          }
          if (sawCollision) {
            if (wasLegacyBatch) {
              // Every ID in this batch was legacy-form; one promotion covers all
              // collisions, and the retry next pulse runs under unique v2 tokens.
              promoteLegacyReplacementAdjustmentNamespace(demand, nowMs);
            } else {
              // A v2 collision means an earlier attempt committed at the daemon
              // but its response or persist was lost and the recomputed delta no
              // longer matches. Salt the next attempt instead of wedging the
              // demand. The epoch is demand-scoped, so the re-consume is bounded
              // by this demand's committed-but-uncredited lines at bump time
              // (salted siblings forfeit exact receipt replay); the triggering
              // collision is observable via replacementAdjustmentCollisionRetries.
              // Campaign and industry demands keep the quarantine idiom because
              // their deltas are replay-stable; replacement staging deltas are
              // volatile by design, which is why quarantine is wrong here.
              bumpReplacementAdjustmentCollisionEpoch(demand, nowMs);
            }
          }
          // A legacy token can be used at most once per line; after the first
          // successful consumption, later partial top-ups for the same line need
          // the fulfilled-suffixed v2 namespace to stay unique. Promotion waits
          // for a fully clean batch: rotating the namespace while a sibling line
          // failed with unknown outcome would forfeit that line's chance at an
          // exact idempotent replay of a committed-but-lost legacy receipt.
          if (consumedAnyLine && !packageError) {
            promoteLegacyReplacementAdjustmentNamespace(demand, nowMs);
          }
          demand.lastError = packageError;
        } else {
          // Nothing was locally stageable this pulse: any recorded error belongs
          // to a previous attempt and would otherwise inflate pendingWithErrors
          // indefinitely while the demand merely waits for freight.
          demand.lastError = null;
        }
        const complete = (demand.requirements || []).every((item) => (
          toPositiveInt(demand.fulfilledQuantities[item.typeID], 0) >= toPositiveInt(item.quantity, 0)
        ));
        if (complete) {
          demand.status = "fulfilled";
          demand.fulfilledAtMs = nowMs;
          runtimeState.metrics.replacementDemandsFulfilled += 1;
          if (!demand.fulfillmentValueAccountingAtMs) {
            runtimeState.metrics.replacementValueFulfilledISK = roundMoney(
              toFiniteNumber(
                runtimeState.metrics.replacementValueFulfilledISK,
                0,
              ) + Math.max(0, toFiniteNumber(demand.valueISK, 0)),
            );
            demand.fulfillmentValueAccountingAtMs = nowMs;
          }
          addEvent("replacement_demand_fulfilled", null, {
            demandID: demand.demandID,
            encounterID: demand.encounterID,
            actorID: demand.actorID,
            stationID: demand.stationID,
            shipTypeID: demand.shipTypeID,
            requestedUnits: demand.requestedUnits,
          }, nowMs);
          // The package was debited during staging above. Move it into deployment
          // custody under the demand identity. A source manufacturing or market
          // receipt, when present, is recorded separately before that staging.
          // Best effort: an already-staged demand must not reopen after a ledger
          // write failure; retryCompleted replays this same custody identity.
          // b31 P3b F13 (R19 audit #13): the fulfilled status is written above, so the row is marked dirty BEFORE the credit: a
          // pending fence thrown by the credit (skipped by failItem) must not leave a fulfilled demand that no save will pick up.
          markEconomyDirty("replacementDemands", demand);
          creditCorporationStockForDemand(demand, nowMs);
          handouts = null;
        }

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "replacementDemand", demand, error, nowMs, reportFailure);
      }
    }
  }

  function makeCampaignAdjustmentID(demand, station, item, fulfilledQuantity) {
    const demandID = String(demand && demand.demandID || "unknown");
    const typeID = toPositiveInt(item && item.typeID, 0);
    const fulfilled = Math.max(0, Math.trunc(toFiniteNumber(fulfilledQuantity, 0)));
    if (
      toPositiveInt(demand && demand.adjustmentNamespaceVersion, 1) <
        CAMPAIGN_ADJUSTMENT_NAMESPACE_VERSION
    ) {
      // A demand written by the legacy implementation must try its original
      // token first. If that exact mutation committed before a crash, the market
      // daemon can safely replay its receipt instead of consuming stock twice.
      return makeAdjustmentID("living-campaign", demandID, typeID, fulfilled);
    }
    const demandCreatedAtMs = toPositiveInt(demand && demand.createdAtMs, 1);
    const stationID = toPositiveInt(
      station && station.stationID,
      toPositiveInt(demand && demand.stationID, 0),
    );
    return makeAdjustmentID(
      "living-campaign",
      "v2",
      demandCreatedAtMs,
      demandID,
      stationID,
      typeID,
      fulfilled,
    );
  }

  function promoteLegacyCampaignAdjustmentNamespace(demand, result, nowMs) {
    if (!isIdentityCollision(result)) return false;
    return promoteLegacyNamespace(demand, nowMs, {
      to: CAMPAIGN_ADJUSTMENT_NAMESPACE_VERSION,
      metrics: runtimeState.metrics,
      metric: "campaignAdjustmentNamespaceMigrations",
    });
  }

  function quarantineCampaignAdjustmentConflict(demand, result, nowMs) {
    if (!isIdentityCollision(result)) return false;
    return quarantineConflict(demand, nowMs, {
      lastError: identityErrorMessage(result) ||
        "campaign-adjustment-identity-conflict",
      metrics: runtimeState.metrics,
      metric: "campaignAdjustmentConflictsQuarantined",
    });
  }

  async function buildReplacementDirectRemainingByKey(workBudget = null) {
    // Unstaged remainders of pending replacement packages, keyed by the
    // demand's home station and type. The staging budget (24 lines/pulse)
    // means delivered replacement goods can sit unconsumed for many pulses;
    // campaign consumption at the same station must not raid them.
    const remainingByKey = new Map();
    let scanned = 0;
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      scanned += 1;
      if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
      if (String(demand && demand.status || "") !== "pending") continue;
      const stationID = toPositiveInt(demand.stationID, 0);
      if (!stationID) continue;
      const fulfilledQuantities =
        demand.fulfilledQuantities && typeof demand.fulfilledQuantities === "object"
          ? demand.fulfilledQuantities
          : {};
      for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
        const remaining = Math.max(
          0,
          toPositiveInt(item.quantity, 0) -
            toPositiveInt(fulfilledQuantities[item.typeID], 0),
        );
        if (remaining <= 0) continue;
        const key = `${stationID}:${toPositiveInt(item.typeID, 0)}`;
        remainingByKey.set(
          key,
          toPositiveInt(remainingByKey.get(key), 0) + remaining,
        );
      }
    }
    return remainingByKey;
  }

  async function processCampaignDemands(stockMap, nowMs, workBudget = null) {
    let adjustments = 0;
    const replacementRemainingByKey =
      await buildReplacementDirectRemainingByKey(workBudget);
    const pending = await collectPendingSorted(
      runtimeState.campaignDemands || {},
      (entry) => String(entry && entry.status || "") === "pending",
      (entry) => entry && entry.createdAtMs,
      workBudget,
    );
    for (const demand of pending) {
      try {
        if (workBudget) await workBudget.checkpoint();
        // A persisted collision is authoritative evidence that this legacy demand
        // ID belongs to an older market receipt namespace. Promote before retrying
        // so restarts do not emit one more known failure on every first pulse.
        promoteLegacyCampaignAdjustmentNamespace(
          demand,
          { errorMsg: demand.lastError },
          nowMs,
        );
        const station = catalog.getStation(demand.stationID);
        if (!station) {
          demand.lastError = "CAMPAIGN_SUPPLY_STATION_NOT_FOUND";
          continue;
        }
        demand.fulfilledQuantities = demand.fulfilledQuantities &&
          typeof demand.fulfilledQuantities === "object"
          ? demand.fulfilledQuantities
          : {};
        for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
          if (adjustments >= 24) break;
          const fulfilled = toPositiveInt(demand.fulfilledQuantities[item.typeID], 0);
          const remaining = Math.max(0, toPositiveInt(item.quantity, 0) - fulfilled);
          if (remaining <= 0) continue;
          const row = getStockRow(stockMap, station.stationID, item.typeID);
          const protectedForReplacement = toPositiveInt(
            replacementRemainingByKey.get(
              `${toPositiveInt(station.stationID, 0)}:${toPositiveInt(item.typeID, 0)}`,
            ),
            0,
          );
          const consumable = Math.max(
            0,
            toPositiveInt(row.quantity, 0) - protectedForReplacement,
          );
          // The v2 campaign token embeds {fulfilled} and quarantines on content
          // mismatch, so any delta this line submits must be reproducible on a
          // crash-replay. Protection levels move pulse to pulse; consuming a
          // protection-shaped partial amount would poison the token. Under
          // protection this line therefore consumes exactly `remaining` (the one
          // value derivable from the token itself) or waits.
          const consumed = protectedForReplacement > 0
            ? (consumable >= remaining ? remaining : 0)
            : Math.min(remaining, consumable);
          if (consumed <= 0) continue;
          const good = catalog.getGood(item.typeID);
          if (!good) continue;
          const result = await adjustStock({
            adjustmentID: makeCampaignAdjustmentID(
              demand,
              station,
              item,
              fulfilled,
            ),
            station,
            good,
            deltaQuantity: -consumed,
            reason: `living campaign supply ${demand.campaignID}`,
            stockMap,
            workBudget,
          });
          if (!result.success) {
            const promoted = promoteLegacyCampaignAdjustmentNamespace(
              demand,
              result,
              nowMs,
            );
            if (!promoted) {
              quarantineCampaignAdjustmentConflict(demand, result, nowMs);
            }
            demand.lastError = identityErrorMessage(result) ||
              "CAMPAIGN_STOCK_ADJUSTMENT_FAILED";
            if (String(demand.status || "") === "adjustment_conflict") break;
            continue;
          }
          demand.fulfilledQuantities[item.typeID] = fulfilled + consumed;
          runtimeState.metrics.campaignUnitsConsumed += consumed;
          adjustments += 1;
          demand.lastError = null;
        }
        const complete = (demand.requirements || []).every((item) => (
          toPositiveInt(demand.fulfilledQuantities[item.typeID], 0) >= toPositiveInt(item.quantity, 0)
        ));
        if (complete) {
          demand.status = "fulfilled";
          demand.fulfilledAtMs = nowMs;
          runtimeState.metrics.campaignDemandsFulfilled += 1;
          addEvent("campaign_supply_demand_fulfilled", null, {
            demandID: demand.demandID,
            campaignID: demand.campaignID,
            encounterID: demand.encounterID,
            stationID: demand.stationID,
            requestedUnits: demand.requestedUnits,
          }, nowMs);
        }

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "campaignDemand", demand, error, nowMs, reportFailure);
      }
    }
  }

  function areReplacementDemandsFulfilled(demandIDs) {
    initialize();
    const ids = Array.isArray(demandIDs) ? demandIDs.filter(Boolean) : [];
    return ids.length <= 0 || ids.every((demandID) => {
      const demand = runtimeState.replacementDemands[String(demandID)];
      return !demand || ["fulfilled", "cancelled"].includes(String(demand.status || ""));
    });
  }

  function shouldHoldReplacementFlight(flight) {
    return on("livingEconomy") &&
      Array.isArray(flight && flight.replacementDemandIDs) &&
      flight.replacementDemandIDs.length > 0 &&
      !areReplacementDemandsFulfilled(flight.replacementDemandIDs);
  }

  // b28 solo split (review M2): the economy side of the "is this flight quiet" audit as ONE walk of the
  // economy tables, indexed by flight, actor, person and workplace identity. Population retirement
  // asks once per flight and builds it per call (as before); the solo split builds it at most once
  // per tick and asks it for every flight that reaches it. Same answers, same order, same strings.
  // ACTIVE_JOB_STATES (what isActiveJob reads) plus the two extra states the audit always counted.
  const ALLOCATION_ACTIVE_STATES = new Set([...ACTIVE_JOB_STATES, "pending", "reserving", "in_transit",
    "delivery_pending", "output_pending"]);
  function isAllocationActiveReference(row) {
    return Boolean(row && ALLOCATION_ACTIVE_STATES.has(String(row.status || "")));
  }
  const ALLOCATION_REFERENCE_COLLECTIONS = Object.freeze([
    "industryJobs", "projects", "industryProjects", "researchProjects",
    "reservations", "industryReservations", "researchReservations", "jobs",
    "manufacturerResearchWorkflows", "researchState", "journeys", "missionJourneys",
    "workforceJourneys", "campaignDemands", "salvageJobs", "procurementOrders",
  ]);
  // Section-ranked order keys: the same sort order as the old one-counter walk, so the jobs table
  // (freight blockers first, then its turn in the collection list) is walked once, not twice.
  const ALLOCATION_SECTION_STRIDE = 1e8;
  function buildAllocationReferenceIndex() {
    const economyState = runtimeState || (allocationRetirementSnapshot ||= stateStore.readState({
      strict: true,
    }));
    if (!economyState || typeof economyState !== "object") return { unavailable: true };
    const index = { byFlight: new Map(), byActor: new Map(), byPerson: new Map(), byIdentity: new Map(),
      industryByPerson: new Map(), industryByIdentity: new Map() };
    // Flat [order, blocker, order, blocker, ...] lists: one array per key, not one per reference.
    const add = (map, key, blocker, order) => {
      if (!key) return;
      const rows = map.get(key);
      if (rows) rows.push(order, blocker);
      else map.set(key, [order, blocker]);
    };
    const activeReference = isAllocationActiveReference;
    const addCollectionRow = (collectionName, row, order) => {
      const blocker = `${collectionName}:${row.jobID || row.demandID || row.orderID || row.siteID || "active"}`;
      add(index.byFlight, String(row.assignedFlightID || row.flightID || ""), blocker, order);
      add(index.byActor, String(row.actorID || ""), blocker, order);
      add(index.byPerson, String(row.pilotID || row.personID || row.workerID || row.characterID || ""), blocker, order);
      add(index.byIdentity, manufacturerIdentity.getIdentityID(row) || "", blocker, order);
    };
    const jobsSection = (3 + ALLOCATION_REFERENCE_COLLECTIONS.indexOf("jobs")) * ALLOCATION_SECTION_STRIDE;
    let position = 0;
    // for-in, not Object.values: no 20k-entry array per build (half the walk time at 20k jobs).
    // Economy tables are plain JSON-shaped objects with no inherited enumerable keys.
    const jobs = economyState.jobs || {};
    let jobsWalked = 0;
    let rowsWalked = 0;
    for (const jobKey in jobs) {
      const job = jobs[jobKey];
      jobsWalked += 1;
      if (!activeReference(job)) continue;
      add(index.byFlight, String(job.assignedFlightID || ""),
        job.stationCollection ? `station-collection:${job.jobID}` : `freight:${job.jobID}`, position);
      addCollectionRow("jobs", job, jobsSection + position);
      position += 1;
    }
    position = ALLOCATION_SECTION_STRIDE;
    for (const deposit of Object.values(economyState.miningDeposits || {})) {
      rowsWalked += 1;
      if (String(deposit && deposit.status || "") === "pending") {
        add(index.byFlight, String(deposit.assignedFlightID || ""), `mining-deposit:${deposit.depositID}`, position++);
      }
    }
    position = 2 * ALLOCATION_SECTION_STRIDE;
    for (const demand of Object.values(economyState.replacementDemands || {})) {
      rowsWalked += 1;
      if (activeReference(demand)) add(index.byFlight, String(demand.flightID || ""), `replacement-demand:${demand.demandID}`, position++);
    }
    ALLOCATION_REFERENCE_COLLECTIONS.forEach((collectionName, section) => {
      if (collectionName === "jobs") return;
      position = (3 + section) * ALLOCATION_SECTION_STRIDE;
      const table = economyState[collectionName] || {};
      for (const rowKey in table) {
        const row = table[rowKey];
        rowsWalked += 1;
        if (activeReference(row)) addCollectionRow(collectionName, row, position++);
      }
    });
    position = (3 + ALLOCATION_REFERENCE_COLLECTIONS.length) * ALLOCATION_SECTION_STRIDE;
    for (const pilot of Object.values(economyState.industryPilots || {})) {
      rowsWalked += 1;
      if (!(pilot.researchReservation || pilot.researchPresence || pilot.activeJourney ||
          pilot.manufacturingJourney || pilot.researchJourney || pilot.projectReservation)) continue;
      const pilotID = String(pilot && pilot.pilotID || "");
      const identity = manufacturerIdentity.getIdentityID(pilot);
      const blocker = `industry-person-work:${identity || pilotID}`;
      const order = position++;
      add(index.industryByPerson, pilotID, blocker, order);
      add(index.industryByIdentity, identity || "", blocker, order);
    }
    // #596: what the build walked (non-enumerable: the index's own shape is unchanged for its readers).
    Object.defineProperties(index, { jobsWalked: { value: jobsWalked }, rowsWalked: { value: jobsWalked + rowsWalked } });
    return index;
  }

  // b28 solo split (cost point, SS-11): the index above, kept across ticks while the economy rows it
  // was built from are unchanged (same state object, same write epoch) and for at most maxAgeMs as a
  // guard against a write that skipped its mark. Read-only for callers.
  let sharedAllocationReference = null;
  // nowMs is the caller's sim clock (simNow); without one nothing is reused (off-grid code never reads the wall clock).
  function getSharedAllocationReferenceIndex({ nowMs = NaN, maxAgeMs = 5 * 60_000 } = {}) {
    const stateRef = runtimeState || allocationRetirementSnapshot;
    const cached = sharedAllocationReference;
    if (Number.isFinite(nowMs) && cached && stateRef && cached.stateRef === stateRef && cached.epoch === allocationReferenceEpoch &&
        nowMs >= cached.builtAtMs && nowMs - cached.builtAtMs < maxAgeMs) {
      cached.reused += 1;
      return cached.index;
    }
    // #596 step 1: every build is counted and timed (wall ms), so the solo split can show what its gate ticks pay.
    const startedAt = performance.now();
    const index = buildAllocationReferenceIndex();
    const buildMs = performance.now() - startedAt;
    // The table sizes the build walked, so a 10k figure can be scaled to 20k (Reviewer 4, #596).
    allocationReferenceBuildTotals.lastJobs = Number(index.jobsWalked) || 0;
    allocationReferenceBuildTotals.lastRows = Number(index.rowsWalked) || 0;
    allocationReferenceBuildTotals.builds += 1;
    allocationReferenceBuildTotals.totalMs += buildMs;
    allocationReferenceBuildTotals.lastMs = buildMs;
    allocationReferenceBuildTotals.maxMs = Math.max(allocationReferenceBuildTotals.maxMs, buildMs);
    const builtRef = runtimeState || allocationRetirementSnapshot;
    sharedAllocationReference = index.unavailable ? null
      : { index, stateRef: builtRef, epoch: allocationReferenceEpoch, builtAtMs: nowMs, reused: 0,
        builds: (cached ? cached.builds : 0) + 1 };
    return index;
  }
  const allocationReferenceBuildTotals = { builds: 0, totalMs: 0, lastMs: 0, maxMs: 0, lastJobs: 0, lastRows: 0 };
  function getSharedAllocationReferenceStats() {
    const cached = sharedAllocationReference;
    const totals = allocationReferenceBuildTotals;
    const timing = { totalBuilds: totals.builds, totalBuildMs: Math.round(totals.totalMs * 100) / 100,
      lastBuildMs: Math.round(totals.lastMs * 100) / 100, maxBuildMs: Math.round(totals.maxMs * 100) / 100,
      lastBuildJobs: totals.lastJobs, lastBuildRows: totals.lastRows };
    return cached ? { builds: cached.builds, reusedSinceBuild: cached.reused, epoch: cached.epoch, ...timing }
      : totals.builds > 0 ? { builds: 0, reusedSinceBuild: 0, epoch: allocationReferenceEpoch, ...timing } : null;
  }

  // Population migration asks this before retiring a whole flight. It reads the
  // economy's authoritative in-memory state, or a cached read-only snapshot if
  // the economy has not initialized yet. It does not run economy migrations or
  // write the economy while the universe is preparing its own migration.
  // `index` (optional) is a buildAllocationReferenceIndex() the caller shares across flights.
  function getAllocationRetirementBlockers(flight, actorRows = [], index = null) {
    const references = index || buildAllocationReferenceIndex();
    if (references.unavailable) return ["economy-state-unavailable"];
    const flightID = String(flight && flight.flightID || "");
    if (!flightID) return ["flight-id-missing"];
    const actors = Array.isArray(actorRows) ? actorRows : [];
    const actorIDs = new Set(actors.map(actor => String(actor && actor.actorID || "")).filter(Boolean));
    const personIDs = new Set();
    const personIdentityIDs = new Set();
    for (const actor of actors) {
      const identity = manufacturerIdentity.getIdentityID(actor);
      if (identity) personIdentityIDs.add(identity);
      for (const candidate of [actor && actor.industryPilotID, actor && actor.workforcePilotID,
        actor && actor.pilot && actor.pilot.characterID]) {
        if (candidate !== null && candidate !== undefined && String(candidate)) personIDs.add(String(candidate));
      }
    }
    const found = new Map();
    const take = rows => {
      if (!rows) return;
      for (let at = 0; at < rows.length; at += 2) found.set(rows[at], rows[at + 1]);
    };
    take(references.byFlight.get(flightID));
    for (const id of actorIDs) take(references.byActor.get(id));
    for (const id of personIDs) { take(references.byPerson.get(id)); take(references.industryByPerson.get(id)); }
    for (const id of personIdentityIDs) { take(references.byIdentity.get(id)); take(references.industryByIdentity.get(id)); }
    return [...new Set([...found.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1]))];
  }

  // One read-only startup snapshot, shared with the retirement audit. Do not
  // initialize or migrate the economy while population preparation is pending.
  function getManufacturerWorkplaces() {
    const state = runtimeState || (allocationRetirementSnapshot ||= stateStore.readState({
      strict: true,
    }));
    return manufacturerIdentity.uniqueRows(Object.values(state?.industryPilots || {})).rows
      .filter(row => row.identityStatus === "authoritative" && row.countsAsPopulation !== false)
      .map(row => ({ actorID: row.authoritativeActorID, corporationID: row.corporationID,
        stationID: row.stationID, systemID: row.systemID }));
  }

  function recordTraderPurchase(job, nowMs = simNow()) {
    if (!job || job.purchaseAccountingAtMs) {
      return false;
    }
    const value = Math.max(0, toFiniteNumber(job.purchaseValue, 0));
    job.purchaseAccountingAtMs = nowMs;
    runtimeState.metrics.traderSpend = roundMoney(
      toFiniteNumber(runtimeState.metrics.traderSpend, 0) + value,
    );
    return true;
  }

  function recordTraderSale(job, nowMs = simNow()) {
    if (!job || job.saleAccountingAtMs) {
      return false;
    }
    const revenue = Math.max(0, toFiniteNumber(job.saleValue, 0));
    const margin = toFiniteNumber(job.grossMargin, 0);
    job.saleAccountingAtMs = nowMs;
    runtimeState.metrics.traderRevenue = roundMoney(
      toFiniteNumber(runtimeState.metrics.traderRevenue, 0) + revenue,
    );
    runtimeState.metrics.traderGrossMargin = roundMoney(
      toFiniteNumber(runtimeState.metrics.traderGrossMargin, 0) + margin,
    );
    runtimeState.metrics.traderJobsValued =
      toPositiveInt(runtimeState.metrics.traderJobsValued, 0) + 1;
    return true;
  }

  function recordTraderCargoLoss(job, nowMs = simNow()) {
    if (!job || job.lossAccountingAtMs) {
      return false;
    }
    job.lossAccountingAtMs = nowMs;
    runtimeState.metrics.traderCargoLossValue = roundMoney(
      toFiniteNumber(runtimeState.metrics.traderCargoLossValue, 0) +
      Math.max(0, toFiniteNumber(job.purchaseValue, 0)),
    );
    return true;
  }

  function recordMinerDepositValue(deposit, nowMs = simNow()) {
    if (!deposit || deposit.accountingRecordedAtMs) {
      return false;
    }
    deposit.accountingRecordedAtMs = nowMs;
    runtimeState.metrics.minerGrossMarketValue = roundMoney(
      toFiniteNumber(runtimeState.metrics.minerGrossMarketValue, 0) +
      Math.max(0, toFiniteNumber(deposit.grossMarketValue, 0)),
    );
    return true;
  }

  // A hauler that detours around a red system at a gate keeps its job's route in step, so the
  // route-mismatch checks (stall, estate recovery) see the route it is really on. One job row,
  // only when the route really changed.
  function adoptFreightDetour(flight, spec) {
    const job = getFlightJob(flight);
    if (!job || !job.routeSpec || !spec) return false;
    if (!job.originalRouteID) job.originalRouteID = String(job.routeSpec.routeID || job.routeID || "");
    job.routeSpec = JSON.parse(JSON.stringify({ ...job.routeSpec, systemIDs: spec.systemIDs, routeID: spec.routeID }));
    job.routeID = spec.routeID;
    job.jumps = Math.max(0, spec.systemIDs.length - 1);
    markEconomyDirty("jobs", job);
    return true;
  }

  function getFlightJob(flight) {
    initialize();
    const jobID = String(flight && flight.freightJobID || "").trim();
    return jobID ? runtimeState.jobs[jobID] || null : null;
  }


  function isUnresolvedEstateJob(job) {
    return Boolean(
      job &&
      job.estateDelivery &&
      (isActiveJob(job) || !job.estateCloseConfirmedAtMs)
    );
  }

  function hasFreightWork(flight) {
    const job = getFlightJob(flight);
    return Boolean(job && ["in_transit", "return_pending"].includes(job.status) &&
      job.assignedFlightID === flight.flightID && Number(job.quantity) > 0);
  }

  function hasReplacementPriorityFreightWork(flight) {
    const jobID = String(flight && flight.freightJobID || "").trim();
    const job = getFlightJob(flight);
    if (jobID) {
      return Boolean(
        job &&
        job.status === "in_transit" &&
        String(job.assignedFlightID || "") === String(flight && flight.flightID || "") &&
        isReplacementPriority(job)
      );
    }
    const reposition = getFreightReposition(flight);
    return Boolean(
      reposition &&
      reposition.replacementPriority === true &&
      getReplacementPriorityUnits(reposition) > 0
    );
  }

  // b29: the territory check sent this hauler home (livingTerritoryGoHome). Its open station pick-up is cancelled now;
  // the next station-collection reconcile refunds and releases it (livingStationCollection.sentHome).
  // b30: the default is world time (simNow), as everywhere else here; the living universe caller passes its own now.
  function noteCollectionSentHome(flight, nowMs = simNow()) {
    if (!runtimeState || !flight?.freightJobID) return null;
    return require(path.join(__dirname, "./livingStationCollection")).sentHome({ state: runtimeState, flight, nowMs,
      checkpoint: (jobID, tradeID) => commitFactionSource({ sourceRecords: [{ collection: "jobs", id: jobID },
        ...(tradeID ? [{ collection: "stationTrades", id: tradeID }] : [])] }),
      log: line => require("../../../utils/logger").info(line) });
  }

  function shouldHoldFreightFlight(flight) {
    // A delivered escorted trip still owes a physical return to its source.
    if (flight?.shipmentEscort?.returning) return false;
    const reserve = require("./livingSpecialtyProtection").employer(flight);
    if (reserve?.pirate && Number(flight.currentSystemID) !== Number(flight.homeSystemID)) return false;
    const family = String(flight && flight.family || "");
    if (family !== "hauler" && family !== "convoy") {
      return false;
    }
    if (flight && flight.estateReturnPending === true) {
      return false;
    }
    const reposition = getFreightReposition(flight);
    if (reposition) {
      const dockedStationID = getDockedStationID(flight);
      if (
        dockedStationID &&
        Number(dockedStationID) === Number(reposition.targetStationID)
      ) {
        settleFreightRepositionAtStation(flight, dockedStationID, simNow());
        return true;
      }
      return false;
    }
    return !hasFreightWork(flight);
  }

  function shouldHoldMiningFlight(flight) {
    if (!on("livingEconomy") || String(flight && flight.family || "") !== "miner") {
      return false;
    }
    const manifest = flight && flight.miningManifest;
    if (!manifest || !manifest.depositID) {
      return false;
    }
    const deposit = runtimeState && runtimeState.miningDeposits
      ? runtimeState.miningDeposits[String(manifest.depositID)]
      : null;
    return Boolean(deposit && deposit.status === "pending");
  }

  // The evidence index as a generator (b22 A1b): the first step is the set-up
  // (faction access, territory plan, station lookup), then the index is built row
  // by row. A caller with a time budget advances it a slice at a time.
  function* getRoleWorkEvidenceSteps(livingState, options = {}) {
    initialize();
    const productionOwners = require(path.join(__dirname, "./factionProductionOwners"));
    const access = require(path.join(__dirname, "./livingFactionAccess")).createFactionAccess({
      getWorld: () => worldData,
      readAudit: () => livingState && livingState.corporateTerritories || {},
    });
    // LU T3c (20 Nov 2026): the set-up was one step, so a budgeted caller could not stop inside it
    // (S10k: 628 ms evidence slices against 5 ms). Each piece is now its own step, named for the
    // status memo's longest-step diagnostic.
    access.configure(livingState);
    const permission = access.planningSnapshot();
    yield "setup:access";
    const territorialPopulation = require(path.join(__dirname, "./livingTerritorialPopulation"));
    const territoryPlan = territorialPopulation.planFor(livingState);
    yield "setup:territory";
    const stationLookup = getIndustryStationLookup();
    yield "setup:stations";
    return yield* roleWorkContracts.buildEvidenceIndexSteps({
      livingState,
      economyState: runtimeState,
      getStation: stationID => stationLookup(toPositiveInt(stationID, 0)),
      authorizeHost: (corporationID, stationID) => {
        const employer = productionOwners.getEmployer(toPositiveInt(corporationID, 0));
        return Boolean(employer && permission.authorize(
          employer,
          toPositiveInt(stationID, 0),
        ));
      },
      authorizeActorBase: (actor, flight) =>
        territorialPopulation.actorHasLegalOperatingBase(
          livingState,
          actor,
          flight,
          worldData,
          territoryPlan,
        ),
      inspectResourceWork: options.inspectResourceWork,
      operatingBlocker: options.operatingBlocker,
    });
  }

  function getRoleWorkEvidence(livingState, options = {}) {
    const steps = getRoleWorkEvidenceSteps(livingState, options);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  function getFlightCargo(flight) {
    const job = getFlightJob(flight);
    if (!job || !["in_transit", "return_pending"].includes(job.status)) {
      return [];
    }
    if (job.stationCollection) {
      const trade = runtimeState.stationTrades?.[job.stationTradeID];
      if (trade?.status !== "awaiting_collection" || !trade.collection?.returning) return [];
    }
    if (job.cargoBays || job.cargoBaysByHull) {
      return Object.values(job.carrierCargoByActorID || {}).filter(row => row.status === "carrying")
        .flatMap(row => row.items.map(item => ({ ...item, singleton: false,
          cargoPurpose: "living_economy_manifest", freightJobID: job.jobID })));
    }
    return [{
      typeID: toPositiveInt(job.typeID, 0),
      quantity: job.carrierCargoByActorID ? freightRecovery.quantity(job) : toPositiveInt(job.quantity, 0),
      singleton: false,
      cargoPurpose: "living_economy_manifest",
      freightJobID: job.jobID,
    }].filter((entry) => entry.typeID > 0 && entry.quantity > 0);
  }

  // What a shipment is worth and what it is sailing through. Escort strength is
  // sized from these two numbers, so a flight with no cargo in custody reports
  // nothing and is left to sail alone.
  function getFlightFreightRisk(flight) {
    const job = getFlightJob(flight);
    if (!job) {
      const pickup = getFreightReposition(flight);
      if (!pickup) return null;
      return { reposition: true,
        ...(Object.hasOwn(pickup, "factionLogistics") ? { factionLogistics: pickup.factionLogistics === true } : {}), sourceStationID: pickup.fromStationID,
        pickupStationID: pickup.targetStationID, destinationStationID: pickup.hintedDestinationStationID,
        typeID: pickup.hintedTypeID, riskBand: flight.riskBand,
        deliveryRouteSpec: pickup.deliveryRouteSpec || routePlanner.buildRouteSpec(
          catalog.getStation(pickup.targetStationID), catalog.getStation(pickup.hintedDestinationStationID), flight.homeFactionID) };
    }
    if (!["in_transit", "planet_trip"].includes(job.status)) return null;
    return {
      destinationStationID: job.destinationStationID,
      ...(job.planetTrip ? { planetTrip: true, routeSpec: { systemIDs: [catalog.getStation(job.sourceStationID)?.systemID] } } : {}),
      jobID: job.jobID,
      quantity: job.carrierCargoByActorID ? freightRecovery.quantity(job) : toPositiveInt(job.quantity, 0),
      sourceStationID: job.sourceStationID,
      sourceSystemID: job.sourceSystemID || catalog.getStation(job.sourceStationID)?.systemID,
      valueISK: Math.max(0, toFiniteNumber(job.estimatedValue, 0)),
      riskBand: String(job.riskBand || "highsec"),
      // b26 Card 1: an escorted market pick-up asks for its mandatory escort before the EMPTY outbound leg, and the
      // trip plan judges the whole round trip (outbound, then the return home).
      // b27: a pirate home pick-up (kind "home") stays inside its claim and calls no escort.
      ...(job.marketEscort && job.marketEscort.kind !== "home" && job.stationCollection &&
        !runtimeState.stationTrades?.[job.stationTradeID]?.collection?.returning
        ? { marketPickup: true, routeSpec: job.routeSpec, deliveryRouteSpec: job.returnRouteSpec } : {}),
    };
  }

  // Which ship on a flight the manifest is actually in.
  //
  // One job rides in one hold. A freight wing is three freighters now that
  // escorts are reserved per shipment rather than flown permanently, so "is this
  // a hauler" no longer identifies the ship holding the manifest -- all three
  // are haulers, and answering yes for each would report the same cargo three
  // times over.
  //
  // The hold is the lead hull's. A shipment is still sized against one hold, so
  // the other two fly empty until roster sizing decides how many a given cargo
  // actually needs.
  function hasFreightCarrierManifest(flight) {
    return Array.isArray(getFlightJob(flight)?.cargoActorIDs);
  }

  function actorCarriesFreight(actor) {
    return normalizeRole(actor && actor.role) === "hauler";
  }

  // How many of the wing's freighters this shipment actually fills.
  //
  // A wing is sized to carry with every hold; most shipments do not need every
  // hold. The loaded hulls are the front of the roster, so an empty run -- or a
  // repositioning one -- sails a single freighter.
  function getFlightFreightHullCount(flight) {
    const wing = getFlightFreightWingHulls(flight);
    const job = getFlightJob(flight);
    if (!job || job.status !== "in_transit") {
      return 1;
    }
    if (job.cargoBays) return 1;
    if (job.cargoBaysByHull) return Math.max(1, job.cargoBaysByHull.length);
    // A saved shipment keeps the capacity it was loaded against. Reading its
    // carrier again could resize legacy custody after a replacement, and adds
    // a needless roster lookup to every frozen manifest read.
    const savedCapacityM3 = toFiniteNumber(job.cargoCapacityM3, 0);
    const capacityM3 = savedCapacityM3 > 0 ? savedCapacityM3 : getFlightLogisticsProfile(flight).capacityM3;
    const perHullM3 = Math.max(1, toFiniteNumber(capacityM3, 1)) * 0.9;
    const volumeM3 = Math.max(0, toFiniteNumber(job.cargoVolume, 0));
    return Math.min(wing, Math.max(1, Math.ceil(volumeM3 / perHullM3)));
  }

  // Where this ship sits in the loading order, or -1 for a ship that is not a
  // freighter on this flight.
  function getFreightHullIndex(actor, flight) {
    if (!actorCarriesFreight(actor)) {
      return -1;
    }
    const carriers = getFlightJob(flight)?.cargoActorIDs;
    const roster = Array.isArray(carriers) ? carriers
      : Array.isArray(flight && flight.actorIDs) ? flight.actorIDs : [];
    // A flight with no roster recorded is one freighter as far as cargo goes.
    return roster.length === 0 ? 0 : roster.indexOf(String(actor && actor.actorID));
  }

  // Whether this ship is carrying any of the flight's manifest.
  function isFlightCargoHull(actor, flight) {
    const index = getFreightHullIndex(actor, flight);
    return index >= 0 && index < getFlightFreightHullCount(flight);
  }

  // One pilot's freight manifest: its share of the flight's, where this is one
  // of the ships holding it, and nothing at all where it is not.
  //
  // The split is even, with the remainder going to the leading holds, so the
  // shares always add back up to the job. A manifest read as the whole flight's
  // would report the same cargo once per freighter.
  function getActorCargo(actor, flight) {
    if (actor?.capsuleerRecovery || actor?.capsuleerDetached) return [];
    if (actor?.role === "salvager" && flight?.salvageManifest) {
      return flight.salvageManifest.outputs.map((item) => ({
        typeID: item.typeID,
        quantity: item.quantity,
        singleton: false,
        cargoPurpose: "salvage_return",
      }));
    }
    const hulls = getFlightFreightHullCount(flight);
    const job = getFlightJob(flight);
    if (job && !job.carrierCargoByActorID && flight?.actorIDs?.includes(actor?.actorID) && getFlightCargo(flight).length) {
      // Adopt legacy custody only with this flight's complete real roster.
      // Partial inspector views cannot choose the other carriers or their fit
      // tokens. A frozen job never needs another roster read.
      const crew = flight.actorIDs.map(id => id === actor.actorID ? actor : worldPort.getActorByID(id));
      if (crew.every(member => member?.actorID && member.role) && crew.some(actorCarriesFreight)) {
        freightRecovery.freeze(job, flight, Object.fromEntries(crew.map(member => [member.actorID, member])), hulls);
      }
    }
    if (job?.carrierCargoByActorID) {
      // A read must not load an outbound collection or resurrect lost custody.
      if (!getFlightCargo(flight).length) return [];
      const cargo = job.carrierCargoByActorID[actor?.actorID];
      if (!cargo || cargo.status !== "carrying" || cargo.issueToken && cargo.issueToken !== actor.stockReservationID) return [];
      return cargo.items.map(row => ({ ...row, singleton: false, cargoPurpose: "living_economy_manifest", freightJobID: job.jobID }));
    }
    const index = getFreightHullIndex(actor, flight);
    if (index < 0 || index >= hulls) {
      return [];
    }
    return getFlightCargo(flight).map((row) => {
      const share = Math.floor(row.quantity / hulls) +
        (index < row.quantity % hulls ? 1 : 0);
      return { ...row, quantity: share };
    }).filter((row) => row.quantity > 0);
  }

  function normalizeOreManifest(entries) {
    const byTypeID = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      const quantity = toPositiveInt(entry && entry.quantity, 0);
      if (typeID <= 0 || quantity <= 0) {
        continue;
      }
      const current = byTypeID.get(typeID) || {
        typeID,
        typeName: String(entry && entry.typeName || `type ${typeID}`),
        quantity: 0,
        volume: Math.max(0, toFiniteNumber(entry && entry.volume, 0)),
      };
      current.quantity += quantity;
      if (current.volume <= 0) {
        current.volume = Math.max(0, toFiniteNumber(entry && entry.volume, 0));
      }
      byTypeID.set(typeID, current);
    }
    return [...byTypeID.values()].sort((left, right) => left.typeID - right.typeID);
  }

  function notifyMiningArrival(flight, stationID, nowMs = simNow(), options = {}) {
    if (
      !on("livingEconomy") ||
      String(flight && flight.family || "") !== "miner" ||
      !require("../../../_secondary/miningStationDock").canUnload(flight)
    ) {
      return false;
    }
    initialize(nowMs);
    const manifest = flight && flight.miningManifest;
    const ore = normalizeOreManifest(manifest && manifest.ore);
    if (!manifest || !manifest.cycleID || !manifest.completedAtMs || ore.length <= 0) {
      return false;
    }

    const arrivalStation = require(path.join(__dirname, "livingEmpireMiningBase"))
      .arrivalStation(catalog, flight, stationID, getCorporationStockLedger().factionAccess);
    if (!arrivalStation) {
      return false;
    }
    const destinationStationID = toPositiveInt(
      options.destinationStationID || flight.missionDestinationStationID,
      0,
    );
    const economyStation = destinationStationID > 0
      ? catalog.getStation(destinationStationID)
      : arrivalStation;
    if (!economyStation) return false;
    const destinationCorporationID = toPositiveInt(
      options.destinationCorporationID || flight.missionCorporationID,
      0,
    );
    const destinationSystemID = toPositiveInt(
      options.destinationSystemID || flight.missionDestinationSystemID,
      0,
    );
    if (
      destinationStationID > 0 &&
      (toPositiveInt(stationID, 0) !== destinationStationID ||
        toPositiveInt(flight.currentSystemID, 0) !==
          toPositiveInt(economyStation.systemID, 0))
    ) {
      return false;
    }
    if (
      destinationSystemID > 0 &&
      toPositiveInt(economyStation.systemID, 0) !== destinationSystemID
    ) {
      return false;
    }
    if (
      destinationCorporationID > 0 &&
      (options.resourceFamily === "gas"
        ? !getCorporationStockLedger().factionResources.canCreditAt(destinationCorporationID, economyStation.stationID)
        : !miningDestinationAccess.allows(economyStation, destinationCorporationID))
    ) {
      return false;
    }
    const destinationFactionID = toPositiveInt(
      options.destinationFactionID || flight.missionFactionID,
      0,
    );
    if (
      destinationFactionID > 0 &&
      toPositiveInt(economyStation.factionID, 0) !== destinationFactionID
    ) {
      return false;
    }
    const missionDestination = destinationStationID > 0;
    const creditRawOre = options.creditRawOre === true ||
      missionDestination || Boolean(flight.lowsecExpedition);
    const custodyMode = String(
      options.custodyMode || (missionDestination ? "mission-destination" : "route-station"),
    );
    const requestedTypeID = toPositiveInt(
      options.requestedTypeID || flight.missionTypeID,
      0,
    );
    const depositID = `LEM-${String(manifest.cycleID)}`;
    if (runtimeState.miningDeposits[depositID]?.tombstone === true &&
        !require("../../../_secondary/miningDepositTombstone").mayCreateDeposit(runtimeState.miningDeposits[depositID], manifest) &&
        !tombstoneBlockLogged.has(depositID)) {
      tombstoneBlockLogged.add(depositID);
      try { log.info(`[LivingEconomy] re-delivery of an already delivered cycle blocked by its tombstone deposit=${depositID}`); } catch (_logError) { /* diagnostic only */ }
    }
    if (require("../../../_secondary/miningDepositTombstone").mayCreateDeposit(runtimeState.miningDeposits[depositID], manifest)) {
      const oreUnits = ore.reduce((sum, entry) => sum + entry.quantity, 0);
      const oreVolumeM3 = ore.reduce(
        (sum, entry) => sum + (entry.quantity * Math.max(0, entry.volume)),
        0,
      );
      runtimeState.miningDeposits[depositID] = {
        depositID,
        status: "pending",
        assignedFlightID: flight.flightID,
        cycleID: manifest.cycleID,
        creditRawOre,
        // A hosted specialist remains the supplier, but stock belongs to the
        // corporation whose authorized station received it. Keeping the two
        // identities separate also lets pending-cargo shortage accounting use
        // the same station/corporation pool that filed the request.
        corporationID: destinationCorporationID || flight.homeCorporationID,
        supplierCorporationID: flight.homeCorporationID,
        requestedCorporationID: destinationCorporationID,
        requestedFactionID: destinationFactionID,
        requestedTypeID,
        resourceFamily: String(
          options.resourceFamily || flight.missionResourceFamily || manifest.resourceFamily || "ore",
        ),
        custodyMode,
        source: String(manifest.source || "unknown"),
        sourceSystemID: toPositiveInt(manifest.systemID, flight.currentSystemID),
        sourceBeltID: toPositiveInt(manifest.beltID, 0),
        arrivalStationID: toPositiveInt(stationID, 0),
        destinationStationID: economyStation.stationID,
        destinationSystemID: toPositiveInt(economyStation.systemID, 0),
        ore,
        oreUnits,
        oreVolumeM3,
        creditedTypeIDs: [],
        // Frozen at delivery: the refine adjustment tokens carry no quantity,
        // so the efficiency a deposit settles at must never change after its
        // first receipt or retries collide at the market daemon.
        refineryEfficiency: getNpcRefineryEfficiency(economyStation.stationID),
        // R21 (A' double-credit guard): the cycle's own completion time. A stored custody credit written at/after it belongs to this cycle;
        // the deposit row itself can be re-created later (pruned after 2 h, open manifest re-delivered), so createdAtMs proves nothing.
        cycleCompletedAtMs: require("../../../_secondary/miningCycleFloor").cycleTime(manifest),
        createdAtMs: nowMs,
        lastUpdatedAtMs: nowMs,
      };
      manifest.destinationStationID = economyStation.stationID;
      manifest.destinationSystemID = toPositiveInt(economyStation.systemID, 0);
      manifest.custodyMode = custodyMode;
      manifest.deliveredUnits = requestedTypeID > 0
        ? ore.filter((entry) => entry.typeID === requestedTypeID)
          .reduce((sum, entry) => sum + entry.quantity, 0)
        : 0;
      runtimeState.metrics.miningRuns += 1;
      runtimeState.metrics.oreUnitsMined += oreUnits;
      runtimeState.metrics.oreVolumeMinedM3 += oreVolumeM3;
      addEvent("mining_arrival", null, {
        depositID,
        flightID: flight.flightID,
        stationID: economyStation.stationID,
        oreUnits,
        oreVolumeM3,
      }, nowMs);
    }
    manifest.depositID = depositID;
    manifest.depositStatus = runtimeState.miningDeposits[depositID].status;
    markEconomyDirty("miningDeposits", depositID);
    markLivingStateDirty(flight);
    persistState(nowMs);
    return true;
  }

  function getFlights(livingState) {
    return Object.values(livingState && livingState.flights || {});
  }

  function getFlightByID(livingState, flightID) {
    return livingState && livingState.flights
      ? livingState.flights[String(flightID || "")] || null
      : null;
  }

  function getEndpointIndex(routeSpec, stationID) {
    return routeSpec && Array.isArray(routeSpec.endpointStationIDs)
      ? routeSpec.endpointStationIDs.findIndex((value) => Number(value) === Number(stationID))
      : -1;
  }

  function getDockedStationID(flight) {
    const routeSpec = flight && flight.dynamicRouteSpec || catalog.getRoute(flight && flight.routeID);
    if (!routeSpec || !Array.isArray(routeSpec.endpointStationIDs)) {
      return 0;
    }
    const nodeIndex = toFiniteNumber(flight.currentNodeIndex, -1);
    if (nodeIndex === 0) {
      return routeSpec.endpointStationIDs[0];
    }
    // Every catalogued freight route is endpoint-to-endpoint even when the
    // physical path has intermediate systems.
    if (flight.direction < 0 || nodeIndex > 0) {
      const candidate = routeSpec.endpointStationIDs[1];
      const station = catalog.getStation(candidate);
      if (station && Number(station.systemID) === Number(flight.currentSystemID)) {
        return candidate;
      }
    }
    return 0;
  }

  function getFreightReposition(flight) {
    const marker = flight && flight.freightReposition;
    return (
      marker &&
      typeof marker === "object" &&
      String(marker.status || "") === "enroute"
    )
      ? marker
      : null;
  }

  function closeFreightReposition(
    flight,
    status,
    reason,
    nowMs = simNow(),
  ) {
    const marker = getFreightReposition(flight);
    if (!marker) {
      if (flight && flight.freightReposition) delete flight.freightReposition;
      return false;
    }
    initialize(nowMs);
    const completed = status === "completed";
    const metricName = completed
      ? "freightRepositionsCompleted"
      : "freightRepositionsAbandoned";
    runtimeState.metrics[metricName] =
      toPositiveInt(runtimeState.metrics[metricName], 0) + 1;
    if (marker.replacementPriority === true && completed) {
      runtimeState.metrics.replacementFreightRepositionsCompleted =
        toPositiveInt(
          runtimeState.metrics.replacementFreightRepositionsCompleted,
          0,
        ) + 1;
    } else if (marker.replacementPriority === true) {
      runtimeState.metrics.replacementFreightRepositionsAbandoned =
        toPositiveInt(
          runtimeState.metrics.replacementFreightRepositionsAbandoned,
          0,
        ) + 1;
    }
    flight.lastFreightReposition = {
      ...marker,
      status: completed ? "completed" : "abandoned",
      reason: String(reason || (completed ? "arrived" : "closed")),
      closedAtMs: nowMs,
    };
    delete flight.freightReposition;
    flight.freightRepositionCooldownUntilMs =
      nowMs + getFreightRepositionCooldownMs();
    markLivingStateDirty(flight);
    return true;
  }

  function settleFreightRepositionAtStation(
    flight,
    stationID,
    nowMs = simNow(),
  ) {
    const marker = getFreightReposition(flight);
    if (
      !marker ||
      Number(marker.targetStationID) !== Number(stationID)
    ) {
      return false;
    }
    return closeFreightReposition(
      flight,
      "completed",
      "arrived-at-freight-source",
      nowMs,
    );
  }

  function getActiveFreightRepositions(livingState) {
    return getFlights(livingState)
      .map((flight) => ({ flight, marker: getFreightReposition(flight) }))
      .filter((entry) => entry.marker);
  }

  function startFreightReposition(flight, candidate, nowMs = simNow()) {
    if (!flight || !candidate || !candidate.repositionRouteSpec) {
      return false;
    }
    if (
      !worldPort.assignFreightRoute(
        flight,
        candidate.repositionRouteSpec,
        nowMs,
      )
    ) {
      return false;
    }
    const fromStationID = getDockedStationID(flight) ||
      Number(candidate.repositionRouteSpec.endpointStationIDs[0]) ||
      0;
    flight.freightReposition = {
      status: "enroute",
      fromStationID,
      targetStationID: Number(candidate.sourceStation.stationID),
      factionLogistics: candidate.factionLogistics === true,
      deliveryRouteSpec: candidate.routeSpec,
      hintedTypeID: Number(candidate.good.typeID),
      hintedDestinationStationID: Number(
        candidate.destinationStation.stationID,
      ),
      routeID: String(candidate.repositionRouteSpec.routeID),
      jumps: toPositiveInt(candidate.repositionJumps, 0),
      replacementPriority: isReplacementPriority(candidate),
      priorityDemandKinds: Array.isArray(candidate.priorityDemandKinds)
        ? [...candidate.priorityDemandKinds]
        : [],
      priorityDemandClasses: getPriorityDemandClasses(candidate),
      priorityDemandUnitsByClass:
        candidate.priorityDemandUnitsByClass &&
        typeof candidate.priorityDemandUnitsByClass === "object"
          ? { ...candidate.priorityDemandUnitsByClass }
          : {},
      replacementPriorityUnits: getReplacementPriorityUnits(candidate),
      assignedAtMs: nowMs,
    };
    runtimeState.metrics.freightRepositionsAssigned =
      toPositiveInt(runtimeState.metrics.freightRepositionsAssigned, 0) + 1;
    runtimeState.metrics.freightRepositionJumps =
      toPositiveInt(runtimeState.metrics.freightRepositionJumps, 0) +
      toPositiveInt(candidate.repositionJumps, 0);
    if (flight.freightReposition.replacementPriority) {
      runtimeState.metrics.replacementFreightRepositionsAssigned =
        toPositiveInt(
          runtimeState.metrics.replacementFreightRepositionsAssigned,
          0,
        ) + 1;
    }
    markLivingStateDirty(flight);
    return true;
  }

  let recoveredCarrierState = null;
  function reconcileAssignments(livingState, nowMs = simNow()) {
    initialize(nowMs);
    if (recoveredCarrierState !== runtimeState) {
      const freight = buildPulsePort().factionLogistics;
      if (freight.recoverCarriers(livingState, nowMs)) recoveredCarrierState = runtimeState;
    }
    let changed = false;
    const changedFlights = new Set();
    const flightsByID = new Map(
      getFlights(livingState).map((flight) => [String(flight.flightID), flight]),
    );

    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      try {
        if (String(demand && demand.status || "") !== "pending") continue;
        const flightID = String(demand && demand.flightID || "");
        const flight = flightsByID.get(flightID);
        if (!flight) continue;
        const actorID = String(demand && demand.actorID || "");
        const actor = livingState && livingState.actors && livingState.actors[actorID];
        if (
          actorID &&
          (!actor || String(actor.flightID || "") !== flightID)
        ) {
          continue;
        }
        const currentDemandIDs = new Set(
          (Array.isArray(flight.replacementDemandIDs)
            ? flight.replacementDemandIDs
            : [])
            .map(String)
            .filter(Boolean),
        );
        if (currentDemandIDs.has(String(demand.demandID))) continue;
        currentDemandIDs.add(String(demand.demandID));
        flight.replacementDemandIDs = [...currentDemandIDs];
        runtimeState.metrics.replacementDemandLinksReconciled =
          toPositiveInt(
            runtimeState.metrics.replacementDemandLinksReconciled,
            0,
          ) + 1;
        changed = true;
        changedFlights.add(flight);
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "reconcileAssignments", demand, error, nowMs, reportFailure);
      }
    }

    for (const flight of flightsByID.values()) {
      try {
        const jobID = String(flight.freightJobID || "").trim();
        const reposition = getFreightReposition(flight);
        if (flight.freightReposition && !reposition) {
          delete flight.freightReposition;
          changed = true;
          changedFlights.add(flight);
        } else if (reposition && jobID) {
          if (closeFreightReposition(
            flight,
            "abandoned",
            "superseded-by-freight-job",
            nowMs,
          )) {
            changed = true;
            changedFlights.add(flight);
          }
        } else if (reposition) {
          const dockedStationID = String(flight.phase || "") === "docked"
            ? getDockedStationID(flight)
            : 0;
          if (
            dockedStationID &&
            Number(dockedStationID) === Number(reposition.targetStationID)
          ) {
            if (settleFreightRepositionAtStation(flight, dockedStationID, nowMs)) {
              changed = true;
              changedFlights.add(flight);
            }
          } else {
            const routeSpec = flight.dynamicRouteSpec;
            const routeTargetIsValid = Boolean(
              routeSpec &&
              String(routeSpec.routeID || "") === String(reposition.routeID || "") &&
              Array.isArray(routeSpec.endpointStationIDs) &&
              routeSpec.endpointStationIDs.some(
                (stationID) =>
                  Number(stationID) === Number(reposition.targetStationID),
              ),
            );
            if (!routeTargetIsValid) {
              if (closeFreightReposition(
                flight,
                "abandoned",
                "reposition-route-invalid",
                nowMs,
              )) {
                changed = true;
                changedFlights.add(flight);
              }
            }
          }
        }
        if (!jobID) {
          continue;
        }
        const job = runtimeState.jobs[jobID];
        if (!isActiveJob(job) || String(job.assignedFlightID || "") !== String(flight.flightID)) {
          flight.freightJobID = null;
          changed = true;
          changedFlights.add(flight);
        }
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "reconcileAssignments", flight, error, nowMs, reportFailure);
      }
    }

    for (const job of Object.values(runtimeState.jobs)) {
      try {
        if (fetchFreightLoss.apply(job, nowMs)) changed = true;
        if (!isActiveJob(job)) {
          continue;
        }
        const flight = flightsByID.get(String(job.assignedFlightID || ""));
        if (!flight) {
          if (String(job.status || "") === "reserving") {
            continue;
          }
          job.status = "lost";
          job.failureReason = "assigned-flight-missing";
          job.completedAtMs = nowMs;
          runtimeState.metrics.jobsLost += 1;
          runtimeState.metrics.unitsLost += toPositiveInt(job.quantity, 0);
          recordCargoLoss(job, nowMs);
          recordTraderCargoLoss(job, nowMs);
          closeEstateDeliveryForJob(job, "lost", job.failureReason, nowMs);
          addEvent("job_lost", job, { reason: job.failureReason }, nowMs);
          changed = true;
          continue;
        }
        if (
          job.estateDelivery &&
          job.routeSpec &&
          (
            String(flight.routeID || "") !== String(job.routeSpec.routeID || "") ||
            !flight.dynamicRouteSpec
          )
        ) {
          const routeRestored = worldPort.assignFreightRoute(
            flight,
            job.routeSpec,
            nowMs,
            { preserveProgress: true },
          );
          if (!routeRestored) {
            job.routeRecoveryError = "ESTATE_ROUTE_RECOVERY_DEFERRED";
            continue;
          }
          job.routeRecoveryError = null;
          changed = true;
          changedFlights.add(flight);
        }
        if (String(flight.freightJobID || "") !== job.jobID) {
          flight.freightJobID = job.jobID;
          changed = true;
          changedFlights.add(flight);
        }
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "reconcileAssignments", job, error, nowMs, reportFailure);
      }
    }

    if (changed) {
      if (changedFlights.size > 0) markLivingStateDirty(changedFlights);
      markEconomyFullRewrite();
      persistState(nowMs);
    }
    return changed;
  }

  function getFreightProgressFingerprint(flight) {
    if (!flight) return "missing";
    return [
      String(flight.routeID || ""),
      toPositiveInt(flight.currentSystemID, 0),
      Math.trunc(toFiniteNumber(flight.currentNodeIndex, -1)),
      String(flight.phase || ""),
      Math.trunc(toFiniteNumber(flight.direction, 0)),
      String(flight.phase || "") === "docked" ? getDockedStationID(flight) : 0,
    ].join("|");
  }

  function inspectFreightJobProgress(job, flight, nowMs = simNow()) {
    const fingerprint = getFreightProgressFingerprint(flight);
    const progressed =
      String(job && job.lastFreightProgressFingerprint || "") !== fingerprint;
    const lastProgressAtMs = progressed
      ? nowMs
      : toFiniteNumber(
          job && job.lastFreightProgressAtMs,
          toFiniteNumber(job && (job.reservedAtMs || job.createdAtMs), nowMs),
        );
    const routeSpec = job && job.routeSpec;
    const expectedRouteID = String(
      routeSpec && routeSpec.routeID || job && job.routeID || "",
    );
    const routeMismatch = Boolean(
      expectedRouteID &&
      (
        String(flight && flight.routeID || "") !== expectedRouteID ||
        (routeSpec && !flight.dynamicRouteSpec)
      ),
    );
    const staleThresholdMs = Math.max(
      30 * 60_000,
      (
        Math.max(0, toFiniteNumber(job && job.estimatedTravelMinutes, 0)) *
          2 *
          60_000
      ) + (10 * 60_000),
    );
    const noProgressAgeMs = Math.max(0, nowMs - lastProgressAtMs);
    const transitionOverdueMs = Math.max(
      0,
      nowMs - toFiniteNumber(flight && flight.nextTransitionAtMs, nowMs),
    );
    return {
      fingerprint,
      progressed,
      lastProgressAtMs,
      expectedRouteID,
      routeMismatch,
      noProgressAgeMs,
      staleThresholdMs,
      transitionOverdueMs,
      staleNoProgress:
        !routeMismatch &&
        noProgressAgeMs >= staleThresholdMs &&
        transitionOverdueMs >= 60_000,
    };
  }

  function markFreightRecoveryIssue(job, signature, nowMs) {
    if (String(job.freightRecoveryIssueSignature || "") === signature) {
      return false;
    }
    job.freightRecoveryIssueSignature = signature;
    job.freightRecoveryIssueDetectedAtMs = nowMs;
    runtimeState.metrics.staleFreightJobsDetected =
      toPositiveInt(runtimeState.metrics.staleFreightJobsDetected, 0) + 1;
    return true;
  }

  function deferFreightRecovery(job, signature, reason, nowMs) {
    const deferralSignature = `${signature}:${reason}`;
    if (
      String(job.freightRecoveryDeferralSignature || "") !== deferralSignature
    ) {
      runtimeState.metrics.freightRecoveryDeferred =
        toPositiveInt(runtimeState.metrics.freightRecoveryDeferred, 0) + 1;
      job.freightRecoveryDeferralSignature = deferralSignature;
    }
    job.routeRecoveryError = reason;
    job.routeRecoveryDeferredAtMs = nowMs;
  }

  function finishFreightRouteRecovery(job, flight, nowMs, details = {}) {
    job.lastFreightRecoveryIssueSignature =
      job.freightRecoveryIssueSignature || null;
    job.freightRecoveryIssueSignature = null;
    job.routeRecoveryError = null;
    job.routeRecoveryDeferredAtMs = 0;
    job.freightRecoveryDeferralSignature = null;
    job.freightRecoveryResolvedAtMs = nowMs;
    job.lastFreightProgressAtMs = nowMs;
    job.lastFreightProgressFingerprint = getFreightProgressFingerprint(flight);
    job.routeRecoveryAttempts =
      toPositiveInt(job.routeRecoveryAttempts, 0) + 1;
    addEvent("freight_route_recovered", job, details, nowMs, job.routeRecoveryAttempts);
    markLivingStateDirty(flight);
  }

  async function recoverStaleFreightJobs(
    livingState,
    stockMap,
    nowMs = simNow(),
    workBudget = null,
  ) {
    let handled = 0;
    const jobs = Object.values(runtimeState.jobs || {})
      .filter((job) => !job.stationCollection && String(job && job.status || "") === "in_transit")
      .sort((left, right) => (
        toFiniteNumber(
          left.lastFreightProgressAtMs,
          toFiniteNumber(left.reservedAtMs || left.createdAtMs, 0),
        ) -
        toFiniteNumber(
          right.lastFreightProgressAtMs,
          toFiniteNumber(right.reservedAtMs || right.createdAtMs, 0),
        )
      ));
    for (const job of jobs) {
      try {
        if (handled >= FREIGHT_RECOVERY_MAX_JOBS_PER_PULSE) break;
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
        const flight = getFlightByID(livingState, job.assignedFlightID);
        if (!flight) continue;
        const progress = inspectFreightJobProgress(job, flight, nowMs);
        if (progress.progressed) {
          job.lastFreightProgressFingerprint = progress.fingerprint;
          job.lastFreightProgressAtMs = nowMs;
        }
        if (!progress.routeMismatch && !progress.staleNoProgress) continue;
        handled += 1;
        const issueSignature = progress.routeMismatch
          ? `route:${progress.expectedRouteID}:${String(flight.routeID || "")}`
          : `progress:${progress.fingerprint}`;
        markFreightRecoveryIssue(job, issueSignature, nowMs);
        if (progress.routeMismatch) {
          runtimeState.metrics.freightRouteMismatchesDetected =
            String(job.lastRouteMismatchMetricSignature || "") === issueSignature
              ? toPositiveInt(
                  runtimeState.metrics.freightRouteMismatchesDetected,
                  0,
                )
              : toPositiveInt(
                  runtimeState.metrics.freightRouteMismatchesDetected,
                  0,
                ) + 1;
          job.lastRouteMismatchMetricSignature = issueSignature;
        }

        const space = require("./livingTerritorialPopulation").freightScope(livingState);
        const logisticsProfile = { ...getFlightLogisticsProfile(flight),
          allowsDomesticRoute: spec => space.domestic(flight, spec) };
        const savedRoute = job.routeSpec;
        const currentSystemOnSavedRoute = Boolean(
          savedRoute &&
          Array.isArray(savedRoute.systemIDs) &&
          savedRoute.systemIDs.some(
            (systemID) =>
              Number(systemID) === Number(flight.currentSystemID),
          ),
        );
        if (
          savedRoute &&
          currentSystemOnSavedRoute &&
          routePlanner.routeSupportsProfile(savedRoute, logisticsProfile) &&
          worldPort.assignFreightRoute(flight, savedRoute, nowMs, {
            preserveProgress: true,
          })
        ) {
          if (progress.routeMismatch) {
            runtimeState.metrics.freightRoutesRecovered =
              toPositiveInt(runtimeState.metrics.freightRoutesRecovered, 0) + 1;
          } else {
            runtimeState.metrics.freightProgressWakeups =
              toPositiveInt(runtimeState.metrics.freightProgressWakeups, 0) + 1;
          }
          finishFreightRouteRecovery(job, flight, nowMs, {
            mode: progress.routeMismatch
              ? "preserve-progress"
              : "scheduler-wakeup",
            routeID: savedRoute.routeID,
          });
          continue;
        }

        if (String(flight.phase || "") !== "docked") {
          deferFreightRecovery(
            job,
            issueSignature,
            "FREIGHT_ROUTE_RECOVERY_WAITING_FOR_DOCK",
            nowMs,
          );
          continue;
        }

        const currentStationID = getDockedStationID(flight);
        const currentStation = catalog.getStation(currentStationID);
        const destinationStation = catalog.getStation(job.destinationStationID);
        if (!currentStation || !destinationStation) {
          deferFreightRecovery(
            job,
            issueSignature,
            "FREIGHT_ROUTE_RECOVERY_STATION_UNRESOLVED",
            nowMs,
          );
          continue;
        }
        if (Number(currentStationID) === Number(job.destinationStationID)) {
          job.status = "delivery_pending";
          job.arrivedAtMs = nowMs;
          job.lastUpdatedAtMs = nowMs;
          finishFreightRouteRecovery(job, flight, nowMs, {
            mode: "arrival-reconciled",
            stationID: currentStationID,
          });
          continue;
        }

        const replannedRoute = routePlanner.buildRouteSpec(
          currentStation,
          destinationStation,
          job.factionLogistics ? job.factionID : 0,
        );
        if (
          replannedRoute &&
          routePlanner.routeSupportsProfile(replannedRoute, logisticsProfile) &&
          worldPort.assignFreightRoute(flight, replannedRoute, nowMs)
        ) {
          if (!job.originalRouteID) {
            job.originalRouteID = String(
              job.routeSpec && job.routeSpec.routeID || job.routeID || "",
            );
          }
          job.routeSpec = JSON.parse(JSON.stringify(replannedRoute));
          job.routeID = replannedRoute.routeID;
          job.dynamicRoute = true;
          job.jumps = Math.max(0, replannedRoute.systemIDs.length - 1);
          job.estimatedTravelMinutes =
            routePlanner.getEstimatedTravelMinutes(job.jumps);
          job.routeClass = replannedRoute.routeClass;
          job.riskBand = replannedRoute.riskBand;
          job.routeReplannedFromStationID = currentStationID;
          runtimeState.metrics.freightRoutesReplanned =
            toPositiveInt(runtimeState.metrics.freightRoutesReplanned, 0) + 1;
          finishFreightRouteRecovery(job, flight, nowMs, {
            mode: "replanned-from-current-dock",
            stationID: currentStationID,
            routeID: replannedRoute.routeID,
          });
          continue;
        }

        if (!job.factionLogistics && (
          !replannedRoute ||
          !routePlanner.routeSupportsProfile(replannedRoute, logisticsProfile)
        )) {
          const good = catalog.getGood(job.typeID);
          if (!good) {
            deferFreightRecovery(
              job,
              issueSignature,
              "FREIGHT_ROUTE_RECOVERY_GOOD_UNRESOLVED",
              nowMs,
            );
            continue;
          }
          const unload = await adjustStock({
            adjustmentID: makeAdjustmentID(job.jobID, "stale-recovery-unload", currentStationID),
            station: currentStation,
            good,
            deltaQuantity: toPositiveInt(job.quantity, 0),
            reason:
              `living freight recovery unload ${job.jobID} for compatible replan`,
            stockMap,
            workBudget,
          });
          if (!unload.success) {
            runtimeState.metrics.freightRecoveryFailures =
              toPositiveInt(runtimeState.metrics.freightRecoveryFailures, 0) + 1;
            job.routeRecoveryError =
              "FREIGHT_ROUTE_RECOVERY_UNLOAD_FAILED";
            continue;
          }
          job.staleRecoveryUnloadedAtStationID = currentStationID;
          job.staleRecoveryUnloadedAtMs = nowMs;
          completeJob(job, flight, "cancelled", nowMs, {
            reason: "cargo-unloaded-for-compatible-hauler-replan",
            stationID: currentStationID,
          });
          runtimeState.metrics.jobsCancelled =
            toPositiveInt(runtimeState.metrics.jobsCancelled, 0) + 1;
          runtimeState.metrics.freightRecoveryUnloads =
            toPositiveInt(runtimeState.metrics.freightRecoveryUnloads, 0) + 1;
          runtimeState.metrics.freightRecoveryUnitsUnloaded =
            toPositiveInt(
              runtimeState.metrics.freightRecoveryUnitsUnloaded,
              0,
            ) + toPositiveInt(job.quantity, 0);
          notifyExternalFreightDemandMutation();
          markLivingStateDirty(flight);
          continue;
        }

        deferFreightRecovery(
          job,
          issueSignature,
          "FREIGHT_ROUTE_RECOVERY_PATH_UNAVAILABLE",
          nowMs,
        );

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightRouteRecovery", job, error, nowMs, reportFailure);
      }
    }
    return handled;
  }

  function notifyStationArrival(flight, stationID, nowMs = simNow()) {
    if (!on("livingEconomy")) {
      return false;
    }
    if (settleFreightRepositionAtStation(flight, stationID, nowMs)) {
      markEconomyMetaDirty();
      persistState(nowMs);
      return true;
    }
    const job = getFlightJob(flight);
    if (!job || job.status !== "in_transit") {
      return false;
    }
    if (Number(job.destinationStationID) !== Number(stationID)) {
      return false;
    }
    job.status = "delivery_pending";
    job.arrivedAtMs = nowMs;
    job.lastUpdatedAtMs = nowMs;
    addEvent("arrival", job, { stationID: Number(stationID) }, nowMs);
    markEconomyDirty("jobs", job);
    persistState(nowMs);
    return true;
  }

  function notifyFlightLoss(flight, missingActorIDs = [], nowMs = simNow(), options = {}) {
    if (!on("livingEconomy")) {
      return false;
    }
    const job = options.jobID ? runtimeState.jobs[options.jobID] : getFlightJob(flight);
    if (!isActiveJob(job)) {
      if (closeFreightReposition(
        flight,
        "abandoned",
        "flight-loss-during-reposition",
        nowMs,
      )) {
        markEconomyMetaDirty();
        persistState(nowMs);
        return true;
      }
      return false;
    }
    // Once station arrival has been accepted, delivery settlement owns the
    // manifest. A late ship-loss notification must not turn arrived cargo into
    // a refund or strand an escrowed estate reservation.
    if (job.status === "delivery_pending") {
      job.lastUpdatedAtMs = nowMs;
      job.lossIgnoredAfterArrivalAtMs = nowMs;
      markEconomyDirty("jobs", job);
      persistState(nowMs);
      return false;
    }
    if (!job.stationCollection && !job.estateDelivery) {
      const actors = job.carrierCargoByActorID ? {} : Object.fromEntries((flight.actorIDs || []).map((id, index) => [id,
        worldPort.getActorByID(id) || { actorID: id,
          role: flight.roleSequence?.[index] || ((job.cargoActorIDs || flight.actorIDs).includes(id) ? "hauler" : "escort") }]));
      freightRecovery.freeze(job, flight, actors, getFlightFreightHullCount(flight));
      const lost = freightRecovery.lose(job, missingActorIDs, nowMs);
      if (!lost) { fetchFreightLoss.apply(job, nowMs); return false; }
      runtimeState.metrics.unitsLost += lost;
      recordCargoLoss({ ...job, quantity: lost, cargoVolume: toFiniteNumber(job.cargoVolume, 0) * lost / Math.max(1, job.quantity) }, nowMs);
      recordTraderCargoLoss({ ...job, quantity: lost }, nowMs);
      job.missingActorIDs = [...new Set([...(job.missingActorIDs || []), ...missingActorIDs])];
      fetchFreightLoss.apply(job, nowMs);
      if (freightRecovery.quantity(job) > 0) {
        markEconomyDirty("jobs", job);
        // Result ignored, so this stays on the 5 s fence (b24: make it resumable first).
        persistState(nowMs, { durable: true, caller: "economy.freight-loss" });
        return true;
      }
      job.cargoLossAccountingAtMs = nowMs;
    }
    job.status = "lost";
    job.completedAtMs = nowMs;
    job.lastUpdatedAtMs = nowMs;
    job.failureReason = "convoy-loss";
    job.missingActorIDs = [...missingActorIDs];
    runtimeState.metrics.jobsLost += 1;
    if (!job.carrierCargoByActorID) {
      runtimeState.metrics.unitsLost += toPositiveInt(job.quantity, 0);
      recordCargoLoss(job, nowMs);
      recordTraderCargoLoss(job, nowMs);
    }
    const estateClose = closeEstateDeliveryForJob(
      job,
      "lost",
      job.failureReason,
      nowMs,
    );
    flight.freightJobID = null;
    addEvent(
      "job_lost",
      job,
      { reason: job.failureReason, missingActorIDs: [...missingActorIDs] },
      nowMs,
    );
    markEconomyDirty("jobs", job);
    markLivingStateDirty(flight);
    const persisted = persistState(nowMs, {
      durable: Boolean(job.estateDelivery && estateClose && estateClose.success), caller: "economy.estate-438",
    });
    if (!persisted && job.estateDelivery) {
      job.estateDeliveryError = "ESTATE_LOSS_JOB_PERSIST_FAILED";
    }
    return true;
  }

  function registerSalvageOpportunity(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    if (!on("livingEconomy")) return null;
    initialize(nowMs);
    const victims = Array.isArray(details.victims) ? details.victims.filter(Boolean) : [];
    if (victims.length <= 0) return null;
    const targetSystemID = toPositiveInt(details.systemID, 0);
    const preferredStation = catalog.getStation(
      toPositiveInt(details.destinationStationID, 0),
    ) || catalog.getStation(
      toPositiveInt(victims[0] && victims[0].homeStationID, 0),
    ) || catalog.getStationForSystem(targetSystemID) || catalog.REGIONAL_HUBS[0] || null;
    if (!preferredStation || !targetSystemID) return null;
    const jumpCount = Math.max(
      0,
      marketTopology.getJumpCount(preferredStation.systemID, targetSystemID),
    );
    const site = salvageRecovery.registerOpportunity(runtimeState, {
      ...details,
      victims,
      systemID: targetSystemID,
      destinationStationID: preferredStation.stationID,
      destinationSystemID: preferredStation.systemID,
      jumpCount: Number.isFinite(jumpCount) ? jumpCount : 0,
    }, nowMs);
    if (!site) return null;
    if (!site.registeredEventID) {
      site.registeredEventID = addEvent("salvage_site_created", null, {
        siteID: site.siteID,
        encounterID: site.encounterID,
        systemID: site.systemID,
        destinationStationID: site.destinationStationID,
        wrecks: site.wrecks.length,
        jumpCount: site.jumpCount,
        travelMs: site.travelMs,
        recoveryMs: site.recoveryMs,
      }, nowMs).eventID;
    }
    markEconomyDirty("salvageSites", site);
    persistState(nowMs);
    return JSON.parse(JSON.stringify(site));
  }

  // The snapshot key format and the zero row live in livingEconomyInspector.js,
  // because the persisted-rows reader needs them too and a stock key that
  // disagrees by a character reads every warehouse as empty.


  function updateStockMap(stockMap, response) {
    if (!response) {
      return;
    }
    const stationID = Number(response.station_id || response.stationID || 0);
    const typeID = Number(response.type_id || response.typeID || 0);
    if (!stationID || !typeID) {
      return;
    }
    const key = stockKey(stationID, typeID);
    stockMap.set(key, {
      ...getStockRow(stockMap, stationID, typeID),
      ...response,
      station_id: stationID,
      type_id: typeID,
      quantity: Math.max(0, toPositiveInt(response.quantity, 0)),
      price: roundPrice(response.price || getStockRow(stockMap, stationID, typeID).price || 0.01),
    });
  }

  function rpcStockKey(key) {
    return {
      station_id: Number(key && key.station_id) || 0,
      type_id: Number(key && key.type_id) || 0,
    };
  }

  async function readStockKeyBatch(keys, metricPrefix, workBudget) {
    const requested = Array.isArray(keys)
      ? keys.map(rpcStockKey).filter((key) => key.station_id > 0 && key.type_id > 0)
      : [];
    if (requested.length <= 0) return [];
    const call = () => marketDaemonClient.call("GetSeedStocks", { keys: requested });
    const rows = workBudget && typeof workBudget.waitFor === "function"
      ? await workBudget.waitFor("market.GetSeedStocks", call)
      : await call();
    const loaded = Array.isArray(rows) ? rows : [];
    for (const row of loaded) updateStockMap(lastStockSnapshot, row);
    stockCacheRuntime.metrics[`${metricPrefix}RowsRequested`] += requested.length;
    stockCacheRuntime.metrics[`${metricPrefix}RowsLoaded`] += loaded.length;
    if (metricPrefix !== "dirty") {
      stockCacheRuntime.metrics[`${metricPrefix}Batches`] += 1;
    }
    if (workBudget && typeof workBudget.checkpoint === "function") {
      const yielded = await workBudget.checkpoint(true);
      if (yielded) stockCacheRuntime.metrics.cooperativeYields += 1;
    }
    return loaded;
  }

  async function initializeMissingRegionalStock(
    stockMap,
    workBudget = null,
    nowMs = simNow(),
  ) {
    // A new world asks the daemon once who its seed is (LU's own Standard Market or not) before any stock.
    await ensureSeedIdentity({ state: runtimeState, nowMs });
    const status = stockCacheRuntime.automaticRegionalStock;
    status.attempts += 1;
    status.startedAtMs = status.startedAtMs || nowMs;
    status.completedAtMs = 0;
    status.lastError = null;
    // #255 owner Q15: with the faction treasury on, start-up creates no new seed
    // stock. Existing seed orders stay; nothing is refilled.
    if (on("livingEconomy.factionTreasury")) {
      Object.assign(status, { candidateRows: 0, missingRows: 0, createdRows: 0, preservedRows: 0, batches: 0,
        skipped: "FACTION_TREASURY_NO_NEW_SEED", completedAtMs: simNow() });
      return { ...status };
    }
    // Owner, 28 Oct 2026: a shop made with older prices gets the list's prices once, before the
    // creation step below, and the shop types it lacks. A daemon error is logged and retried next boot.
    await ensureStarterPriceCorrection({ state: runtimeState, enabled: localPricingEnabled(),
      stations: catalog.STATIONS, nowMs, onRow: (row) => {
        updateStockMap(stockMap, row);
        if (stockMap !== lastStockSnapshot) updateStockMap(lastStockSnapshot, row);
      } });
    const specs = getAutomaticRegionalStockSpecs();
    status.candidateRows = specs.length;
    const missing = specs.filter((entry) => (
      !stockMap.has(stockKey(entry.station.stationID, entry.good.typeID))
    ));
    status.missingRows = missing.length;
    status.createdRows = 0;
    status.preservedRows = 0;
    status.batches = 0;
    if (missing.length <= 0) {
      status.completedAtMs = simNow();
      return { ...status };
    }

    try {
      const regionalBatches = [...missing.reduce((batches, entry) => {
        const regionID = Number(entry.station.regionID) || 0;
        if (!batches.has(regionID)) batches.set(regionID, []);
        batches.get(regionID).push(entry);
        return batches;
      }, new Map()).values()];
      // The daemon refuses an AdjustSeedStocks call above 512 adjustments (state.rs), and the starter
      // vendor alone puts 2,114 rows in one region, so each region goes out in chunks.
      const chunks = regionalBatches.flatMap((regionRows) => {
        const parts = [];
        for (let i = 0; i < regionRows.length; i += ADJUST_SEED_STOCKS_CHUNK) {
          parts.push(regionRows.slice(i, i + ADJUST_SEED_STOCKS_CHUNK));
        }
        return parts;
      });
      for (const batch of chunks) {
        const requests = batch.map((entry) => ({
          station_id: entry.station.stationID,
          type_id: entry.good.typeID,
          delta_quantity: null,
          new_quantity: entry.initialQuantity,
          // Starter vendor rows carry their own verified reference price; minerals use the pricer.
          new_price: entry.priceISK !== undefined ? entry.priceISK : computePrice(
            entry.good,
            entry.station,
            entry.initialQuantity,
          ),
          reason: `living economy automatic regional stock v${AUTOMATIC_REGIONAL_STOCK_REVISION}`,
          adjustment_id: makeAdjustmentID(
            "living-economy",
            "auto-regional-stock",
            `v${AUTOMATIC_REGIONAL_STOCK_REVISION}`,
            entry.station.stationID,
            entry.good.typeID,
          ),
          allow_create: true,
          create_only: true,
        }));
        // LU 102: a new world's other market writers can hold the lock past the client's usual four tries.
        // The batch is create-only with fixed ids, so more tries (about 6 s of waits) are safe.
        const call = () => marketDaemonClient.call("AdjustSeedStocks", {
          adjustments: requests,
        }, { maximumAttempts: 8 });
        const responses = workBudget && typeof workBudget.waitFor === "function"
          ? await workBudget.waitFor("market.AdjustSeedStocks.initializeRegionalStock", call)
          : await call();
        if (!Array.isArray(responses) || responses.length !== batch.length) {
          throw new Error(
            "automatic regional stock initialization returned an invalid response count",
          );
        }
        for (const response of responses) {
          updateStockMap(stockMap, response);
          if (response && response.applied === true) {
            status.createdRows += 1;
          } else {
            status.preservedRows += 1;
          }
        }
        status.batches += 1;
        if (workBudget && typeof workBudget.checkpoint === "function") {
          const yielded = await workBudget.checkpoint(true);
          if (yielded) stockCacheRuntime.metrics.cooperativeYields += 1;
        }
      }
    } catch (error) {
      status.failures += 1;
      status.lastError = error && error.message || String(error);
      throw error;
    }

    status.completedAtMs = simNow();
    if (status.createdRows > 0) {
      log.info(
        `[LivingEconomy] Initialized ${status.createdRows} missing opening-stock rows ` +
        `(regional hubs, seed stations and other mineral roles).`,
      );
    }
    return { ...status };
  }

  // A page of the seed_stock table itself, in (station_id, type_id) order.
  // The table only holds rows that exist, so paging it costs what the market
  // really contains. Asking GetSeedStocks for every catalog key instead cost
  // the catalog's station x good product -- 703,049 keys to retrieve 2,117
  // rows, which never finished inside the launcher's readiness window.
  async function readStockPage(after, pageSize, workBudget, options = {}) {
    const regionID = options.regionID === undefined ? null : options.regionID;
    const metricPrefix = options.metricPrefix || "bootstrap";
    const request = {
      limit: pageSize,
      after_station_id: after ? after.station_id : 0,
      after_type_id: after ? after.type_id : 0,
    };
    if (regionID !== null) request.region_id = regionID;
    const call = () => marketDaemonClient.call("ListSeedStocks", request);
    const rows = workBudget && typeof workBudget.waitFor === "function"
      ? await workBudget.waitFor("market.ListSeedStocks", call)
      : await call();
    const loaded = Array.isArray(rows) ? rows : [];
    for (const row of loaded) updateStockMap(lastStockSnapshot, row);
    stockCacheRuntime.metrics[`${metricPrefix}RowsRequested`] += pageSize;
    stockCacheRuntime.metrics[`${metricPrefix}RowsLoaded`] += loaded.length;
    stockCacheRuntime.metrics[`${metricPrefix}Batches`] += 1;
    const last = loaded[loaded.length - 1];
    if (regionID === null && last) {
      stockCacheRuntime.currentRegionID = Number(last.region_id) || null;
    }
    if (workBudget && typeof workBudget.checkpoint === "function") {
      const yielded = await workBudget.checkpoint(true);
      if (yielded) stockCacheRuntime.metrics.cooperativeYields += 1;
    }
    return loaded;
  }

  async function scanBootstrapStock(stockMap, workBudget) {
    const pageSize = getStockBootstrapBatchSize();
    let after = null;
    for (;;) {
      const page = await readStockPage(after, pageSize, workBudget);
      // Stopping on a short page would silently truncate the cache whenever the
      // daemon clamps the page size below what was asked for. Stop on an empty
      // page instead, which costs one extra call and cannot lose rows.
      if (page.length <= 0) break;
      if (stockMap !== lastStockSnapshot) {
        for (const row of page) updateStockMap(stockMap, row);
      }
      const last = page[page.length - 1];
      const next = {
        station_id: Number(last.station_id) || 0,
        type_id: Number(last.type_id) || 0,
      };
      // A cursor that does not advance would page forever.
      if (after && next.station_id === after.station_id && next.type_id === after.type_id) {
        throw new Error(
          `seed stock scan stalled at station ${next.station_id} type ${next.type_id}`,
        );
      }
      after = next;
    }
  }

  // The pulse hands back the stock map it worked on. Usually that is the very map already held; the generation moves only when the
  // held map really is a different object (a busy world would otherwise make every sliced market build look unsettled).
  function adoptStockSnapshot(stockMap) {
    if (!stockMap || stockMap === lastStockSnapshot) return;
    lastStockSnapshot = stockMap;
    stockCacheGeneration += 1;
  }

  async function bootstrapStockCache(workBudget, nowMs) {
    if (stockCacheRuntime.ready) return lastStockSnapshot;
    stockCacheRuntime.bootstrapStartedAtMs = stockCacheRuntime.bootstrapStartedAtMs || nowMs;
    lastStockSnapshot = new Map(); stockCacheGeneration += 1;
    await scanBootstrapStock(lastStockSnapshot, workBudget);
    await initializeMissingRegionalStock(lastStockSnapshot, workBudget, nowMs);
    stockCacheRuntime.ready = true;
    stockCacheRuntime.bootstrapCompletedAtMs = simNow();
    stockCacheRuntime.lastFullReconcileAtMs = stockCacheRuntime.bootstrapCompletedAtMs;
    stockCacheRuntime.reconcileRegionIndex = 0;
    stockCacheRuntime.reconcileKeyIndex = 0;
    stockCacheRuntime.reconcileCursor = null;
    stockCacheRuntime.currentRegionID = getRegionalStockShards()[0]
      ? getRegionalStockShards()[0].regionID
      : null;
    return lastStockSnapshot;
  }

  async function refreshDirtyStock(workBudget) {
    if (stockCacheRuntime.dirtyKeys.size <= 0) return 0;
    const batchSize = getStockReconcileBatchSize();
    const entries = [...stockCacheRuntime.dirtyKeys.entries()].slice(0, batchSize);
    for (const [key] of entries) stockCacheRuntime.dirtyKeys.delete(key);
    try {
      await readStockKeyBatch(entries.map(([, key]) => key), "dirty", workBudget);
      return entries.length;
    } catch (error) {
      for (const [key, value] of entries) stockCacheRuntime.dirtyKeys.set(key, value);
      throw error;
    }
  }

  async function refreshRegionalStockSlice(workBudget, nowMs) {
    if (!stockCacheRuntime.ready || getRegionalStockShards().length <= 0) return 0;
    const shard = getRegionalStockShards()[
      stockCacheRuntime.reconcileRegionIndex % getRegionalStockShards().length
    ];
    stockCacheRuntime.currentRegionID = shard.regionID;
    // Pages the region's rows rather than probing its catalog keys. The old
    // walk asked for every station x good the catalog allows -- 733 point
    // lookups per pulse, forever, against a table that answered ~2 of them.
    const rows = await readStockPage(
      stockCacheRuntime.reconcileCursor,
      getStockReconcileBatchSize(),
      workBudget,
      { regionID: shard.regionID, metricPrefix: "reconciliation" },
    );
    stockCacheRuntime.lastReconcileAtMs = nowMs;
    if (rows.length > 0) {
      const last = rows[rows.length - 1];
      stockCacheRuntime.reconcileCursor = {
        station_id: Number(last.station_id) || 0,
        type_id: Number(last.type_id) || 0,
      };
      stockCacheRuntime.reconcileKeyIndex += rows.length;
      return rows.length;
    }
    // An empty page means the region is exhausted. Advancing only on empty is
    // what keeps a clamped page size from skipping the tail of a region.
    stockCacheRuntime.reconcileCursor = null;
    stockCacheRuntime.reconcileKeyIndex = 0;
    stockCacheRuntime.reconcileRegionIndex += 1;
    if (stockCacheRuntime.reconcileRegionIndex >= getRegionalStockShards().length) {
      stockCacheRuntime.reconcileRegionIndex = 0;
      stockCacheRuntime.lastFullReconcileAtMs = nowMs;
      stockCacheRuntime.metrics.reconciliationCycles += 1;
    }
    return 0;
  }

  async function readPilotStock(workBudget, nowMs = simNow()) {
    if (!stockCacheRuntime.ready) {
      return bootstrapStockCache(workBudget, nowMs);
    }
    await refreshDirtyStock(workBudget);
    await refreshRegionalStockSlice(workBudget, nowMs);
    return lastStockSnapshot;
  }

  function notifyMarketStockMutation(details = {}) {
    const stationID = Number(details.station_id || details.stationID) || 0;
    const typeID = Number(details.type_id || details.typeID) || 0;
    if (!stationID || !typeID) return false;
    const key = stockKey(stationID, typeID);
    const quantity = Number(
      details.quantity !== undefined ? details.quantity : details.vol_remaining,
    );
    if (stockCacheRuntime.ready && Number.isFinite(quantity) && quantity >= 0) {
      updateStockMap(lastStockSnapshot, {
        ...details,
        station_id: stationID,
        type_id: typeID,
        quantity,
      });
      stockCacheRuntime.metrics.knownMutationsApplied += 1;
      stockCacheRuntime.dirtyKeys.delete(key);
      return true;
    }
    stockCacheRuntime.dirtyKeys.set(key, {
      station_id: stationID,
      type_id: typeID,
    });
    return true;
  }

  function notifyExternalFreightDemandMutation() {
    routePlanningRuntime.opportunities = [];
    routePlanningRuntime.lastBuiltAtMs = 0;
    if (runtimeState) runtimeState.lastPulseAtMs = 0;
    return true;
  }

  // The owner's override, else the policy recorded when this world's economy was created.
  function localPricingEnabled() {
    return localPricingPolicy.isEnabled(config, runtimeState);
  }

  // Built on first priced row and kept for the process; it rebuilds itself if the catalog's
  // station list is replaced. One breadth-first pass per kind of good, never one per price.
  let localPricer = null;
  function getLocalPricer() {
    return localPricer ||= localPricing.createLocalPricer({
      catalog,
      neighbors: typeof marketTopology.getNeighborSystemIDs === "function"
        ? marketTopology.getNeighborSystemIDs : null,
      jumpCount: typeof marketTopology.getJumpCount === "function" ? marketTopology.getJumpCount : null,
      classify: classifySecurityStatus,
    });
  }

  function computePrice(good, station, quantity) {
    if (localPricingEnabled()) return roundPrice(getLocalPricer().price(good, station, quantity));
    const target = Math.max(1, catalog.getTargetQuantity(station, good));
    const stockRatio = Math.max(0, toFiniteNumber(quantity, 0) / target);
    const multiplier = Math.max(0.8, Math.min(1.6, 1 + ((1 - stockRatio) * 0.35)));
    return roundPrice(good.priceAnchor * multiplier);
  }

  // Owner, 28 Oct 2026: in a world with the starter shop, LU never changes the price of a shop type
  // at the two shop stations; the quantity still moves. Two Set lookups and a policy read per call.
  function isFixedShopPrice(stationID, typeID) {
    return starterVendor.isShopKey(stationID, typeID) &&
      starterVendor.hasShop(runtimeState && runtimeState.localPricingPolicy);
  }

  // b24 (A1 verdict, ruling a'): the highest open faction bid per region and type, from memory (no market
  // read; O(1) per seed write). A seed line never gets a price under a standing faction bid x 1.02, so a player
  // cannot buy the seed and sell it straight into the bid. Player bids are out of scope here (no book read).
  const factionBidIndex = require("../../../_secondary/factionMarkets/factionBidIndex").createFactionBidIndex({
    getProcurement: () => runtimeState && runtimeState.procurement,
    regionOf: stationID => Number(catalog.getStation?.(stationID)?.regionID) || 0,
  });
  function seedBidFloor(station, typeID) {
    const regionID = Number(station && station.regionID) || Number(catalog.getStation?.(station && station.stationID)?.regionID) || 0;
    return regionID > 0 ? factionBidIndex.seedFloor(regionID, typeID) : 0;
  }

  // The new_price of a seed-stock write. For a fixed shop price: null, so the daemon keeps the row's
  // own price; a row this cache has never seen gets the listed shop price instead of the daemon's
  // static fallback.
  function seedStockPrice(good, station, quantity, stockMap) {
    if (!isFixedShopPrice(station.stationID, good.typeID)) {
      return Math.max(computePrice(good, station, quantity), seedBidFloor(station, good.typeID));
    }
    return stockMap instanceof Map && stockMap.has(stockKey(station.stationID, good.typeID))
      ? null : starterVendor.listPrice(good.typeID);
  }

  function isNonRetryableStockAdjustmentError(error) {
    return /seed stock quantity cannot become negative/i.test(String(error && error.message || error || ""));
  }

  function invalidateFreightOpportunitiesForStockRow(stationID, typeID) {
    const normalizedStationID = toPositiveInt(stationID, 0);
    const normalizedTypeID = toPositiveInt(typeID, 0);
    if (!normalizedStationID || !normalizedTypeID) return 0;
    const opportunities = routePlanningRuntime.opportunities;
    let removed = 0;
    for (let index = opportunities.length - 1; index >= 0; index -= 1) {
      const opportunity = opportunities[index];
      if (
        toPositiveInt(
          opportunity && opportunity.sourceStation && opportunity.sourceStation.stationID,
          0,
        ) === normalizedStationID &&
        toPositiveInt(opportunity && opportunity.good && opportunity.good.typeID, 0) ===
          normalizedTypeID
      ) {
        // Splice the cached array in place: createJobs() retains this same array
        // for the rest of the current pulse. Replacing the property would leave
        // that local reference alive long enough to create several more doomed
        // jobs from the stale source row.
        opportunities.splice(index, 1);
        removed += 1;
      }
    }
    if (removed > 0) routePlanningRuntime.lastBuiltAtMs = 0;
    return removed;
  }

  function invalidateRejectedStockReservation(stockMap, station, good, current) {
    if (!stockMap || !station || !good) return;
    updateStockMap(stockMap, {
      station_id: station.stationID,
      type_id: good.typeID,
      quantity: 0,
      price: toFiniteNumber(current && current.price, good.priceAnchor),
    });
    stockCacheRuntime.dirtyKeys.set(stockKey(station.stationID, good.typeID), {
      station_id: station.stationID,
      type_id: good.typeID,
    });
    invalidateFreightOpportunitiesForStockRow(station.stationID, good.typeID);
  }

  async function adjustStock({
    adjustmentID,
    station,
    good,
    deltaQuantity,
    newQuantity,
    reason,
    stockMap,
    workBudget = null,
  }) {
    const current = getStockRow(stockMap, station.stationID, good.typeID);
    const projectedQuantity = newQuantity !== undefined
      ? Math.max(0, toPositiveInt(newQuantity, 0))
      : Math.max(0, toFiniteNumber(current.quantity, 0) + toFiniteNumber(deltaQuantity, 0));
    try {
      const call = () => marketDaemonClient.call("AdjustSeedStock", {
        station_id: station.stationID,
        type_id: good.typeID,
        delta_quantity: newQuantity === undefined ? Math.trunc(deltaQuantity || 0) : null,
        new_quantity: newQuantity === undefined ? null : Math.trunc(newQuantity),
        new_price: seedStockPrice(good, station, projectedQuantity, stockMap),
        reason: String(reason || "living-economy"),
        adjustment_id: String(adjustmentID || ""),
        allow_create: true,
      });
      const response = workBudget && typeof workBudget.waitFor === "function"
        ? await workBudget.waitFor("market.AdjustSeedStock", call)
        : await call();
      updateStockMap(stockMap, response);
      runtimeState.metrics.marketAdjustments += 1;
      return { success: true, response };
    } catch (error) {
      runtimeState.metrics.failedAdjustments += 1;
      lastPulseError = error.message;
      const retryable = !isNonRetryableStockAdjustmentError(error);
      if (!retryable && toFiniteNumber(deltaQuantity, 0) < 0) {
        // The cache can legitimately lag a player purchase or another economy
        // worker. A daemon underflow rejection is authoritative: suppress this
        // candidate for the rest of the pulse and refresh the exact row on the
        // next pulse instead of creating dozens of doomed reservation jobs.
        invalidateRejectedStockReservation(stockMap, station, good, current);
      }
      // A retryable rejection is the daemon being briefly unavailable; the next
      // pulse retries it, so it stays a log line. Only a rejection that will not
      // succeed on retry is a stage diagnostic (a red Monitor tile).
      if (retryable) {
        log.warn(`[LivingEconomy] Market adjustment failed (${adjustmentID}): ${error.message}`);
      } else {
        reportFailure("marketAdjustment", adjustmentID, error);
      }
      return { success: false, error, retryable };
    }
  }

  async function adjustStocks(adjustments, workBudget = null) {
    const entries = (Array.isArray(adjustments) ? adjustments : [])
      .map((details, index) => ({ details, index }))
      .filter((entry) => entry.details && entry.details.station && entry.details.good);
    if (entries.length <= 0) return [];
    marketBatchRuntime.batchesAttempted += 1;
    marketBatchRuntime.adjustmentsSubmitted += entries.length;
    marketBatchRuntime.maximumBatchSize = Math.max(
      marketBatchRuntime.maximumBatchSize,
      entries.length,
    );
    const projectedQuantities = new Map();
    const requests = [];
    for (const entry of entries) {
      const key = stockKey(entry.details.station.stationID, entry.details.good.typeID);
      const current = getStockRow(
        entry.details.stockMap,
        entry.details.station.stationID,
        entry.details.good.typeID,
      );
      const startingQuantity = projectedQuantities.has(key)
        ? projectedQuantities.get(key)
        : toFiniteNumber(current.quantity, 0);
      const projectedQuantity = entry.details.newQuantity !== undefined
        ? Math.max(0, toPositiveInt(entry.details.newQuantity, 0))
        : Math.max(
          0,
          startingQuantity + toFiniteNumber(entry.details.deltaQuantity, 0),
        );
      projectedQuantities.set(key, projectedQuantity);
      requests.push({
        station_id: entry.details.station.stationID,
        type_id: entry.details.good.typeID,
        delta_quantity: entry.details.newQuantity === undefined
          ? Math.trunc(entry.details.deltaQuantity || 0)
          : null,
        new_quantity: entry.details.newQuantity === undefined
          ? null
          : Math.trunc(entry.details.newQuantity),
        new_price: seedStockPrice(
          entry.details.good,
          entry.details.station,
          projectedQuantity,
          entry.details.stockMap,
        ),
        reason: String(entry.details.reason || "living-economy"),
        adjustment_id: String(entry.details.adjustmentID || ""),
        allow_create: true,
      });
    }
    const results = new Array(adjustments.length);
    const call = () => marketDaemonClient.call("AdjustSeedStocks", {
      adjustments: requests,
    });
    try {
      const responses = workBudget && typeof workBudget.waitFor === "function"
        ? await workBudget.waitFor("market.AdjustSeedStocks", call)
        : await call();
      if (!Array.isArray(responses) || responses.length !== entries.length) {
        throw new Error("market adjustment batch returned an invalid response count");
      }
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const response = responses[index];
        updateStockMap(entry.details.stockMap, response);
        runtimeState.metrics.marketAdjustments += 1;
        results[entry.index] = { success: true, response };
      }
      marketBatchRuntime.batchesSucceeded += 1;
      marketBatchRuntime.lastBatchError = null;
      return results;
    } catch (batchError) {
      // Batch updates are atomic in the daemon. If one row is stale or an older
      // daemon does not support the method yet, retry individually so successful
      // reservations still make progress and the precise failing row is marked.
      marketBatchRuntime.batchFallbacks += 1;
      marketBatchRuntime.lastBatchError = batchError && batchError.message || String(batchError);
      for (const entry of entries) {
        results[entry.index] = await adjustStock({
          ...entry.details,
          workBudget,
        });
      }
      return results;
    }
  }

  function getStationExchange() {
    const ledger = getCorporationStockLedger();
    return require(path.join(__dirname, "./livingStationExchange")).createStationExchange({
      state: runtimeState, pool: ledger.factionResources,
      saleLimit: input => {
        const good = catalog.getGood(input.typeID);
        if (good?.category === catalog.CATEGORY.ORE) return -1;
        const iceProduct = good?.category === catalog.CATEGORY.ICE_PRODUCT;
        if (!catalog.isMineralGood(good) && !iceProduct) return Infinity;
        const factionID = require("./factionProductionOwners").getEmployer(input.corporationID)?.factionID;
        const faction = runtimeState.mineralReservePolicy?.factions.find(row => row.factionID === factionID);
        const mineral = iceProduct ? faction?.materials?.find(row => row.typeID === input.typeID)
          : faction?.minerals.find(row => row.typeID === input.typeID);
        if (!mineral) return -1;
        const ready = require("../../../_secondary/factionMarkets/eligibility").readyMineralStock({
          pool: ledger.factionResources, access: ledger.factionAccess, faction, typeID: input.typeID });
        return ready - mineral.sellFloor;
      },
      checkpoint: id => {
        const jobID = runtimeState.stationTrades?.[id]?.collection?.jobID;
        const job = jobID ? runtimeState.jobs?.[jobID] : null;
        return commitFactionSource({ sourceRecords: [{ collection: "stationTrades", id },
          ...(jobID ? [{ collection: "jobs", id: jobID }] : [])] },
        job ? { recordOverrides: [{ collection: "jobs", id: jobID, record: projectFillJobRecord(job) }] } : {});
      },
      accountFor: corporationID => require(path.join(__dirname, "./livingFactionAccounts")).accountFor(runtimeState.procurement, corporationID),
      canUseStation: (corporationID, stationID) => ledger.factionAccess.authorize(
        require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID), stationID),
      isMainStation: stationID => require("../../../_secondary/factionMarkets/mainStation").isMainStation(stationID),
      // MARKETS LANE D: a sell point is a listing address for a pirate faction's own surplus (sell-only).
      isSellStation: sellStationAllowed,
      reportFailure,
      orderExpiry: () => on("livingEconomy.factionOrderExpiry"),
      market: (method, params) => marketDaemonClient.call(method, params),
      purchase: trade => require(path.join(__dirname, "../../../services/market/marketProxyService")).executeFactionPurchase(trade),
      bidSale: trade => require(path.join(__dirname, "../../../services/market/marketProxyService")).executeFactionBidSale(trade),
      // b27 L6b: paid haulers (default on): a delivered pick-up/import trip pays a freight fee, an ISK sink.
      ...(gates.isEnabled("livingEconomy.marketFreightFees", config) ? {
        freightFee: require("../../../_secondary/factionMarkets/freight").createFreightFee({
          baseISK: config.livingEconomyMarketFreightFeeBaseIsk, rateISK: config.livingEconomyMarketFreightFeeRatePerM3Jump,
          // Ruling 17 Nov: pirate hauls pay no freight fee.
          isPirate: corporationID => require("./factionProductionOwners").getEmployer(corporationID)?.pirate === true }),
      } : {}),
      saleCosts: trade => require(path.join(__dirname, "../../../services/market/marketProxyService")).factionSaleCosts(trade),
    });
  }

  // b26 LU missions P3 (_secondary/luMissions/economyPort.js): faction money and station stock for
  // shortage-delivery missions, on this runtime's accounts and its durable checkpoint.
  function getLuMissionEconomy() {
    initialize(simNow());
    const accounts = require(path.join(__dirname, "./livingFactionAccounts"));
    return require(path.join(__dirname, "../../../_secondary/luMissions/economyPort")).createEconomyPort({
      accounts: () => [...new Set([...Object.values(runtimeState.procurement?.factions || {}),
        ...Object.values(runtimeState.procurement?.corporations || {}).filter(row => !row?.fundingFactionID)])],
      accountFor: corporationID => runtimeState.procurement ? accounts.accountFor(runtimeState.procurement, corporationID) : null,
      // The credit goes to an employer of the row's faction (an NPC agent corporation is not one): _secondary/luMissions/stockCredit.
      creditStock: require("../../../_secondary/luMissions/stockCredit").createStockCredit({
        ledger: () => getCorporationStockLedger(), owners: require(path.join(__dirname, "./factionProductionOwners")) }),
      commit: () => {
        try { commitFactionSource({ sourceRecords: [] }); } catch (error) { if (!isFencePending(error)) throw error; }
      },
      // The board's source: pending replacement-demand requirements, the faction's stock and inbound freight.
      requirements: () => listReplacementRequirements(),
      jobs: () => runtimeState.jobs,
      available: (factionID, typeID, stationID) => getCorporationStockLedger().factionResources.available(factionID, typeID, stationID),
      employerOf: corporationID => require(path.join(__dirname, "./factionProductionOwners")).getEmployer(corporationID),
      priceOf: typeID => catalog.getGood(typeID)?.priceAnchor || 0,
      nowMs: () => simNow(),
    });
  }

  async function settleProcurementFill(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    initialize(nowMs);
    const settlement = require(path.join(__dirname, "./livingProcurementSettlement")).createProcurementSettlement({
      state: runtimeState, procurement,
      // b27 L7: a trade-war premium fill counts (paid - basePrice) x quantity once against its campaign's budget.
      afterSettle: (order, receiptID, receipt) => {
        if (!order.tradeWar) return;
        // forState: nothing (and no state created) while the switch is off.
        require("../../../_secondary/factionMarkets/campaigns").forState(runtimeState, nowMs, markEconomyMetaDirty)
          ?.noteFill(order, receiptID, receipt.quantity, receipt.price);
      },
      checkpoint: order => commitFactionSource({
        sourceRecords: [{ collection: "procurementOrders", id: order.orderID }],
      }),
      creditStock: async (order, receipt, identity) => {
        const ledger = getCorporationStockLedger();
        const employer = require(path.join(__dirname, "./factionProductionOwners")).getEmployer(order.corporationID);
        if (employer) {
          return ledger.factionResources.credit({
            corporationID: order.corporationID, stationID: order.stationID,
            token: makeAdjustmentID("procurement-fill", identity),
            items: [{ typeID: order.typeID, quantity: receipt.quantity }],
            authority: "funded-market-purchase", nowMs,
          });
        }
        const response = await marketDaemonClient.call("AdjustSeedStock", {
          station_id: order.stationID, type_id: order.typeID,
          delta_quantity: receipt.quantity, new_quantity: null,
          // A starter-shop row keeps its price (owner, 28 Oct 2026); elsewhere the receipt sets it.
          new_price: isFixedShopPrice(order.stationID, order.typeID)
            ? seedStockPrice({ typeID: order.typeID }, { stationID: order.stationID }, 0, lastStockSnapshot)
            : receipt.price,
          reason: `living procurement receipt ${order.orderID}`,
          adjustment_id: makeAdjustmentID("living-procurement-fill", identity), allow_create: true,
        });
        updateStockMap(lastStockSnapshot, response);
      },
    });
    const result = await settlement.settle({ ...details, nowMs });
    if (!result.replayed) {
      const order = result.order;
      try {
        addEvent("procurement_fill", null, {
          orderID: order.orderID, corporationID: order.corporationID,
          stationID: order.stationID, typeID: order.typeID,
          quantity: result.quantity, price: details.price,
          sellerKind: String(details.sellerKind || "player"),
          settlementID: details.idempotencyKey,
        }, nowMs);
        commitFactionSource({ sourceRecords: [{ collection: "procurementOrders", id: order.orderID }] });
      } catch (error) {
        // Economic settlement is already durable. Observation failure must not
        // repeat a stock grant or prevent completion of the player's paid sale.
        reportFailure("procurement", order, error);
        return { ...result, observationFailed: true };
      }
    }
    return result;
  }

  function validateProcurementFill(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    initialize(nowMs);
    try {
      assertEventProductionAvailable(nowMs);
    } catch (error) {
      return { success: false, errorMsg: error.code || error.message };
    }
    const preview = procurement.previewFill(runtimeState, details);
    if (preview.success && preview.order.state !== "open") {
      return { success: false, errorMsg: "PROCUREMENT_ORDER_CANCELLING" };
    }
    if (preview.success) {
      // The fill is about to run its daemon leg: shield the order from
      // reconciliation interleaves from this moment, not just from settlement.
      // Every abandoned path either calls endProcurementFill or ages out via
      // the 120s in-flight window.
      preview.order.settlementInFlightAtMs = nowMs;
    }
    return preview;
  }

  // Seller-saga re-check right before the seller is credited (#367 b22): a saga
  // saved mid-sale and resumed after a market-only reset can find its bid
  // released. Unlike validateProcurementFill, a cancelling bid is still
  // settleable (its daemon fill already ran), so only untracked/exhausted fail.
  function recheckProcurementFill(details = {}) {
    const nowMs = toFiniteNumber(details.nowMs, simNow());
    initialize(nowMs);
    const preview = procurement.previewFill(runtimeState, details);
    if (preview.success && details.requireOpen === true && preview.order.state !== "open") {
      return { success: false, errorMsg: "PROCUREMENT_ORDER_CANCELLING" };
    }
    if (preview.success) preview.order.settlementInFlightAtMs = nowMs;
    return preview;
  }

  function endProcurementFill(details = {}) {
    if (!runtimeState || !runtimeState.procurement || !runtimeState.procurement.orders) {
      return false;
    }
    const order = runtimeState.procurement.orders[String(details.orderID || "")];
    if (order) order.settlementInFlightAtMs = 0;
    return Boolean(order);
  }

  // A station's own base reprocessing figure, read from the same field the
  // character reprocessing path reads (`stationRecord.reprocessingEfficiency`).
  // A station the world does not describe refines at the 0.5 both paths fall
  // back to, so the two never disagree about the same dock.
  function getStationBaseReprocessingYield(stationID) {
    let row = null;
    try {
      row = worldData.getStationByID(stationID);
    } catch (error) {
      row = null;
    }
    const authored = toFiniteNumber(row && row.reprocessingEfficiency, 0);
    return authored > 0
      ? Math.min(1, authored)
      : reprocessingStage.DEFAULT_STATION_YIELD;
  }

  function getOreReprocessingMaxRunsPerPulse() {
    return applyClamp(livingEconomyClamps.oreReprocessingMaxRunsPerPulse, config);
  }

  function getMiningDemandBlockedForMs() {
    return applyClamp(livingEconomyClamps.miningDemandBlockedMinutes, config) * 60_000;
  }

  // Percent in the declaration, multiplier here -- same split as the freight
  // share, and for the same reason: the schema owns the key in percent.
  function getNpcRefineryGlobalMultiplier() {
    return applyClamp(livingEconomyClamps.npcRefineryEfficiencyPercent, config) / 100;
  }

  // What an NPC refine yields, for one station.
  //
  // This used to be one number in a config file: the same in every station in the
  // universe, the same for everybody who worked there, and the same for every
  // rock in the hopper. It is a calculation now — the station's base figure, the
  // best refiner on that station's payroll, the operator's global multiplier and
  // the mobilization surge — reaching the same `services/reprocessing` tables the
  // character path uses, so there is one ore->mineral table in the tree.
  //
  // **The frozen-efficiency contract is unchanged and load-bearing.** A deposit
  // records the efficiency it settled at, because the refine tokens are
  // quantity-bearing and a replay at a different rate collides at the daemon.
  // Callers freeze what this returns; nothing re-derives it at settlement, and a
  // legacy deposit with no field still replays at 0.5.
  function getNpcRefineryEfficiency(stationID = 0) {
    return reprocessingStage.resolveRefineryEfficiency({
      stationBaseYield: getStationBaseReprocessingYield(stationID),
      pilot: runtimeState && toPositiveInt(stationID, 0) > 0
        ? workforce.bestRefiningPilot(runtimeState, stationID)
        : null,
      globalMultiplier: getNpcRefineryGlobalMultiplier(),
      // War-footing refineries run hotter, as they did when this was a constant.
      mobilizationRamp: mobilization.getLevel() > 0 ? mobilization.getIndustryRamp() : 0,
    });
  }

  // A refine token names the deposit and the mineral, never the quantity, so a
  // crash replay of the same deposit is recognised and credited once. What that
  // shape cannot survive is another deposit minting the same ID: a flight's
  // mining cycle counter lives in livingUniverseRuntime's state, which persists
  // on an interval, while the daemon commits each receipt immediately. Kill the
  // server uncleanly and the counter rewinds, the miner runs the same cycle
  // number over a different rock, and the refine token it mints already has a
  // receipt against a different mineral count. The daemon refuses, correctly,
  // and before the salt below existed that deposit retried the same doomed token
  // every pulse forever while shouldHoldMiningFlight kept its miner parked.
  //
  // The salt is safe here because a deposit's own content is frozen at creation:
  // its ore manifest and refinery efficiency never change, so its recomputed
  // delta is stable and a refusal is always another deposit's receipt. These
  // minerals were therefore never credited, and the salted token credits them
  // exactly once.
  function makeMiningRefineAdjustmentID(deposit, typeID) {
    const depositID = String(deposit && deposit.depositID || "unknown");
    const collisionEpoch = toPositiveInt(deposit && deposit.adjustmentCollisionEpoch, 0);
    // A custody delivery lands ore, not minerals, so its receipts say so. The
    // deposit ID is distinct either way (LEM-CUSTODY-… against LEM-…), so this
    // is legibility in the daemon's token log rather than collision avoidance.
    const parts = [deposit && deposit.creditRawOre === true ? "ore" : "refine", toPositiveInt(typeID, 0)];
    if (collisionEpoch > 0) parts.push(`r${collisionEpoch}`);
    return makeAdjustmentID(depositID, ...parts);
  }

  function bumpMiningRefineCollisionEpoch(deposit, nowMs) {
    return bumpCollisionEpoch(deposit, nowMs, {
      metrics: runtimeState.metrics,
      metric: "miningRefineAdjustmentCollisionRetries",
    });
  }

  // Three salted attempts and the deposit stops asking. A clash that survives
  // that is not a rewound counter, so retrying it burns a daemon round trip per
  // pulse and buries the log; the deposit forfeits its minerals, becomes visible
  // as miningDepositsQuarantined, and releases its miner.
  function quarantineMiningRefineConflict(deposit, lastError, nowMs) {
    return quarantineConflict(deposit, nowMs, {
      lastError: lastError || "mining-refine-adjustment-identity-conflict",
      metrics: runtimeState.metrics,
      metric: "miningDepositsQuarantined",
    });
  }

  // A miner holds at the station for as long as its deposit is pending. Stamping
  // the manifest lost is what lets ensureMiningManifest rotate it into a fresh
  // cycle instead of leaving the flight docked against a deposit that will never
  // settle.
  function releaseMinerFromDeposit(livingState, deposit, reason, nowMs) {
    const flight = getFlightByID(livingState, deposit.assignedFlightID);
    if (
      !flight ||
      !flight.miningManifest ||
      String(flight.miningManifest.depositID || "") !== deposit.depositID
    ) {
      return false;
    }
    flight.miningManifest.depositStatus = "lost";
    flight.miningManifest.depositedAtMs = nowMs;
    flight.miningManifest.lastError = reason;
    if (
      String(flight.phase || "") === "docked" &&
      String(flight.lastTransitionReason || "") === "waiting-for-mining-deposit-credit"
    ) {
      flight.nextTransitionAtMs = Math.min(
        toFiniteNumber(flight.nextTransitionAtMs, nowMs + 1_000),
        nowMs + 1_000,
      );
    }
    markLivingStateDirty(flight);
    return true;
  }

  // A deposit this economy cannot safely settle yet: ore the catalog does not
  // trade, or a frozen pirate split priced above today's anchor. The ore stays in
  // custody in the deposit record, nothing is sold or priced, and the miner is
  // released. The deposit is parked as "held" rather than retried every pulse.
  // It resumes by itself once the catalog can settle it (resumeHeldMiningDeposit).
  function holdMiningDeposit(livingState, deposit, error, nowMs) {
    const first = deposit.status !== "held";
    deposit.status = "held";
    deposit.hold = {
      reason: error.depositHold,
      typeID: toPositiveInt(error.typeID, 0),
      unitPrice: toFiniteNumber(error.unitPrice, 0),
      sinceMs: first || !deposit.hold ? nowMs : toFiniteNumber(deposit.hold.sinceMs, nowMs),
    };
    deposit.lastError = error.message;
    deposit.lastUpdatedAtMs = nowMs;
    if (first) {
      runtimeState.metrics.miningDepositsHeld = Math.min(1_000_000_000,
        toPositiveInt(runtimeState.metrics.miningDepositsHeld, 0) + 1);
      // One diagnostic when it is parked, never one per pulse.
      require("../../../_secondary/economyFailureIsolation").failItem(
        runtimeState, "miningSettlement", deposit, error, nowMs, reportFailure);
    }
    releaseMinerFromDeposit(livingState, deposit, error.depositHold, nowMs);
    return deposit;
  }

  // A held deposit is looked at again only when the one type that blocked it is
  // now catalogued, tradeable and (for a frozen sale split) priced at or above the
  // split's quote. Nothing else about it is re-evaluated.
  function resumeHeldMiningDeposit(deposit) {
    const hold = deposit && deposit.hold;
    if (!hold || deposit.status !== "held") return false;
    const good = catalog.getGood(hold.typeID);
    if (!good || good.saleBlocker) return false;
    if (hold.reason === "PIRATE_ORE_SALE_PRICE_UNSAFE" &&
        !(good.priceAnchor > 0 && good.priceAnchor >= toFiniteNumber(hold.unitPrice, 0))) return false;
    deposit.status = "pending";
    delete deposit.hold;
    deposit.lastError = null;
    return true;
  }

  function buildNpcRefineryOutputs(oreEntries, efficiency = getNpcRefineryEfficiency()) {
    const reprocessing = getReprocessing();
    const outputByTypeID = new Map();
    const normalizedEfficiency = Math.max(0, Math.min(1, toFiniteNumber(efficiency, 0.5)));
    for (const ore of normalizeOreManifest(oreEntries)) {
      const profile = reprocessing.getReprocessingProfile(ore.typeID);
      if (!profile) {
        continue;
      }
      const portionSize = Math.max(1, toPositiveInt(profile.portionSize, 1));
      const portions = Math.floor(ore.quantity / portionSize);
      if (portions <= 0) {
        continue;
      }
      for (const material of reprocessing.getTypeMaterials(ore.typeID)) {
        const typeID = toPositiveInt(material && material.materialTypeID, 0);
        const quantity = Math.max(
          0,
          Math.floor(
            toPositiveInt(material && material.quantity, 0) *
            portions *
            normalizedEfficiency,
          ),
        );
        if (typeID > 0 && quantity > 0 && catalog.getGood(typeID)) {
          outputByTypeID.set(typeID, (outputByTypeID.get(typeID) || 0) + quantity);
        }
      }
    }
    return [...outputByTypeID.entries()]
      .map(([typeID, quantity]) => ({
        typeID,
        typeName: catalog.getGood(typeID).name,
        quantity,
      }))
      .sort((left, right) => left.typeID - right.typeID);
  }

  // An NPC mining fleet's hold is landed as ore, not refined into minerals.
  //
  // The refine path exists because a living-universe miner flight docks at a
  // refinery and the economy wants minerals out of it. A custody delivery is the
  // other case: a fleet hauls ore to a station, and ore is exactly what the
  // procurement path is out there buying -- Veldspar, Scordite, Pyroxeres,
  // Plagioclase, Omber and Kernite are all PROCUREMENT_INPUT_GOODS. Refining it
  // here would credit minerals nobody asked for while procurement kept bidding
  // for the ore that had just been mined for it.
  //
  // An unsupported parcel stays pending in its deposit, with a visible blocker.
  // Never silently discard a line just because its stock metadata is missing.
  function buildCustodyDeliveryOutputs(oreEntries) {
    return normalizeOreManifest(oreEntries)
      .map((ore) => {
        const good = catalog.getGood(ore.typeID);
        if (!good) {
          throw Object.assign(new Error(`UNCATALOGUED_MINING_DELIVERY:${ore.typeID}`),
            { depositHold: "UNCATALOGUED_MINING_DELIVERY", typeID: ore.typeID });
        }
        return { typeID: ore.typeID, typeName: good.name, quantity: ore.quantity };
      })
      .sort((left, right) => left.typeID - right.typeID);
  }

  /**
   * The seam mined ore reaches the economy through.
   *
   * `recordDelivery` used to credit `ledger.deliveredUnitsByTypeID` and write a
   * `destinationID` into the delivery record that nothing read, while
   * `livingEconomyProcurement` sourced its materials by buying them off the
   * market. Our miners mined; the economy that needed ore ignored them.
   *
   * This is called synchronously from inside the custody settlement, and all it
   * does is write the deposit down. The market write happens on the next economy
   * pulse through the same processPendingMiningDeposits the refine path uses,
   * which is idempotent by adjustment token, retried until it lands, and
   * quarantined if it cannot be. So the ledger and the stock cannot disagree: the
   * deposit exists if and only if the delivery was recorded.
   */
  function notifyCustodyDelivery(delivery, options = {}) {
    if (!on("livingEconomy")) {
      return { success: false, errorMsg: "LIVING_ECONOMY_DISABLED" };
    }
    const manifestID = String(delivery && delivery.manifestID || "");
    const ore = normalizeOreManifest(
      (Array.isArray(delivery && delivery.lines) ? delivery.lines : []).map((line) => ({
        typeID: line && line.typeID,
        quantity: line && line.units,
        volume: line && line.unitVolumeM3,
      })),
    );
    if (!manifestID || ore.length <= 0) {
      return { success: false, errorMsg: "CUSTODY_DELIVERY_EMPTY" };
    }

    const nowMs = toFiniteNumber(options.nowMs, simNow());
    initialize(nowMs);
    // The destination the fleet actually hauled to, then the system it was
    // working. A delivery to a station the economy does not model is refused
    // rather than silently rehomed: crediting it somewhere else would put stock
    // where no miner ever went.
    const economyStation =
      catalog.getStation(toPositiveInt(delivery.destinationID, 0)) ||
      catalog.getStationForSystem(toPositiveInt(options.systemID, 0));
    if (!economyStation) {
      return { success: false, errorMsg: "CUSTODY_DESTINATION_NOT_MODELLED" };
    }

    const depositID = `LEM-CUSTODY-${manifestID}`;
    if (!runtimeState.miningDeposits[depositID]) {
      const oreUnits = ore.reduce((sum, entry) => sum + entry.quantity, 0);
      const oreVolumeM3 = ore.reduce(
        (sum, entry) => sum + (entry.quantity * Math.max(0, entry.volume)),
        0,
      );
      runtimeState.miningDeposits[depositID] = {
        depositID,
        status: "pending",
        // No flight owns this one -- the miners are a managed NPC fleet in a real
        // scene, not a living-universe flight row, so nothing is waiting docked
        // on the credit and there is no miner to release on a conflict.
        assignedFlightID: "",
        cycleID: manifestID,
        creditRawOre: true,
        source: String(delivery.sourceKind || "npc_hold"),
        sourceSystemID: toPositiveInt(options.systemID, 0),
        sourceFleetID: toPositiveInt(delivery.fleetID, 0),
        arrivalStationID: toPositiveInt(delivery.destinationID, 0),
        destinationStationID: economyStation.stationID,
        ore,
        oreUnits,
        oreVolumeM3,
        creditedTypeIDs: [],
        createdAtMs: nowMs,
        lastUpdatedAtMs: nowMs,
      };
      runtimeState.metrics.miningRuns += 1;
      runtimeState.metrics.oreUnitsMined += oreUnits;
      runtimeState.metrics.oreVolumeMinedM3 += oreVolumeM3;
      addEvent("mining_arrival", null, {
        depositID,
        fleetID: toPositiveInt(delivery.fleetID, 0),
        stationID: economyStation.stationID,
        oreUnits,
        oreVolumeM3,
      }, nowMs);
    }
    markEconomyDirty("miningDeposits", depositID);
    persistState(nowMs);
    return {
      success: true,
      depositID,
      stationID: economyStation.stationID,
      corporationID: toPositiveInt(economyStation.corporationID, 0),
    };
  }

  // Ore delivered by an NPC mining fleet and not yet credited to the seed stock,
  // as { stationID, typeID, quantity }. The procurement review subtracts it from
  // every shortage it sizes, so the corporation never bids on the market for ore
  // its own crews have already parked on the dock.
  //
  // Only lines the deposit has NOT credited yet are counted -- a credited line is
  // already in the stock row and counting it twice would understate the shortage.
  function listUncreditedCustodyStock() {
    const held = Object.values(runtimeState.stationTrades || {}).filter(row => row.kind === "buy" && ["purchasing", "awaiting_collection"].includes(row.status))
      .map(row => ({ stationID: row.destinationStationID || row.stationID, typeID: row.typeID, quantity: row.quantity, corporationID: row.corporationID }));
    for (const deposit of Object.values(runtimeState.miningDeposits || {})) {
      if (
        !deposit ||
        deposit.creditRawOre !== true ||
        String(deposit.status || "") !== "pending"
      ) {
        continue;
      }
      const credited = new Set(
        (Array.isArray(deposit.creditedTypeIDs) ? deposit.creditedTypeIDs : [])
          .map((value) => toPositiveInt(value, 0)),
      );
      const stationID = toPositiveInt(deposit.destinationStationID, 0);
      if (stationID <= 0) continue;
      for (const ore of Array.isArray(deposit.ore) ? deposit.ore : []) {
        const typeID = toPositiveInt(ore && ore.typeID, 0);
        const quantity = toPositiveInt(ore && ore.quantity, 0);
        if (typeID <= 0 || quantity <= 0 || credited.has(typeID)) continue;
        held.push({ stationID, typeID, quantity, corporationID: deposit.corporationID });
      }
    }
    return held;
  }
  // b31 id-reuse guard (G1 + G2, R21 OK on the audit note): the raise itself lives in _secondary/miningCycleFloor.js (rows drive it directly).
  const raiseMiningCycleFloor = (livingState, deposit, result) => require("../../../_secondary/miningCycleFloor").raiseCycleFloor({
    deposit, result, checked: cycleFloorChecked, flightOf: id => getFlightByID(livingState, id),
    highestMiningCycle: (flightID, runID) => getCorporationStockLedger().factionResources.highestMiningCycle(flightID, runID),
    markDirty: flight => markLivingStateDirty(flight), warn: line => log.warn(line) });

  async function processPendingMiningDeposits(
    livingState,
    stockMap,
    nowMs,
    workBudget = null,
    submitAdjustments = adjustStocks,
  ) {
    const pending = await collectPendingSorted(
      runtimeState.miningDeposits,
      (deposit) => {
        const status = String(deposit && deposit.status || "");
        return status === "pending" || (status === "held" && resumeHeldMiningDeposit(deposit));
      },
      (deposit) => deposit && deposit.createdAtMs,
      workBudget,
    );
    let pirateMaterialAllocator;
    const keepPirateFactoryOre = (deposit, corporationID) => {
      if (!pirateMaterialAllocator) {
        const ledger = getCorporationStockLedger(), pool = ledger.factionResources;
        const supply = createFactionSupply();
        pirateMaterialAllocator = require("../../../_secondary/pirateFactoryMaterials").createMaterialAllocator(runtimeState, {
          employer: require("./factionProductionOwners").getEmployer,
          requirements: () => [...listReplacementRequirements(), ...listStockInputRows().filter(row => row.demandClass !== "reserve")],
          catalog, stations: require("../../../_secondary/pirateFactoryMaterials").materialStations(ledger, catalog, supply.stations()),
          oreGoods: reprocessingStage.listOreGoods(),
          reprocessing: getReprocessing(), efficiency: getNpcRefineryEfficiency,
          available: (factionID, typeID, stationID) => pool.available(factionID, typeID, stationID),
          receipt: plan => pool.getOperation(plan.corporationID, plan.token),
        });
      }
      return pirateMaterialAllocator(deposit, corporationID);
    };
    // b31 token diagnostic: one WARN per deposit per boot naming the failed identity check and both payloads.
    const reportPirateCollision = info => {
      if (collisionReported.has(info.depositID)) return;
      collisionReported.add(info.depositID);
      log.warn(`[LivingEconomy] ${require("../../../_secondary/pirateEconomy").describeCollision(info)}`);
    };
    const collisionSites = require("../../../_secondary/collisionSite");
    const settlementFailed = (deposit, error) => {
      // b31 P3b F3 (R19): a pending fence is not a settlement failure: no counter, no timestamp; failItem skips it too.
      if (isFencePending(error)) return;
      // Token-collision catch-all (no behaviour change): ONE line per deposit per boot naming the deposit and the throw site.
      if (collisionSites.isTokenCollision(error) && !collisionReported.has(deposit?.depositID) && !collisionSiteReported.has(deposit?.depositID)) {
        collisionSiteReported.add(deposit?.depositID);
        try { log.warn(`[LivingEconomy] ${collisionSites.describeCollisionSite(deposit, error)}`); } catch (_e) { /* a diagnostic never changes the outcome */ }
      }
      deposit.lastUpdatedAtMs = nowMs;
      runtimeState.metrics.miningDepositSettlementFailures = Math.min(1_000_000_000,
        Number(runtimeState.metrics.miningDepositSettlementFailures || 0) + 1);
      require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "miningSettlement", deposit, error, nowMs, reportFailure);
    };
    const landings = require("../../../_secondary/pirateMiningLanding");
    const blocked = new Set();
    for (const deposit of pending) {
      try {
        landings.repairLanding(deposit, deposit.corporationID || getFlightByID(livingState, deposit.assignedFlightID)?.homeCorporationID, {
          employer: require("./factionProductionOwners").getEmployer, station: catalog.getStation,
          receipt: plan => getCorporationStockLedger().factionResources.getOperation(plan.corporationID, plan.token),
        });
      } catch (error) { blocked.add(deposit); settlementFailed(deposit, error); }
    }
    const preparedDeposits = [];
    const pendingAdjustments = [];
    for (const deposit of pending) {
      if (workBudget) await workBudget.checkpoint();
      if (blocked.has(deposit)) continue;
      const preparedCount = preparedDeposits.length, adjustmentCount = pendingAdjustments.length;
      try {
        const station = catalog.getStation(deposit.destinationStationID);
        if (!station) {
          throw new Error("destination-station-missing");
        }
        const depositingFlight = getFlightByID(livingState, deposit.assignedFlightID);
        if (require("../../../_secondary/gasHarvestingSettlement").settleGasDeposit(deposit,
          deposit.corporationID || depositingFlight?.homeCorporationID, nowMs, {
            gas: require("../../../_secondary/gasHarvestingDemand").gasGood,
            pool: getCorporationStockLedger().factionResources,
            checkpoint: sourceRecords => commitFactionSource({ sourceRecords }),
          })) {
          if (deposit.status === "delivered") {
            runtimeState.metrics.miningDepositsDelivered += 1;
            if (depositingFlight?.miningManifest?.depositID === deposit.depositID) {
              depositingFlight.miningManifest.depositStatus = "delivered";
              depositingFlight.miningManifest.depositedAtMs = nowMs;
              depositingFlight.miningManifest.deliveredUnits = (deposit.ore || []).reduce((sum, row) => sum + row.quantity, 0);
            }
          }
          continue;
        }
        if (require("../../../_secondary/pirateEconomy").settleDeposit(deposit,
          deposit.corporationID || depositingFlight?.homeCorporationID, nowMs, {
            keep: keepPirateFactoryOre,
            reportCollision: reportPirateCollision,
            canRetain: (corporationID, stationID) => getCorporationStockLedger().factionResources.canCreditAt(corporationID, stationID),
            receipt: plan => getCorporationStockLedger().factionResources.getOperation(plan.corporationID, plan.token),
            credit: receipt => getCorporationStockLedger().factionResources.credit(receipt),
            hold: receipt => getCorporationStockLedger().factionResources.holdMiningOre(receipt),
            employer: require("./factionProductionOwners").getEmployer,
            good: catalog.getGood,
            account: corporationID => procurement.ensureCorporation(runtimeState, { ...station, corporationID }, nowMs),
            checkpoint: sourceRecords => commitFactionSource({ sourceRecords }),
          })) {
          if (deposit.status === "delivered") {
            recordMinerDepositValue(deposit, nowMs);
            runtimeState.metrics.miningDepositsDelivered += 1;
            if (depositingFlight?.miningManifest?.depositID === deposit.depositID) {
              depositingFlight.miningManifest.depositStatus = "delivered";
              depositingFlight.miningManifest.depositedAtMs = nowMs;
            }
          }
          continue;
        }
        // Only a raw-ore credit needs the ore itself in the catalog. A refinery
        // deposit is credited in minerals, and buildNpcRefineryOutputs already
        // skips what the catalog does not trade.
        const unsupported = deposit.creditRawOre === true
          ? (deposit.ore || []).find(ore => !catalog.getGood(ore.typeID)) : null;
        if (unsupported) {
          throw Object.assign(new Error(`UNCATALOGUED_MINING_DELIVERY:${unsupported.typeID}`),
            { depositHold: "UNCATALOGUED_MINING_DELIVERY", typeID: unsupported.typeID });
        }
        // Settle at the efficiency frozen when the deposit was delivered; legacy
        // deposits without the field predate the configurable rate and must
        // replay their receipts at the historical 0.5 or the quantity-less
        // refine tokens collide.
        const outputs = deposit.creditRawOre === true
          ? buildCustodyDeliveryOutputs(deposit.ore)
          : buildNpcRefineryOutputs(
            deposit.ore,
            toFiniteNumber(deposit.refineryEfficiency, 0.5),
          );
        const creditedTypeIDs = new Set(
          (Array.isArray(deposit.creditedTypeIDs) ? deposit.creditedTypeIDs : [])
            .map((value) => toPositiveInt(value, 0))
            .filter(Boolean),
        );
        const outputValuationsByTypeID = new Map(
          (Array.isArray(deposit.outputValuations) ? deposit.outputValuations : [])
            .map((entry) => [toPositiveInt(entry && entry.typeID, 0), entry])
            .filter(([typeID]) => typeID > 0),
        );
        const prepared = {
          deposit,
          station,
          outputs,
          creditedTypeIDs,
          outputValuationsByTypeID,
          failed: false,
          collisionError: null,
        };
        preparedDeposits.push(prepared);
        for (const output of outputs) {
          if (creditedTypeIDs.has(output.typeID)) {
            continue;
          }
          const good = catalog.getGood(output.typeID);
          const priceBeforeCredit = roundPrice(
            getStockRow(stockMap, station.stationID, output.typeID).price || good.priceAnchor,
          );
          pendingAdjustments.push({
            prepared,
            output,
            priceBeforeCredit,
            adjustment: {
              adjustmentID: makeMiningRefineAdjustmentID(deposit, output.typeID),
              cycleCompletedAtMs: toPositiveInt(deposit.cycleCompletedAtMs, 0) ||
                (() => { const open = getFlightByID(livingState, deposit.assignedFlightID)?.miningManifest;
                  return open && String(open.cycleID || "") === String(deposit.cycleID || "") ? require("../../../_secondary/miningCycleFloor").cycleTime(open) : 0; })(),
              corporationID: deposit.corporationID || getFlightByID(livingState, deposit.assignedFlightID)?.homeCorporationID,
              sourceRecords: [{ collection: "miningDeposits", id: deposit.depositID }],
              station,
              good,
              deltaQuantity: output.quantity,
              reason: `NPC refinery receipt ${deposit.depositID}`,
              stockMap,
            },
          });
        }
      } catch (error) {
        preparedDeposits.length = preparedCount;
        pendingAdjustments.length = adjustmentCount;
        if (error && error.depositHold) holdMiningDeposit(livingState, deposit, error, nowMs);
        else settlementFailed(deposit, error);
      }
    }

    const byAdjustment = new Map(pendingAdjustments.map(entry => [entry.adjustment, entry.prepared.deposit]));
    const adjustmentResults = pendingAdjustments.length
      ? await require("../../../_secondary/economyFailureIsolation").settleBatch(
        pendingAdjustments.map(entry => entry.adjustment), submitAdjustments,
        (entry, error) => settlementFailed(byAdjustment.get(entry), error), workBudget)
      : [];
    for (let index = 0; index < pendingAdjustments.length; index += 1) {
      const entry = pendingAdjustments[index];
      const result = adjustmentResults[index];
      const { prepared, output, priceBeforeCredit } = entry;
      const { creditedTypeIDs, outputValuationsByTypeID } = prepared;
      if (!result || !result.success) {
        prepared.failed = true;
        // R21 A': a faction-pool receipt that predates this deposit is an older cycle's - the same bounded salt path as a daemon identity collision.
        if (result.unprovenReceipt === true) prepared.unprovenReceipt = result; // committed receipt, no usable cycle time: quarantined below, once
        if (isIdentityCollision(result) || result.staleReceipt === true) {
          if (result.staleReceipt === true) raiseMiningCycleFloor(livingState, prepared.deposit, result);
          prepared.collisionError = identityErrorMessage(result) ||
            "mining-refine-adjustment-identity-conflict";
        }
        continue;
      }
      raiseMiningCycleFloor(livingState, prepared.deposit, result);
      creditedTypeIDs.add(output.typeID);
      // b31 token receipt-lookup: an adopted committed receipt settles with the quantity that really entered stock, never the retry's.
      const settledQuantity = result.collisionAdopted === true
        ? toPositiveInt(result.storedItems?.find(row => Number(row.typeID) === Number(output.typeID))?.quantity, output.quantity) : output.quantity;
      outputValuationsByTypeID.set(output.typeID, {
        typeID: output.typeID,
        typeName: output.typeName,
        quantity: settledQuantity,
        unitPrice: priceBeforeCredit,
        grossValue: roundMoney(priceBeforeCredit * settledQuantity),
      });
      runtimeState.metrics.mineralUnitsRefined += settledQuantity;
    }

    for (const prepared of preparedDeposits) {
      if (workBudget) await workBudget.checkpoint();
      try {
        const {
          deposit,
          station,
          outputs,
          creditedTypeIDs,
          outputValuationsByTypeID,
          failed,
          collisionError,
        } = prepared;
        const creditedBefore = Array.isArray(deposit.creditedTypeIDs) ? deposit.creditedTypeIDs.length : 0;
        deposit.creditedTypeIDs = [...creditedTypeIDs].sort((left, right) => left - right);
        deposit.outputs = outputs;
        deposit.outputValuations = [...outputValuationsByTypeID.values()]
          .sort((left, right) => left.typeID - right.typeID);
        // G3 (5 Dec): a pass that only waited on a pending save (no line credited, no collision, no
        // unproven receipt) leaves the row as it was. The faction checkpoint keys its retry on this
        // row's fingerprint: a fresh stamp every pass made each retry a new forced write with its own
        // 250 ms fence instead of a poll of the owed one, so under load the deposit never settled and
        // its miner stayed parked on waiting-for-mining-deposit-credit (the go1q22 fill livelock shape).
        if (!failed || creditedTypeIDs.size !== creditedBefore || collisionError || prepared.unprovenReceipt) {
          deposit.lastUpdatedAtMs = nowMs;
        }
        if (failed || outputs.some((output) => !creditedTypeIDs.has(output.typeID))) {
          if (prepared.unprovenReceipt) {
            // b31 legacy quarantine (coord GO b): never salt (double-credit risk) and never retry forever (parked miner): quarantine once.
            const unproven = prepared.unprovenReceipt;
            // L2 (R22): only after UNPROVEN_QUARANTINE_PASSES failed passes for the SAME deposit (counter on the deposit row), so one transient
            // answer cannot forfeit a deposit; until then it stays pending and visible.
            deposit.unprovenPasses = toPositiveInt(deposit.unprovenPasses, 0) + 1;
            markEconomyDirty("miningDeposits", deposit.depositID);
            if (deposit.unprovenPasses < UNPROVEN_QUARANTINE_PASSES) {
              deposit.lastError = "COMMITTED_RECEIPT_WITHOUT_CYCLE_TIME";
              continue;
            }
            quarantineMiningRefineConflict(deposit, "COMMITTED_RECEIPT_WITHOUT_CYCLE_TIME", nowMs);
            releaseMinerFromDeposit(livingState, deposit, "MINING_REFINE_ADJUSTMENT_CONFLICT", nowMs);
            try {
              log.warn(`[LivingEconomy] deposit quarantined: a committed credit already exists under its token and its cycle time is unknown (never credited twice) ` +
                `deposit=${deposit.depositID} receiptID=${unproven.receiptID} storedUnits=${unproven.storedQuantity} newUnits=${unproven.newQuantity}`);
            } catch (_logError) { /* diagnostic only */ }
            addEvent("mining_deposit_conflict", null, {
              depositID: deposit.depositID, flightID: deposit.assignedFlightID, stationID: station.stationID,
              lastError: "COMMITTED_RECEIPT_WITHOUT_CYCLE_TIME",
            }, nowMs);
            continue;
          }
          if (collisionError) {
            // The salt is deposit-scoped, so a sibling line that committed at the
            // daemon without its success reaching us forfeits the exact receipt
            // replay that would have deduped it and is credited a second time
            // under the salted token. Bounded by one deposit's uncredited lines,
            // counted as miningRefineAdjustmentCollisionRetries, and the
            // alternative is a permanently wedged deposit and a parked miner.
            if (
              toPositiveInt(deposit.adjustmentCollisionEpoch, 0) <
                MINING_REFINE_COLLISION_SALT_LIMIT
            ) {
              bumpMiningRefineCollisionEpoch(deposit, nowMs);
              deposit.lastError = collisionError;
              continue;
            }
            quarantineMiningRefineConflict(deposit, collisionError, nowMs);
            releaseMinerFromDeposit(
              livingState,
              deposit,
              "MINING_REFINE_ADJUSTMENT_CONFLICT",
              nowMs,
            );
            addEvent("mining_deposit_conflict", null, {
              depositID: deposit.depositID,
              flightID: deposit.assignedFlightID,
              stationID: station.stationID,
              collisionEpoch: toPositiveInt(deposit.adjustmentCollisionEpoch, 0),
              lastError: collisionError,
            }, nowMs);
            continue;
          }
          deposit.lastError = "market-credit-deferred";
          continue;
        }

        deposit.status = "delivered";
        deposit.deliveredAtMs = nowMs;
        deposit.lastError = null;
        deposit.grossMarketValue = roundMoney(
          deposit.outputValuations.reduce(
            (sum, output) => sum + toFiniteNumber(output.grossValue, 0),
            0,
          ),
        );
        recordMinerDepositValue(deposit, nowMs);
        runtimeState.metrics.miningDepositsDelivered += 1;
        const flight = getFlightByID(livingState, deposit.assignedFlightID);
        if (
          flight &&
          flight.miningManifest &&
          String(flight.miningManifest.depositID || "") === deposit.depositID
        ) {
          flight.miningManifest.depositStatus = "delivered";
          flight.miningManifest.depositedAtMs = nowMs;
          flight.miningManifest.refinedOutputs = outputs;
          if (
            String(flight.phase || "") === "docked" &&
            String(flight.lastTransitionReason || "") === "waiting-for-mining-deposit-credit"
          ) {
            flight.nextTransitionAtMs = Math.min(
              toFiniteNumber(flight.nextTransitionAtMs, nowMs + 1_000),
              nowMs + 1_000,
            );
          }
          markLivingStateDirty(flight);
        }
        addEvent("mining_deposit_delivered", null, {
          depositID: deposit.depositID,
          flightID: deposit.assignedFlightID,
          stationID: station.stationID,
          mineralUnits: outputs.reduce((sum, output) => sum + output.quantity, 0),
        }, nowMs);
      } catch (error) {
        settlementFailed(prepared.deposit, error);
      }
    }
  }

  function completeJob(job, flight, status, nowMs, details = {}) {
    job.status = status;
    if (status !== "lost") delete job.fetchWaitingPilots;
    job.completedAtMs = nowMs;
    job.lastUpdatedAtMs = nowMs;
    if (flight && String(flight.freightJobID || "") === job.jobID) {
      flight.freightJobID = null;
      markLivingStateDirty(flight);
    }
    addEvent(status === "delivered" ? "job_delivered" : "job_closed", job, details, nowMs);
  }

  function reverseRecoveredEstateLoss(job, nowMs) {
    if (!job || job.status !== "lost" || job.lossAccountingReversedAtMs) return false;
    runtimeState.metrics.jobsLost = Math.max(
      0,
      toPositiveInt(runtimeState.metrics.jobsLost, 0) - 1,
    );
    runtimeState.metrics.unitsLost = Math.max(
      0,
      toPositiveInt(runtimeState.metrics.unitsLost, 0) - toPositiveInt(job.quantity, 0),
    );
    if (job.cargoLossAccountingAtMs) {
      runtimeState.metrics.cargoVolumeLostM3 = Math.max(
        0,
        toFiniteNumber(runtimeState.metrics.cargoVolumeLostM3, 0) -
          toFiniteNumber(job.cargoVolume, 0),
      );
      incrementClassMetric("lostByLogisticsClass", job.logisticsClass, -1);
    }
    if (job.lossAccountingAtMs) {
      runtimeState.metrics.traderCargoLossValue = roundMoney(Math.max(
        0,
        toFiniteNumber(runtimeState.metrics.traderCargoLossValue, 0) -
          Math.max(0, toFiniteNumber(job.purchaseValue, 0)),
      ));
    }
    job.lossAccountingReversedAtMs = nowMs;
    return true;
  }

  function finalizeEstateDeliveryJob(job, livingState, settlement, nowMs) {
    if (!job || !settlement || settlement.success !== true) return false;
    const delivered = settlement.data && settlement.data.reservation;
    const previousStatus = String(job.status || "");
    if (previousStatus === "lost") reverseRecoveredEstateLoss(job, nowMs);
    job.saleUnitPrice = roundPrice(
      toFiniteNumber(delivered && delivered.totalISK, job.purchaseValue) /
        Math.max(1, toPositiveInt(job.quantity, 1)),
    );
    job.saleValue = roundMoney(
      toFiniteNumber(delivered && delivered.totalISK, job.purchaseValue),
    );
    job.grossMargin = roundMoney(
      job.saleValue - Math.max(0, toFiniteNumber(job.purchaseValue, job.estimatedValue)),
    );
    job.marginPercent = toFiniteNumber(job.purchaseValue, 0) > 0
      ? Math.round((job.grossMargin / job.purchaseValue) * 10_000) / 100
      : 0;
    const flight = getFlightByID(livingState, job.assignedFlightID);
    const flightOwnedJob = Boolean(
      flight && String(flight.freightJobID || "") === job.jobID,
    );
    if (previousStatus !== "delivered") {
      completeJob(job, flight, "delivered", nowMs, {
        stationID: job.destinationStationID,
        structureID: job.destinationStationID,
        quantity: job.quantity,
        typeID: job.typeID,
        projectKey: job.estateDelivery && job.estateDelivery.projectKey,
        recovered: previousStatus !== "delivery_pending",
      });
    } else if (flight && String(flight.freightJobID || "") === job.jobID) {
      flight.freightJobID = null;
      markLivingStateDirty(flight);
    }
    job.failureReason = null;
    job.estateDeliveryError = null;
    job.estateSettlementConfirmedAtMs = nowMs;
    job.estateCloseConfirmedAtMs = nowMs;
    if (flightOwnedJob) {
      flight.estateReturnPending = true;
      flight.lastTransitionReason = "estate-delivery-turnaround";
      markLivingStateDirty(flight);
    }
    if (!job.deliveryMetricAccountingAtMs) {
      job.deliveryMetricAccountingAtMs = nowMs;
      runtimeState.metrics.jobsDelivered += 1;
      runtimeState.metrics.unitsDelivered += toPositiveInt(job.quantity, 0);
    }
    recordCargoDelivery(job, nowMs);
    recordTraderSale(job, nowMs);
    return true;
  }

  function finalizeEstateTerminalJob(
    job,
    livingState,
    status,
    reason,
    nowMs,
  ) {
    if (!job) return false;
    const normalizedStatus = status === "lost" ? "lost" : "cancelled";
    const flight = getFlightByID(livingState, job.assignedFlightID);
    if (isActiveJob(job) || String(job.status || "") !== normalizedStatus) {
      completeJob(job, flight, normalizedStatus, nowMs, {
        reason: reason || "estate-terminal-receipt-reconciled",
        projectKey: job.estateDelivery && job.estateDelivery.projectKey,
        recovered: true,
      });
    } else if (flight && String(flight.freightJobID || "") === job.jobID) {
      flight.freightJobID = null;
      markLivingStateDirty(flight);
    }
    if (normalizedStatus === "lost" && !job.cargoLossAccountingAtMs) {
      runtimeState.metrics.jobsLost += 1;
      runtimeState.metrics.unitsLost += toPositiveInt(job.quantity, 0);
      recordCargoLoss(job, nowMs);
      recordTraderCargoLoss(job, nowMs);
    }
    job.failureReason = reason || job.failureReason || normalizedStatus;
    job.estateDeliveryError = null;
    job.estateCloseConfirmedAtMs = nowMs;
    return true;
  }

  async function processPendingDeliveries(livingState, stockMap, nowMs, workBudget = null) {
    // These are active durable return intents, bounded by the ordinary freight
    // job cap. Destination settlement and an origin return never share a token.
    for (const job of freightRecovery.returning(64)) {
      try {
        if (workBudget) await workBudget.checkpoint();
        if (job.status === "return_pending") { freightRecovery.returned(job); continue; }
        if (nowMs < job.returnRecovery.holdUntilMs) continue;
        const station = catalog.getStation(job.sourceStationID), good = catalog.getGood(job.typeID);
        const quantity = Object.values(job.carrierCargoByActorID).filter(row => row.status === "returned")
          .reduce((sum, row) => sum + row.items.reduce((n, item) => n + item.quantity, 0), 0);
        const result = await adjustStock({ adjustmentID: makeAdjustmentID(job.jobID, "capsuleer-return-origin"),
          station, good, deltaQuantity: quantity, reason: `capsuleer freight return ${job.jobID}`, stockMap, workBudget });
        if (result.success) freightRecovery.released(job, nowMs);
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightReturn", job, error, nowMs, reportFailure);
      }
    }
    const pending = await collectPendingSorted(
      runtimeState.jobs,
      (job) => !job.stationCollection && String(job && job.status || "") === "delivery_pending",
      (job) => job && job.arrivedAtMs,
      workBudget,
    );
    for (const job of pending) {
      try {
        const deliveredQuantity = job.carrierCargoByActorID ? freightRecovery.quantity(job) : toPositiveInt(job.quantity, 0);
        if (workBudget) await workBudget.checkpoint();
        if (job.estateDelivery) {
          job.deliveryAttempts = toPositiveInt(job.deliveryAttempts, 0) + 1;
          let settlement = null;
          try {
            const estateRuntime = getFamilyEstateProjectsRuntime();
            const arrived = estateRuntime.markFamilyEstateNpcDeliveryArrived(job.jobID, nowMs);
            if (!arrived.success) {
              throw new Error(arrived.errorMsg || "Estate arrival receipt failed");
            }
            settlement = estateRuntime.settleFamilyEstateNpcDelivery(job.jobID, nowMs);
          } catch (error) {
            settlement = { success: false, errorMsg: error.message };
          }
          if (!settlement || settlement.success !== true) {
            job.lastUpdatedAtMs = nowMs;
            job.estateDeliveryError = settlement && settlement.errorMsg || "ESTATE_DELIVERY_FAILED";
            continue;
          }
          finalizeEstateDeliveryJob(job, livingState, settlement, nowMs);
          continue;
        }
        const station = catalog.getStation(job.destinationStationID);
        const good = catalog.getGood(job.typeID);
        if (!station || !good) {
          job.status = "lost";
          job.failureReason = "catalog-entry-missing-at-delivery";
          runtimeState.metrics.jobsLost += 1;
          runtimeState.metrics.unitsLost += toPositiveInt(job.quantity, 0);
          recordCargoLoss(job, nowMs);
          recordTraderCargoLoss(job, nowMs);
          continue;
        }
        const destinationRow = getStockRow(stockMap, station.stationID, good.typeID);
        let saleUnitPrice = roundPrice(destinationRow.price || good.priceAnchor);
        let procurementQuantity = 0;
        if (job.procurementOrderID && !gates.isEnabled("livingEconomy.stationTrading", config)) {
          try {
            const getOrder = () => marketDaemonClient.call("GetOrder", {
              order_id: String(job.procurementOrderID),
            });
            const remoteOrder = workBudget && typeof workBudget.waitFor === "function"
              ? await workBudget.waitFor("market.GetOrder", getOrder)
              : await getOrder();
            const remaining = toPositiveInt(
              remoteOrder && remoteOrder.row && remoteOrder.row.vol_remaining,
              0,
            );
            procurementQuantity = Math.min(deliveredQuantity, remaining);
            if (procurementQuantity > 0 && String(remoteOrder && remoteOrder.state || "open") === "open") {
              const fillOrder = () => marketDaemonClient.call("FillOrder", {
                order_id: String(job.procurementOrderID),
                fill_quantity: procurementQuantity,
              });
              const fill = workBudget && typeof workBudget.waitFor === "function"
                ? await workBudget.waitFor("market.FillOrder", fillOrder)
                : await fillOrder();
              saleUnitPrice = roundPrice(fill && fill.price || job.procurementUnitPrice || saleUnitPrice);
              const settled = procurement.settleFill(runtimeState, {
                orderID: job.procurementOrderID,
                quantity: procurementQuantity,
                price: saleUnitPrice,
                sellerKind: "npc",
              }, nowMs);
              if (!settled.success) {
                throw new Error(settled.errorMsg || "NPC procurement settlement failed");
              }
              // Root fix (markets lane B): a trade-war premium bid filled by an NPC delivery settles its war-chest
              // hold too. The same once-per-identity rule as the market settlement; the job id and the filled lot
              // name the fill (a later partial fill of the same job is its own receipt).
              if (settled.order?.tradeWar) {
                require("../../../_secondary/factionMarkets/campaigns")
                  .forState(runtimeState, nowMs, markEconomyMetaDirty)
                  ?.noteFill(settled.order, `npc-delivery:${job.jobID}:${procurementQuantity}`, procurementQuantity, saleUnitPrice);
              }
            }
          } catch (error) {
            job.procurementError = error.message;
            procurementQuantity = 0;
          }
        }
        const result = await adjustStock({
          adjustmentID: makeAdjustmentID(job.jobID, "delivery"),
          station,
          good,
          deltaQuantity: deliveredQuantity,
          reason: `living freight delivery ${job.jobID}`,
          stockMap,
          workBudget,
        });
        job.deliveryAttempts = toPositiveInt(job.deliveryAttempts, 0) + 1;
        if (!result.success) {
          job.lastUpdatedAtMs = nowMs;
          continue;
        }
        job.deliveredQuantity = deliveredQuantity;
        job.saleUnitPrice = saleUnitPrice;
        job.procurementQuantity = procurementQuantity;
        job.saleValue = roundMoney(saleUnitPrice * deliveredQuantity);
        job.grossMargin = roundMoney(
          job.saleValue - Math.max(0, toFiniteNumber(job.purchaseValue, job.estimatedValue)),
        );
        job.marginPercent = toFiniteNumber(job.purchaseValue, 0) > 0
          ? Math.round((job.grossMargin / job.purchaseValue) * 10_000) / 100
          : 0;
        const flight = getFlightByID(livingState, job.assignedFlightID);
        completeJob(job, flight, "delivered", nowMs, {
          stationID: station.stationID,
          quantity: deliveredQuantity,
          typeID: job.typeID,
        });
        runtimeState.metrics.jobsDelivered += 1;
        runtimeState.metrics.unitsDelivered += deliveredQuantity;
        recordFreightDeliveryClass(job, nowMs);
        recordCargoDelivery(job, nowMs);
        recordTraderSale(job, nowMs);

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightSettlement", job, error, nowMs, reportFailure);
      }
    }
  }

  function getActiveJobCount() {
    return Object.values(runtimeState.jobs).filter(isActiveJob).length;
  }

  function buildPriorityProtectedStockByKey() {
    // Stock parked at a station that still owes units to a priority demand —
    // finished goods at the demand's home station or inputs at its chosen
    // producer — must not leave on authored-route fallback freight. The route
    // planner already protects these quantities (protectedDirectQuantity /
    // protectedProductionInputQuantity); this map gives findFreightCandidate
    // the same view.
    const protectedByKey = new Map();
    for (const row of listReplacementRequirements()) {
      const stationID = toPositiveInt(row && row.stationID, 0);
      const typeID = toPositiveInt(row && row.typeID, 0);
      const remaining = toPositiveInt(row && row.remainingQuantity, 0);
      if (!stationID || !typeID || remaining <= 0) continue;
      const key = `${stationID}:${typeID}`;
      protectedByKey.set(
        key,
        toPositiveInt(protectedByKey.get(key), 0) + remaining,
      );
    }
    return protectedByKey;
  }

  function findFreightCandidate(flight, stockMap, priorityProtectedByKey = null, profile = null) {
    const route = catalog.getRoute(flight.routeID);
    if (!route) {
      return null;
    }
    const logisticsProfile = profile || getFlightLogisticsProfile(flight);
    if (!routePlanner.routeSupportsProfile(route, logisticsProfile)) return null;
    const sourceStationID = getDockedStationID(flight);
    const sourceIndex = getEndpointIndex(route, sourceStationID);
    if (sourceIndex < 0) {
      return null;
    }
    const destinationStationID = route.endpointStationIDs[sourceIndex === 0 ? 1 : 0];
    const sourceStation = catalog.getStation(sourceStationID);
    const destinationStation = catalog.getStation(destinationStationID);
    if (!sourceStation || !destinationStation) {
      return null;
    }

    const candidates = [];
    for (const good of catalog.GOODS) {
      const destinationTarget = catalog.getTargetQuantity(destinationStation, good);
      if (destinationTarget <= 0) {
        continue;
      }
      const sourceTarget = catalog.getTargetQuantity(sourceStation, good);
      const sourceProducerCeiling = catalog.getProducerCeiling(sourceStation, good);
      const sourceQuantity = toPositiveInt(
        getStockRow(stockMap, sourceStationID, good.typeID).quantity,
        0,
      );
      const destinationQuantity = toPositiveInt(
        getStockRow(stockMap, destinationStationID, good.typeID).quantity,
        0,
      );
      const reorderPoint = Math.max(1, Math.round(destinationTarget * 0.65));
      if (destinationQuantity >= reorderPoint) {
        continue;
      }
      const sourceReserve = sourceProducerCeiling > 0
        ? Math.round(Math.max(sourceTarget, good.shipmentQuantity) * 0.75)
        : Math.round(sourceTarget * (sourceStation.archetype === "regional_hub" ? 0.35 : 0.5));
      const protectedPriorityQuantity = priorityProtectedByKey
        ? toPositiveInt(
            priorityProtectedByKey.get(`${sourceStationID}:${good.typeID}`),
            0,
          )
        : 0;
      const available = Math.max(
        0,
        sourceQuantity - sourceReserve - protectedPriorityQuantity,
      );
      const needed = Math.max(0, destinationTarget - destinationQuantity);
      const sourceRow = getStockRow(stockMap, sourceStationID, good.typeID);
      const sourceUnitPrice = roundPrice(sourceRow.price || good.priceAnchor);
      const requestedShipment = Math.max(
        1,
        Math.floor(good.shipmentQuantity * logisticsProfile.shipmentMultiplier),
      );
      // Per good, not per ship: an ore hold counts towards ore and towards
      // nothing else. And per hold rather than per total, because a unit cannot
      // straddle two of them.
      const capacityM3 = getCapacityForGoodM3(logisticsProfile, good);
      const maximumByVolume = getMaximumUnitsForGood(logisticsProfile, good);
      const maximumByValue = Math.max(
        0,
        Math.floor(logisticsProfile.maximumCargoValueISK / Math.max(0.01, sourceUnitPrice)),
      );
      const quantity = Math.max(
        0,
        Math.min(requestedShipment, available, needed, maximumByVolume, maximumByValue),
      );
      if (quantity <= 0) {
        continue;
      }
      const cargoVolume = quantity * toFiniteNumber(good.volume, 1);
      if (cargoVolume > capacityM3) {
        continue;
      }
      const shortageRatio = needed / Math.max(1, destinationTarget);
      const surplusRatio = available / Math.max(1, good.shipmentQuantity);
      // The hold this rides in, and how many runs the destination's whole
      // shortfall would take on this hull. The trip count is recorded rather than
      // acted on: one run still carries one good, and knowing it is three trips is
      // the first thing anything deciding otherwise would need.
      const manifest = planShipmentManifest(logisticsProfile, good, needed);
      candidates.push({
        good,
        sourceStation,
        destinationStation,
        quantity,
        cargoVolume,
        logisticsProfile,
        capacityM3,
        manifestHold: manifest.hold,
        outstandingTrips: manifest.tripCount,
        routeClass: String(route.routeClass || "feeder"),
        riskBand: String(route.riskBand || "highsec"),
        sourceHubTier: String(sourceStation.hubTier || "local"),
        destinationHubTier: String(destinationStation.hubTier || "local"),
        capacityUtilization: cargoVolume / capacityM3,
        score:
          (shortageRatio * 100) +
          Math.min(25, surplusRatio) +
          Math.min(20, (cargoVolume / capacityM3) * 20),
      });
    }
    return candidates.sort((left, right) => right.score - left.score)[0] || null;
  }

  function allocateJobID() {
    const number = Math.max(1, toPositiveInt(runtimeState.nextJobNumber, 1));
    runtimeState.nextJobNumber = number + 1;
    return `LEF-${String(number).padStart(6, "0")}-${crypto.randomUUID().slice(0, 8)}`;
  }

  async function reserveJob(livingState, flight, candidate, stockMap, nowMs, workBudget = null) {
    // b28 solo split: a row whose save is not durable yet takes no job (another store would name it).
    if (flight?.soloSplitHeld) return false;
    const carriers = freightCarriers.cargoActorIDs(flight, livingState);
    if (carriers.length === 0) return false;
    const bayPlan = require("../../../_secondary/freightBayPlan").createFreightBayPlan(fittedShipProfile);
    const cargoBaysByHull = candidate.cargoBaysByHull || (candidate.logisticsProfile.fittedProfile
      ? bayPlan.byHull(candidate.logisticsProfile, candidate.good, candidate.quantity,
        Math.max(1, Math.ceil(candidate.quantity / bayPlan.maximumUnits(candidate.logisticsProfile, candidate.good)))) : null);
    const jobID = allocateJobID();
    const sourceRow = getStockRow(
      stockMap,
      candidate.sourceStation.stationID,
      candidate.good.typeID,
    );
    const purchaseUnitPrice = roundPrice(sourceRow.price || candidate.good.priceAnchor);
    const job = {
      jobID,
      kind: candidate.estateDelivery ? "estate_delivery" : "station_freight",
      cargoActorIDs: carriers,
      status: "reserving",
      routeID: flight.routeID,
      assignedFlightID: flight.flightID,
      sourceStationID: candidate.sourceStation.stationID,
      destinationStationID: candidate.destinationStation.stationID,
      typeID: candidate.good.typeID,
      typeName: candidate.good.name,
      quantity: candidate.quantity,
      cargoVolume: candidate.cargoVolume,
      ...(cargoBaysByHull ? { cargoBaysByHull } : {}),
      logisticsClass: candidate.logisticsProfile.logisticsClass,
      // The capacity this job was actually sized against, which for a shipment
      // riding a special hold is larger than the ship's general capacity.
      cargoCapacityM3: toFiniteNumber(
        candidate.capacityM3,
        candidate.logisticsProfile.capacityM3,
      ),
      capacityUtilization: candidate.capacityUtilization,
      maximumCargoValueISK: candidate.logisticsProfile.maximumCargoValueISK,
      routeClass: candidate.routeClass,
      riskBand: candidate.riskBand,
      jumps: toPositiveInt(candidate.jumps, 0),
      estimatedTravelMinutes: toFiniteNumber(candidate.travelMinutes, 0),
      dynamicRoute: Boolean(candidate.routeSpec && candidate.routeSpec.dynamic),
      routeSpec: candidate.routeSpec
        ? JSON.parse(JSON.stringify(candidate.routeSpec))
        : null,
      destinationName: String(candidate.destinationStation.name || ""),
      estateDelivery: candidate.estateDelivery
        ? {
            ...candidate.estateDelivery,
            reservationID: jobID,
          }
        : null,
      procurementOrderID: candidate.procurementOrder
        ? String(candidate.procurementOrder.orderID || "")
        : null,
      procurementUnitPrice: candidate.procurementOrder
        ? roundPrice(candidate.procurementOrder.price)
        : 0,
      priorityDemandUnits: toPositiveInt(candidate.priorityDemandUnits, 0),
      priorityDemandKinds: Array.isArray(candidate.priorityDemandKinds)
        ? [...candidate.priorityDemandKinds]
        : [],
      priorityDemandClasses: getPriorityDemandClasses(candidate),
      priorityDemandUnitsByClass:
        candidate.priorityDemandUnitsByClass &&
        typeof candidate.priorityDemandUnitsByClass === "object"
          ? { ...candidate.priorityDemandUnitsByClass }
          : {},
      replacementPriorityUnits: getReplacementPriorityUnits(candidate),
      priorityItemKinds: Array.isArray(candidate.priorityItemKinds)
        ? [...candidate.priorityItemKinds]
        : [],
      oldestPriorityDemandAtMs: toPositiveInt(
        candidate.oldestPriorityDemandAtMs,
        0,
      ),
      sourceHubTier: candidate.sourceHubTier,
      destinationHubTier: candidate.destinationHubTier,
      unitPriceAnchor: candidate.good.priceAnchor,
      estimatedValue: roundPrice(candidate.good.priceAnchor * candidate.quantity),
      purchaseUnitPrice,
      purchaseValue: roundMoney(purchaseUnitPrice * candidate.quantity),
      sourceQuantityBefore: toPositiveInt(sourceRow.quantity, 0),
      createdAtMs: nowMs,
      lastUpdatedAtMs: nowMs,
      reservationAttempts: 0,
      sourceReservationStatus: "pending",
      deliveryAttempts: 0,
    };
    runtimeState.jobs[jobID] = job;
    freightRecovery.freeze(job, flight, livingState.actors, Math.min(carriers.length,
      Math.max(1, Math.ceil(job.cargoVolume / (Math.max(1, job.cargoCapacityM3) * 0.9)))));
    flight.freightJobID = jobID;
    markLivingStateDirty(flight);
    addEvent("job_created", job, {
      sourceStationID: job.sourceStationID,
      destinationStationID: job.destinationStationID,
    }, nowMs);
    markEconomyDirty("jobs", job);
    if (!persistState(nowMs, { durable: Boolean(job.estateDelivery), caller: "economy.estate-438" })) {
      completeJob(job, flight, "cancelled", nowMs, { reason: "job-persistence-failed" });
      runtimeState.metrics.jobsCancelled += 1;
      return false;
    }

    if (job.estateDelivery) {
      const reservation = getFamilyEstateProjectsRuntime().reserveFamilyEstateNpcDelivery({
        reservationID: job.jobID,
        jobID: job.jobID,
        projectKey: job.estateDelivery.projectKey,
        typeID: job.typeID,
        quantity: job.quantity,
        sourceStationID: job.sourceStationID,
        destinationStructureID: job.destinationStationID,
        assignedFlightID: job.assignedFlightID,
        goodsISK: job.purchaseValue,
      }, nowMs);
      if (!reservation.success) {
        job.estateDeliveryError = reservation.errorMsg || "ESTATE_RESERVATION_FAILED";
        if (reservation.uncertain === true) {
          markEconomyDirty("jobs", job);
          // b31 P2a: bounded (shared tick budget). The result is not needed: the job is dirty and the next pass
          // retries the SAME reservationID; a pending fence is routine, a real failure is reported inside.
          persistState(nowMs, { durable: true, boundedWait: true, caller: "economy.estate-reservation" });
          return false;
        }
        completeJob(job, flight, "cancelled", nowMs, {
          reason: "estate-reservation-failed",
        });
        closeEstateDeliveryForJob(job, "cancelled", "estate-reservation-failed", nowMs);
        runtimeState.metrics.jobsCancelled += 1;
        markEconomyDirty("jobs", job);
        // b31 P2a (R18 M2.3): label only, keeps the 5 s fence. closeEstateDeliveryForJob wrote the estate table and
        // completeJob released the flight BEFORE this economy row is durable (cross-table window), and replay of a
        // pending close is not proven idempotent; a rare path with little to win, so it is not bounded.
        persistState(nowMs, { durable: true, caller: "economy.estate-cancel" });
        return false;
      }
      job.estateReservationConfirmedAtMs = nowMs;
    }

    const result = await adjustStock({
      adjustmentID: makeAdjustmentID(job.jobID, "reserve"),
      station: candidate.sourceStation,
      good: candidate.good,
      deltaQuantity: -candidate.quantity,
      reason: `living freight reservation ${job.jobID}`,
      stockMap,
      workBudget,
    });
    job.reservationAttempts += 1;
    if (!result.success) {
      if (result.retryable === false) {
        completeJob(job, flight, "cancelled", nowMs, { reason: "reservation-failed" });
        closeEstateDeliveryForJob(job, "cancelled", "source-stock-reservation-failed", nowMs);
        runtimeState.metrics.jobsCancelled += 1;
      }
      markEconomyDirty("jobs", job);
      persistState(nowMs);
      return false;
    }

    job.sourceReservationStatus = "applied";
    job.status = "in_transit";
    job.reservedAtMs = nowMs;
    job.lastUpdatedAtMs = nowMs;
    flight.nextTransitionAtMs = Math.min(
      toFiniteNumber(flight.nextTransitionAtMs, nowMs + 5_000),
      nowMs + 5_000,
    );
    runtimeState.metrics.jobsCreated += 1;
    runtimeState.metrics.unitsReserved += candidate.quantity;
    recordFreightAssignmentClass(job, nowMs);
    recordCargoReservation(job, nowMs);
    recordTraderPurchase(job, nowMs);
    addEvent("cargo_reserved", job, {
      quantity: job.quantity,
      typeID: job.typeID,
    }, nowMs);
    markEconomyDirty("jobs", job);
    markLivingStateDirty(flight);
    persistState(nowMs);
    return true;
  }

  const waitWork = require("../../../_secondary/haulerWaitWork");
  const releaseMarketWait = waitWork.createMarketWaitRelease({ job: getFlightJob,
    checkpoint: (job, nowMs) => {
      markEconomyDirty("jobs", job);
      // Resumable: the release replays its idempotent receipt before any new work (b24 bounded wait).
      checkpointOrThrow(nowMs, { durable: true, boundedWait: true, caller: "economy.home-work" }, "HOME_WORK_CHECKPOINT_FAILED");
    },
    refund: (job, stockMap, workBudget) => adjustStock({
      adjustmentID: makeAdjustmentID(job.jobID, "reservation-refund"),
      station: catalog.getStation(job.sourceStationID), good: catalog.getGood(job.typeID),
      deltaQuantity: toPositiveInt(job.quantity, 0), reason: `living freight home work refund ${job.jobID}`,
      stockMap, workBudget,
    }),
    complete: (job, flight, nowMs) => {
      if (job.purchaseAccountingAtMs && !job.homeWorkPurchaseRefundAtMs) {
        runtimeState.metrics.traderSpend = roundMoney(Math.max(0,
          toFiniteNumber(runtimeState.metrics.traderSpend, 0) - toFiniteNumber(job.purchaseValue, 0)));
        job.homeWorkPurchaseRefundAtMs = nowMs;
      }
      completeJob(job, flight, "cancelled", nowMs, { reason: "home-work-available" });
      runtimeState.metrics.jobsCancelled += 1;
    },
    closePickup: (flight, nowMs) => closeFreightReposition(flight, "abandoned", "home-work-available", nowMs),
    mark: markLivingStateDirty,
  });

  async function recoverReservingJobs(livingState, stockMap, nowMs, workBudget = null) {
    const jobs = Object.values(runtimeState.jobs).filter((job) => !job.stationCollection && !job.factionLogistics &&
      (job.status === "reserving" || job.homeWorkReleaseAtMs && job.status === "in_transit"));
    for (const job of jobs) {
      try {
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
        const flight = getFlightByID(livingState, job.assignedFlightID);
        if (job.homeWorkReleaseAtMs) {
          await releaseMarketWait(flight, nowMs, stockMap, workBudget, job); continue;
        }
        const station = catalog.getStation(job.sourceStationID);
        const good = catalog.getGood(job.typeID);
        if (!station || !good) {
          job.reservationRecoveryError = "SOURCE_CATALOG_ENTRY_MISSING";
          continue;
        }
        const sourceRow = getStockRow(stockMap, station.stationID, good.typeID);
        if (toFiniteNumber(job.purchaseValue, 0) <= 0) {
          job.purchaseUnitPrice = roundPrice(sourceRow.price || good.priceAnchor);
          job.purchaseValue = roundMoney(
            job.purchaseUnitPrice * toPositiveInt(job.quantity, 0),
          );
          job.sourceQuantityBefore = toPositiveInt(sourceRow.quantity, 0);
        }
        if (job.estateDelivery) {
          const reservation = getFamilyEstateProjectsRuntime().reserveFamilyEstateNpcDelivery({
            reservationID: job.jobID,
            jobID: job.jobID,
            projectKey: job.estateDelivery.projectKey,
            typeID: job.typeID,
            quantity: job.quantity,
            sourceStationID: job.sourceStationID,
            destinationStructureID: job.destinationStationID,
            assignedFlightID: job.assignedFlightID,
            goodsISK: job.purchaseValue,
          }, nowMs);
          if (!reservation.success) {
            job.estateDeliveryError = reservation.errorMsg ||
              "ESTATE_RESERVATION_RECOVERY_FAILED";
            if (reservation.uncertain !== true) {
              completeJob(job, flight, "cancelled", nowMs, {
                reason: "estate-reservation-recovery-failed",
              });
              closeEstateDeliveryForJob(
                job,
                "cancelled",
                "estate-reservation-recovery-failed",
                nowMs,
              );
              runtimeState.metrics.jobsCancelled += 1;
            }
            continue;
          }
          job.estateReservationConfirmedAtMs = nowMs;
        }
        const carriers = freightCarriers.cargoActorIDs(flight, livingState);
        if (!flight || (job.kind !== "outpost_freight" && carriers.length === 0)) {
          const ensuredReserve = await adjustStock({
            adjustmentID: makeAdjustmentID(job.jobID, "reserve"),
            station,
            good,
            deltaQuantity: -toPositiveInt(job.quantity, 0),
            reason: `living freight orphan reserve reconciliation ${job.jobID}`,
            stockMap,
            workBudget,
          });
          if (!ensuredReserve.success) {
            job.reservationRecoveryError = "ORPHAN_RESERVE_RECONCILIATION_FAILED";
            if (ensuredReserve.retryable === false) {
              job.sourceReservationStatus = "not_applied";
              const close = closeEstateDeliveryForJob(
                job,
                "cancelled",
                "orphan-source-stock-unavailable",
                nowMs,
              );
              if (close.success) {
                completeJob(job, flight, "cancelled", nowMs, {
                  reason: "orphan-source-stock-unavailable",
                });
                runtimeState.metrics.jobsCancelled += 1;
              }
            }
            continue;
          }
          job.sourceReservationStatus = "applied";
          const refunded = await adjustStock({
            adjustmentID: makeAdjustmentID(job.jobID, "reservation-refund"),
            station,
            good,
            deltaQuantity: toPositiveInt(job.quantity, 0),
            reason: `living freight orphan refund ${job.jobID}`,
            stockMap,
            workBudget,
          });
          if (!refunded.success) {
            job.sourceReservationStatus = "refund_pending";
            job.reservationRecoveryError = "ORPHAN_REFUND_FAILED";
            continue;
          }
          job.sourceReservationStatus = "refunded";
          const close = closeEstateDeliveryForJob(
            job,
            "cancelled",
            "orphan-reservation",
            nowMs,
          );
          if (!close.success) continue;
          completeJob(job, flight, "cancelled", nowMs, { reason: "orphan-reservation" });
          runtimeState.metrics.jobsCancelled += 1;
          continue;
        }
        if (
          job.routeSpec &&
          (
            String(flight.routeID || "") !== String(job.routeSpec.routeID || "") ||
            !flight.dynamicRouteSpec
          )
        ) {
          const assigned = worldPort.assignFreightRoute(
            flight,
            job.routeSpec,
            nowMs,
            { preserveProgress: true },
          );
          if (!assigned) {
            job.routeRecoveryError = "ESTATE_ROUTE_RECOVERY_DEFERRED";
            continue;
          }
          job.routeRecoveryError = null;
        }
        if (job.kind !== "outpost_freight") job.cargoActorIDs = carriers;
        flight.freightJobID = job.jobID;
        const result = await adjustStock({
          adjustmentID: makeAdjustmentID(job.jobID, "reserve"),
          station,
          good,
          deltaQuantity: -toPositiveInt(job.quantity, 0),
          reason: `living freight reservation recovery ${job.jobID}`,
          stockMap,
          workBudget,
        });
        job.reservationAttempts = toPositiveInt(job.reservationAttempts, 0) + 1;
        if (result.success) {
          job.sourceReservationStatus = "applied";
          job.status = "in_transit";
          job.reservedAtMs = nowMs;
          job.lastUpdatedAtMs = nowMs;
          runtimeState.metrics.jobsCreated += 1;
          runtimeState.metrics.unitsReserved += toPositiveInt(job.quantity, 0);
          recordFreightAssignmentClass(job, nowMs);
          recordCargoReservation(job, nowMs);
          recordTraderPurchase(job, nowMs);
          flight.nextTransitionAtMs = Math.min(
            toFiniteNumber(flight.nextTransitionAtMs, nowMs + 5_000),
            nowMs + 5_000,
          );
          markLivingStateDirty(flight);
        } else if (result.retryable === false) {
          completeJob(job, flight, "cancelled", nowMs, { reason: "reservation-recovery-failed" });
          closeEstateDeliveryForJob(
            job,
            "cancelled",
            "source-stock-reservation-recovery-failed",
            nowMs,
          );
          runtimeState.metrics.jobsCancelled += 1;
        }

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "reservationRecovery", job, error, nowMs, reportFailure);
      }
    }
  }

  async function getRegionalOpportunities(stockMap, nowMs, workBudget) {
    if (!on("livingEconomy.regionalRouting")) return [];
    if (
      routePlanningRuntime.lastBuiltAtMs > 0 &&
      nowMs - routePlanningRuntime.lastBuiltAtMs < getRoutePlanningIntervalMs()
    ) {
      return routePlanningRuntime.opportunities;
    }
    const startedAtMs = performance.now();
    const regionalOpportunities = await routePlanner.buildRegionalOpportunities(
      stockMap,
      getStockRow,
      procurement.listOpenOrders(runtimeState),
      require(path.join(__dirname, "livingFactionPlanning")).physicalRequirements(listReplacementRequirements()),
      { workBudget },
    );
    let estateOpportunities = [];
    if (on("familyEstate.logistics")) {
      try {
        estateOpportunities = await getFamilyEstateProjectsRuntime()
          .buildFamilyEstateFreightOpportunities(
            stockMap,
            getStockRow,
            nowMs,
            { workBudget },
          );
      } catch (error) {
        reportFailure("estateFreightPlanning", "stage", error);
      }
    }
    routePlanningRuntime.opportunities = [
      ...estateOpportunities,
      ...regionalOpportunities,
    ].sort((left, right) => toFiniteNumber(right.score, 0) - toFiniteNumber(left.score, 0));
    routePlanningRuntime.lastBuiltAtMs = nowMs;
    routePlanningRuntime.lastDurationMs = Math.max(0, performance.now() - startedAtMs);
    routePlanningRuntime.maximumDurationMs = Math.max(
      routePlanningRuntime.maximumDurationMs,
      routePlanningRuntime.lastDurationMs,
    );
    routePlanningRuntime.builds += 1;
    return routePlanningRuntime.opportunities;
  }

  async function createJobs(livingState, stockMap, nowMs, workBudget, earlierAssignments = 0) {
    const jobAllowance = Math.max(0, getMaxJobsPerPulse() - earlierAssignments);
    const maximumActiveJobs = getMaxActiveJobs();
    let remainingCapacity = Math.max(0, maximumActiveJobs - getActiveJobCount());
    let jobsThisPulse = 0;
    routePlanningRuntime.repositionsAssignedLastPulse = 0;
    const freightFlights = getFlights(livingState);
    if (remainingCapacity <= 0 && !freightFlights.some(f => f.shipmentEscort && !f.shipmentEscort.departed)) return;
    const regionalOpportunities = await getRegionalOpportunities(stockMap, nowMs, workBudget);
    const homeOnly = new Set();
    if (jobAllowance > 0) for (const flight of freightFlights) {
      if (!flight.shipmentEscort || flight.retirementOperationID) continue;
      try {
        const stationID = getDockedStationID(flight);
        const space = require("./livingTerritorialPopulation").freightScope(livingState);
        const domestic = route => space.domestic(flight, route);
        if (!waitWork.unstartedHomeWait(flight, stationID, domestic)) continue;
        const profile = { ...getMarketFreightProfile(flight, livingState), allowsDomesticRoute: domestic };
        if (waitWork.homeWork({ flight, stationID, rows: regionalOpportunities, profile, planner: routePlanner, domestic }) &&
            await releaseMarketWait(flight, nowMs, stockMap, workBudget)) homeOnly.add(flight.flightID);
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightWaitRelease", flight, error, nowMs, reportFailure);
      }
    }
    remainingCapacity = Math.max(0, maximumActiveJobs - getActiveJobCount());
    if (remainingCapacity <= 0) return;
    const idleFlights = freightFlights
      .filter((flight) => {
        const family = String(flight.family || "");
        return (
          (family === "hauler" || family === "convoy") &&
          freightCarriers.cargoActorIDs(flight, livingState).length > 0 &&
          !flight.retirementOperationID &&
          String(flight.phase || "") === "docked" &&
          !String(flight.freightJobID || "").trim() && (!flight.shipmentEscort ||
            require("../../../_secondary/shipmentEscort").awaitingPickup(flight, getDockedStationID(flight))) &&
          (flight.dynamicRouteSpec || catalog.getRoute(flight.routeID))
        );
      })
      .sort((left, right) => String(left.flightID).localeCompare(String(right.flightID)));

    const opportunitiesBySource = new Map();
    for (const opportunity of regionalOpportunities) {
      const sourceStationID = toPositiveInt(
        opportunity && opportunity.sourceStation &&
          opportunity.sourceStation.stationID,
        0,
      );
      if (!sourceStationID) continue;
      if (!opportunitiesBySource.has(sourceStationID)) {
        opportunitiesBySource.set(sourceStationID, []);
      }
      opportunitiesBySource.get(sourceStationID).push(opportunity);
    }

    const availableFlights = [];
    for (const flight of idleFlights) {
      try {
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
        const sourceStationID = getDockedStationID(flight);
        const reposition = getFreightReposition(flight);
        if (reposition) {
          if (
            Number(reposition.targetStationID) === Number(sourceStationID)
          ) {
            settleFreightRepositionAtStation(flight, sourceStationID, nowMs);
          } else {
            // The existing flight scheduler owns this empty trip. Do not replace
            // its route or reserve cargo while it is still at the departure dock.
            continue;
          }
        }
        availableFlights.push(flight);

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightPlanning", flight, error, nowMs, reportFailure);
      }
    }

    const replacementOpportunities = regionalOpportunities.filter(
      (opportunity) => isReplacementPriority(opportunity),
    );
    const replacementDemandWaiting = replacementOpportunities.length > 0;
    let priorityProtectedByKey = null;
    const getPriorityProtectedByKey = () => {
      if (!priorityProtectedByKey) {
        priorityProtectedByKey = buildPriorityProtectedStockByKey();
      }
      return priorityProtectedByKey;
    };
    const replacementShare = getReplacementFreightShare();
    const activeJobs = Object.values(runtimeState.jobs || {}).filter(isActiveJob);
    let activeReplacementJobs = activeJobs.filter(isReplacementPriority).length;
    let activeGeneralJobs = activeJobs.length - activeReplacementJobs;
    const maximumGeneralActiveJobs = replacementDemandWaiting
      ? Math.max(0, maximumActiveJobs - Math.ceil(maximumActiveJobs * replacementShare))
      : maximumActiveJobs;
    const assignedFlightIDs = new Set();

    const applyReservedQuantity = async (candidate) => {
      const replacementUnits = getReplacementPriorityUnits(candidate);
      if (candidate.sourceAvailable !== undefined) {
        candidate.sourceAvailable = Math.max(
          0,
          candidate.sourceAvailable - candidate.quantity,
        );
      }
      if (candidate.destinationNeeded !== undefined) {
        candidate.destinationNeeded = Math.max(
          0,
          candidate.destinationNeeded - candidate.quantity,
        );
      }
      for (const opportunity of regionalOpportunities) {
        const sameType =
          Number(opportunity.good.typeID) === Number(candidate.good.typeID);
        if (
          sameType &&
          Number(opportunity.sourceStation.stationID) ===
            Number(candidate.sourceStation.stationID)
        ) {
          opportunity.sourceAvailable = Math.max(
            0,
            opportunity.sourceAvailable - candidate.quantity,
          );
        }
        if (
          sameType &&
          Number(opportunity.destinationStation.stationID) ===
            Number(candidate.destinationStation.stationID)
        ) {
          opportunity.destinationNeeded = Math.max(
            0,
            opportunity.destinationNeeded - candidate.quantity,
          );
          if (replacementUnits > 0) {
            opportunity.priorityDemandUnits = Math.max(
              0,
              toPositiveInt(opportunity.priorityDemandUnits, 0) -
                replacementUnits,
            );
            if (
              opportunity.priorityDemandUnitsByClass &&
              typeof opportunity.priorityDemandUnitsByClass === "object"
            ) {
              opportunity.priorityDemandUnitsByClass.replacement = Math.max(
                0,
                toPositiveInt(
                  opportunity.priorityDemandUnitsByClass.replacement,
                  0,
                ) - replacementUnits,
              );
            }
          }
        }
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
      }
    };

    const tryReserveForFlight = async (
      flight,
      replacementOnly,
      allowAuthoredFallback,
    ) => {
      // An uncertain reservation still owns its carrier until replay resolves it.
      if (String(flight.freightJobID || "").trim() || flight.shipmentEscort &&
          !require("../../../_secondary/shipmentEscort").awaitingPickup(flight, getDockedStationID(flight))) return false;
      const sourceStationID = getDockedStationID(flight);
      const sourceOpportunities =
        opportunitiesBySource.get(Number(sourceStationID)) || [];
      let filteredOpportunities = sourceOpportunities.filter(
        (opportunity) =>
          isReplacementPriority(opportunity) === replacementOnly &&
          require("../../../_secondary/shipmentEscort").pickupOffer(flight, opportunity),
      );
      const domesticSpace = require("./livingTerritorialPopulation").freightScope(livingState);
      const freightProfile = { ...getMarketFreightProfile(flight, livingState),
        allowsDomesticRoute: spec => domesticSpace.domestic(flight, spec) };
      if (homeOnly.has(flight.flightID)) filteredOpportunities = waitWork.homeOffers(filteredOpportunities,
        route => domesticSpace.domestic(flight, route));
      let candidate = routePlanner.chooseForFlight(
        flight,
        sourceStationID,
        filteredOpportunities,
        freightProfile,
      );
      if (candidate) {
        const assigned = worldPort.assignFreightRoute(
          flight,
          candidate.routeSpec,
          nowMs,
        );
        if (!assigned) {
          candidate = null;
        } else {
          runtimeState.metrics.dynamicRoutesAssigned += 1;
        }
      }
      if (!candidate && allowAuthoredFallback && !homeOnly.has(flight.flightID)) {
        candidate = findFreightCandidate(
          flight,
          stockMap,
          getPriorityProtectedByKey(),
          freightProfile,
        );
      }
      if (!candidate) return false;
      if (
        replacementOnly !== isReplacementPriority(candidate) ||
        !await reserveJob(
          livingState,
          flight,
          candidate,
          stockMap,
          nowMs,
          workBudget,
        )
      ) {
        return false;
      }
      await applyReservedQuantity(candidate);
      assignedFlightIDs.add(String(flight.flightID));
      remainingCapacity -= 1;
      jobsThisPulse += 1;
      if (replacementOnly) {
        activeReplacementJobs += 1;
      } else {
        activeGeneralJobs += 1;
      }
      return true;
    };

    const runFreightPass = async (replacementOnly, targetAssignments) => {
      let assigned = 0;
      if (targetAssignments <= 0) return assigned;
      for (const flight of availableFlights) {
        try {
          if (
            assigned >= targetAssignments ||
            remainingCapacity <= 0 ||
            jobsThisPulse >= jobAllowance
          ) {
            break;
          }
          if (assignedFlightIDs.has(String(flight.flightID))) continue;
          if (
            !replacementOnly &&
            replacementDemandWaiting &&
            activeGeneralJobs >= maximumGeneralActiveJobs
          ) {
            break;
          }
          if (workBudget && typeof workBudget.checkpoint === "function") {
            await workBudget.checkpoint();
          }
          if (await tryReserveForFlight(
            flight,
            replacementOnly,
            !replacementOnly,
          )) {
            assigned += 1;
          }
        } catch (error) {
          require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightPlanning", flight, error, nowMs, reportFailure);
        }
      }
      return assigned;
    };

    const maximumNewJobs = Math.min(
      remainingCapacity,
      jobAllowance,
      availableFlights.length,
    );
    const replacementTarget = replacementDemandWaiting
      ? Math.min(
          maximumNewJobs,
          Math.ceil(maximumNewJobs * replacementShare),
        )
      : 0;
    const generalTarget = maximumNewJobs - replacementTarget;
    await runFreightPass(true, replacementTarget);
    await runFreightPass(false, generalTarget);
    await runFreightPass(true, maximumNewJobs - jobsThisPulse);
    await runFreightPass(false, maximumNewJobs - jobsThisPulse);

    // Cap-saturation observability (W1): record pulses where the per-pulse
    // freight reservation budget was exhausted — the signal that tells the next
    // tuning round WHICH cap binds instead of guessing.
    if (jobsThisPulse >= jobAllowance) {
      runtimeState.metrics.freightJobCapSaturatedPulses =
        toPositiveInt(runtimeState.metrics.freightJobCapSaturatedPulses, 0) + 1;
    }

    const unassignedFlights = availableFlights.filter(
      (flight) => !assignedFlightIDs.has(String(flight.flightID)),
    );
    for (const flight of unassignedFlights) {
      const trip = flight.shipmentEscort;
      if (trip?.pickupStationID && !trip.factionLogistics &&
          require("../../../_secondary/shipmentEscort").awaitingPickup(flight, getDockedStationID(flight))) {
        trip.pickupFinished = true; markLivingStateDirty(flight);
      }
    }


    // Repositioning has its own pulse allowance. A busy freight-reservation
    // pulse must not suppress empty haulers that are needed at replacement
    // factories or stock sources.
    if (
      remainingCapacity <= 0 ||
      getMaxActiveRepositions() <= 0 ||
      getMaxRepositionsPerPulse() <= 0
    ) {
      return;
    }

    // Empty relocation is a second pass: all docked haulers first get a chance
    // to carry cargo where they already are. A relocation creates no freight
    // job and touches no market stock; the source is revalidated after arrival.
    const activeRepositions = getActiveFreightRepositions(livingState);
    const softCapacity = Math.max(
      0,
      getMaxActiveJobs() - getActiveJobCount() - activeRepositions.length,
    );
    const maximumRepositionSlots = Math.min(
      getMaxRepositionsPerPulse(),
      Math.max(0, getMaxActiveRepositions() - activeRepositions.length),
      softCapacity,
    );
    if (maximumRepositionSlots <= 0) return;
    const sourceCounts = new Map();
    for (const { marker } of activeRepositions) {
      try {
        const targetStationID = toPositiveInt(marker.targetStationID, 0);
        if (!targetStationID) continue;
        sourceCounts.set(
          targetStationID,
          toPositiveInt(sourceCounts.get(targetStationID), 0) + 1,
        );
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightReposition", marker, error, nowMs, reportFailure);
      }
    }

    let activeReplacementRepositions = activeRepositions.filter(
      ({ marker }) => marker.replacementPriority === true,
    ).length;
    let activeGeneralRepositions =
      activeRepositions.length - activeReplacementRepositions;
    const maximumGeneralActiveRepositions = replacementDemandWaiting
      ? Math.max(
          0,
          getMaxActiveRepositions() -
            Math.ceil(getMaxActiveRepositions() * replacementShare),
        )
      : getMaxActiveRepositions();
    const repositionedFlightIDs = new Set();
    let repositionsThisPulse = 0;

    const runRepositionPass = async (replacementOnly, targetAssignments) => {
      let assigned = 0;
      const opportunities = regionalOpportunities.filter(
        (opportunity) => isReplacementPriority(opportunity) === replacementOnly,
      );
      if (targetAssignments <= 0 || opportunities.length <= 0) return assigned;
      for (const flight of unassignedFlights) {
        try {
          if (
            assigned >= targetAssignments ||
            repositionsThisPulse >= maximumRepositionSlots
          ) {
            break;
          }
          if (
            assignedFlightIDs.has(String(flight.flightID)) ||
            repositionedFlightIDs.has(String(flight.flightID)) || flight.shipmentEscort ||
            toFiniteNumber(flight.freightRepositionCooldownUntilMs, 0) > nowMs
          ) {
            continue;
          }
          if (
            !replacementOnly &&
            replacementDemandWaiting &&
            activeGeneralRepositions >= maximumGeneralActiveRepositions
          ) {
            break;
          }
          if (workBudget && typeof workBudget.checkpoint === "function") {
            await workBudget.checkpoint();
          }
          const sourceStationID = getDockedStationID(flight);
          const domesticSpace = require("./livingTerritorialPopulation").freightScope(livingState);
          const candidate = routePlanner.chooseRepositionForFlight(
            flight,
            sourceStationID,
            homeOnly.has(flight.flightID) ? waitWork.homeOffers(opportunities, route => domesticSpace.domestic(flight, route)) : opportunities,
            { ...getFlightLogisticsProfile(flight), allowsDomesticRoute: spec => domesticSpace.domestic(flight, spec) },
            {
              sourceCounts,
              maximumAtSource: replacementOnly
                ? getReplacementRepositionMaxPerSource()
                : FREIGHT_REPOSITION_MAX_PER_SOURCE,
              maximumOpportunities: replacementOnly
                ? REPLACEMENT_REPOSITION_MAX_OPPORTUNITIES
                : FREIGHT_REPOSITION_MAX_OPPORTUNITIES,
            },
          );
          if (!candidate || homeOnly.has(flight.flightID) && !domesticSpace.domestic(flight, candidate.repositionRouteSpec) ||
              !startFreightReposition(flight, candidate, nowMs)) {
            continue;
          }
          const targetStationID = Number(candidate.sourceStation.stationID);
          sourceCounts.set(
            targetStationID,
            toPositiveInt(sourceCounts.get(targetStationID), 0) + 1,
          );
          routePlanningRuntime.repositionsAssignedLastPulse += 1;
          repositionsThisPulse += 1;
          assigned += 1;
          repositionedFlightIDs.add(String(flight.flightID));
          if (replacementOnly) {
            activeReplacementRepositions += 1;
          } else {
            activeGeneralRepositions += 1;
          }
        } catch (error) {
          require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "freightReposition", flight, error, nowMs, reportFailure);
        }
      }
      return assigned;
    };

    const replacementRepositionTarget = replacementDemandWaiting
      ? Math.min(
          maximumRepositionSlots,
          Math.ceil(maximumRepositionSlots * replacementShare),
        )
      : 0;
    const generalRepositionTarget =
      maximumRepositionSlots - replacementRepositionTarget;
    await runRepositionPass(true, replacementRepositionTarget);
    await runRepositionPass(false, generalRepositionTarget);
    await runRepositionPass(
      true,
      maximumRepositionSlots - repositionsThisPulse,
    );
    await runRepositionPass(
      false,
      maximumRepositionSlots - repositionsThisPulse,
    );
  }

  function takeNextPlanningShard() {
    if (getRegionalStockShards().length <= 0) {
      return {
        regionID: null,
        regionName: "All regions",
        stations: catalog.STATIONS,
      };
    }
    const index = routePlanningRuntime.planningRegionIndex % getRegionalStockShards().length;
    const shard = getRegionalStockShards()[index];
    routePlanningRuntime.planningRegionIndex = (index + 1) % getRegionalStockShards().length;
    routePlanningRuntime.lastPlanningRegionID = shard.regionID;
    return shard;
  }

  // Built fresh per call rather than memoised: the ledger it closes over is replaced
  // by a world reset, and a cached supply would keep serving the retired one.
  function createFactionSupply({ protectHandouts = false } = {}) {
    const supply = require(path.join(__dirname, "livingFactionEconomy")).createFactionEconomy({
      ledger: getCorporationStockLedger(), catalog, getStockRow, adjustStock, adjustStocks, commitFactionSource,
      pilotProductionUsage,
      mineralPolicy: runtimeState?.mineralReservePolicy,
    });
    if (protectHandouts) supply.getStockRow = replacementHandout.stockReader(
      supply.getStockRow, handoutCoverage().credited, handoutEmployer);
    return supply;
  }

  function getMineralReserveSettings() {
    return require("../../../_secondary/mineralReserveConfig").settings(config);
  }

  async function refreshMineralPolicy(livingState, nowMs, workBudget) {
    const pool = getCorporationStockLedger().factionResources;
    // F2c' (R31 C1): the clock advance is staged behind the stock owed mark; a refused/pending answer skips this pulse's
    // refresh and keeps the previous policy (retry next pulse). Nothing else is swallowed.
    try { pool.advanceUsageClock(nowMs); } catch (error) {
      if (!isFencePending(error)) throw error;
      return runtimeState.mineralReservePolicy;
    }
    const policy = require("../../../_secondary/mineralReservePolicy");
    const options = getMineralReserveSettings();
    const previous = runtimeState.mineralReservePolicy;
    if (previous?.revision === policy.REVISION && nowMs >= previous.capturedAtMs &&
        nowMs - previous.capturedAtMs < options.policySeconds * 1000 &&
        JSON.stringify(previous.config) === JSON.stringify(options)) return previous;
    // b29 T2 item D step 3 (e): sub-step names only (measure first), no yield added.
    const step = (name, run) => workBudget?.runStage ? workBudget.runStage(`mineralReserves.${name}`, run) : run();
    // b30 econ pulse slices: the build pauses (buildPolicyAsync), so it belongs to the
    // state it started from; the result is swapped in whole at the end, or not at all.
    const startState = runtimeState;
    await step("usage", () => pool.bootstrapUsage(workBudget));
    // One-time captures (R14 MUST 3): these caches, the territory snapshot and (below)
    // the balances and usage snapshots are taken once for this build, never per part.
    const portions = new Map(), recipes = new Map(), miningCapacities = new Map(), iceSources = new Map();
    const miningAreas = require("./livingTerritories").forAudit(livingState?.corporateTerritories, { snapshot: true });
    const resolveFit = require("./livingDeploymentFits").createDeploymentFitResolver(require("../npcData"));
    const captured = await policy.captureInto({
      getState: () => runtimeState, startState,
      livingStateIsCurrent: () => lastTickLivingState === null || lastTickLivingState === livingState,
      build: state => step("buildPolicy", () => policy.buildPolicyAsync(state, {
      config, livingState, catalog, stations: require("../../../_secondary/pirateFactoryMaterials").materialStations(getCorporationStockLedger(), catalog, createFactionSupply().stations()),
      employer: require("./factionProductionOwners").getEmployer,
      balances: pool.listBalances(), usage: pool.usageSnapshot(),
      iceSourceTypes(flight) {
        const key = `${flight.homeCorporationID}:${flight.operationalBaseStationID}`;
        if (!iceSources.has(key)) iceSources.set(key, require("./livingPirateIceDemand").rawIceTypesForSystems(
          miningAreas.base(flight.homeCorporationID, flight.operationalBaseStationID)?.operatingSystemIDs || []));
        return iceSources.get(key);
      },
      requiredIceSourceTypes(flight) {
        const key = `required:${flight.homeFactionID}`;
        if (!iceSources.has(key)) iceSources.set(key,
          require("./livingPirateIceDemand").rawIceTypesForRequiredSupply(flight.homeFactionID));
        return iceSources.get(key);
      },
      miningCapacity(flight) {
        return (flight.actorIDs || []).reduce((sum, id) => {
          const actor = livingState.actors[id];
          if (actor?.role !== "miner") return sum;
          const key = JSON.stringify([actor.profileID, actor.shipTypeID,
            [...fittedShipProfile.resolveActorSkillMap(actor)].sort((a, b) => a[0] - b[0])]);
          if (!miningCapacities.has(key)) {
            const fitted = fittedShipProfile.resolveActorFittedProfile(actor, { npcData });
            miningCapacities.set(key, require("./livingMiningDuty").miningHoldCapacityM3(fitted, fitted.cargoCapacityM3));
          }
          return sum + miningCapacities.get(key);
        }, 0);
      },
      family: require("../../../services/mining/lowsecResourcePolicy").familyForTypeID,
      portion(typeID, stationID) {
        const key = `${stationID}:${typeID}`;
        if (!portions.has(key)) portions.set(key, reprocessingStage.describeOrePortion(getReprocessing(), typeID, getNpcRefineryEfficiency(stationID)));
        return portions.get(key);
      },
      fit(actor) {
        const op = actor.stockReservationID && pool.getOperation(actor.corporationID, actor.stockReservationID);
        return op?.shipTypeID === actor.shipTypeID ? op : resolveFit(actor);
      },
      recipe(typeID, corporationID) {
        const key = `${corporationID}:${typeID}`;
        if (!recipes.has(key)) recipes.set(key, industry.getRecipe(catalog.getGood(typeID), corporationID));
        return recipes.get(key);
      },
      receipt: plan => pool.getOperation(plan.corporationID, plan.token),
    }, nowMs, workBudget)),
      plan: (built, state) => step("planMining", () => require("../../../_secondary/mineralReserveMining").planMining(built, state, {
      ores: reprocessingStage.listOreGoods(), station: catalog.getStation,
      portion(typeID, stationID) {
        const key = `${stationID}:${typeID}`;
        if (!portions.has(key)) portions.set(key, reprocessingStage.describeOrePortion(getReprocessing(), typeID, getNpcRefineryEfficiency(stationID)));
        return portions.get(key);
      },
      // b23: reserve orders use this key, so a cooling-down ore yields to the next one.
      inOreBackoff: (corporationID, oreTypeID) => miningDemand.inFailureBackoff(
        state.miningDemands?.[miningDemand.demandKey(corporationID, oreTypeID)], nowMs),
    })),
    });
    // R14 MUST 2: a reload or reset during a pause replaced the economy state, or the
    // universe the tick hands in is no longer the one this build read: nothing was
    // assigned, so nothing is marked dirty. The new state keeps its own policy.
    if (!captured.swapped) return captured.policy;
    markEconomyMineralPolicyDirty();
    invalidateIndustryProjection();
    return runtimeState.mineralReservePolicy;
  }

  // Ordinary stock production pulls its inputs. Runs inside the demand-coverage
  // stage, after the audit, because it reads the same worker index and station view
  // and its rows are consumed by the stages that follow: refining, mining demand,
  // and faction freight planning.
  async function planStockInputs(context, nowMs) {
    const { needs, factoryBatches, stats } = await industry.collectStockInputNeeds(
      runtimeState,
      context.stockMap,
      context.getStockRow,
      context.stations,
      nowMs,
      {
        workerIndex: context.workerIndex,
        maxProductsPerStation: getStockInputProductsPerStation(),
        priorityRequirements: listReplacementRequirements(),
        residentReserves: currentResidentReserves(),
        workBudget: context.workBudget,
      },
    );
    stockInputPlan = stockInputs.buildPlan(runtimeState, {
      needs,
      factoryBatches: require("../../../_secondary/factoryBatchProtection").createFactoryBatchProtection({
        employerOf: require("./factionProductionOwners").getEmployer,
      }).pending(factoryBatches, industry.listActiveJobs(runtimeState)),
      requestRows: listReplacementRequirements(),
      stations: context.stations,
      stockMap: context.stockMap,
      getStockRow: context.getStockRow,
      maxRows: getStockInputMaxRowsPerPulse(),
      // What each station's own open requests hold back from lending, as freight nets it.
      openRequests: lendableStock.createOpenRequestIndex(listReplacementRequirements()),
      // The floor every faction industry base keeps of its input goods before it
      // lends any to a factory (a quarter of its reserve), shared with replacement
      // production's coverage audit and with faction freight.
      keepTarget: (station, typeID) => lendableStock.keepTarget(station, typeID, undefined, lendableStock.REQUEST_CLASS.FACTORY),
    }, nowMs);
    stockInputPlan.stats.stationsScanned = stats.stationsScanned;
    stockInputPlan.stats.goodsScanned = stats.goodsScanned;
    require("../../../_secondary/pirateReserveInputs").addReserveInputs(stockInputPlan, runtimeState, {
      stations: context.stations, catalog, nowMs,
      employer: require("./factionProductionOwners").getEmployer,
      requirements: [...listReplacementRequirements(), ...stockInputPlan.rows],
      available: (factionID, typeID, stationID) => getCorporationStockLedger().factionResources.available(factionID, typeID, stationID),
    });
    return applyStockInputPlan(stockInputPlan);
  }

  // The plan lives outside runtimeState, so nothing else marks the Industry
  // projection stale when its rows change; the Requests view reads them. A plan
  // that says what the last one said leaves the cached projection alone.
  function applyStockInputPlan(plan) {
    stockInputPlan = plan;
    const fingerprint = plan.rows.map(row =>
      `${row.demandID}:${row.supplyStatus}:${row.missingQuantity}:${row.routableQuantity}`).join("|");
    if (fingerprint !== lastStockInputFingerprint) {
      lastStockInputFingerprint = fingerprint;
      invalidateIndustryProjection();
    }
    return stockInputPlan;
  }

  function getStockInputPlan() {
    return stockInputPlan;
  }

  function listStockInputRows() {
    return stockInputPlan ? stockInputPlan.rows : [];
  }

  let gasRecipeIndex = null;
  function getGasMiningShortfalls() {
    if (!runtimeState) return [];
    const gas = require("../../../_secondary/gasHarvestingDemand");
    const owners = require("./factionProductionOwners");
    gasRecipeIndex ||= gas.recipeGasInputs(catalog.TRADE_GOODS, industry.getRecipe,
      owners.EMPLOYERS.map(row => row.corporationID), typeID => Boolean(gas.gasGood(typeID)));
    if (!gasRecipeIndex.inputs.size) return [];
    const ledger = getCorporationStockLedger();
    const pending = new Map();
    for (const row of listUncreditedCustodyStock()) {
      const key = [owners.getEmployer(row.corporationID)?.factionID, row.stationID, row.typeID].join(":");
      pending.set(key, (pending.get(key) || 0) + row.quantity);
    }
    return gas.gasShortfalls({ inputs: gasRecipeIndex.inputs, requirements: listStockInputRows(),
      policy: runtimeState.mineralReservePolicy, employer: owners.getEmployer,
      authorized: (corporationID, stationID) => ledger.factionAccess.authorize(owners.getEmployer(corporationID), stationID),
      available: (factionID, typeID, stationID) => ledger.factionResources.available(factionID, typeID, stationID),
      inbound: row => pending.get([row.factionID, row.stationID, row.typeID].join(":")) || 0 });
  }

  // Lane A (markets, owner order 7 Dec 2026): the faction's own gas need per base WITHOUT netting current stock
  // against it, so a gas surplus listing can keep twice that need and sell only what is above it (owner Q6). Same
  // recipe index and policy rows as getGasMiningShortfalls; the answer does not disappear when a base is stocked.
  function listGasNeedTargets() {
    if (!runtimeState) return [];
    const gas = require("../../../_secondary/gasHarvestingDemand");
    const owners = require("./factionProductionOwners");
    gasRecipeIndex ||= gas.recipeGasInputs(catalog.TRADE_GOODS, industry.getRecipe,
      owners.EMPLOYERS.map(row => row.corporationID), typeID => Boolean(gas.gasGood(typeID)));
    if (!gasRecipeIndex.inputs.size) return [];
    const ledger = getCorporationStockLedger();
    return gas.gasNeedTargets({ inputs: gasRecipeIndex.inputs, requirements: listStockInputRows(),
      policy: runtimeState.mineralReservePolicy, employer: owners.getEmployer,
      authorized: (corporationID, stationID) => ledger.factionAccess.authorize(owners.getEmployer(corporationID), stationID) });
  }

  // Lane A: the faction's own factory-input need per station and type (the stock input plan's remaining rows).
  // Used as the surplus keep for salvage and planetary goods; a type with no factory need keeps only its ordinary
  // station target. Reads the pulse's plan, so it is one pass over rows this pulse already built. C2 (final review
  // 9 Dec): the rows keep corporationID/outputTypeID/demandClass so factoryBatchProtection.index can match a bill
  // line to its plan row and keep only the part of the bill no row already covers.
  function listFactionStockInputNeed() {
    const rows = [];
    for (const row of listStockInputRows()) {
      if (String(row?.demandKind || "") !== "production_input") continue;
      const factionID = Number(row.factionID || require("./factionProductionOwners").getEmployer(row.corporationID)?.factionID);
      const stationID = Number(row.stationID), typeID = Number(row.typeID), remainingQuantity = Number(row.remainingQuantity);
      if (!(factionID > 0) || !(stationID > 0) || !(typeID > 0) || !(remainingQuantity > 0)) continue;
      rows.push({ factionID, corporationID: Number(row.corporationID), stationID, typeID, remainingQuantity,
        outputTypeID: Number(row.outputTypeID), demandKind: "production_input", demandClass: row.demandClass });
    }
    return rows;
  }

  // Lane A C2 (final review 9 Dec): the factory bills whose inputs are all present but which did not install this
  // pulse (slots full, or the install clock): no production_input plan row exists for them, so station trading must
  // read the same pending list the freight port uses, or it sells their salvage/PI. Identical to that port entry.
  function listFactoryBatches() {
    return require("../../../_secondary/factoryBatchProtection").createFactoryBatchProtection({
      employerOf: require("./factionProductionOwners").getEmployer,
    }).pending(stockInputPlan?.factoryBatches, industry.listActiveJobs(runtimeState));
  }

  function getLowsecMiningShortfalls() {
    if (!runtimeState) return [];
    if (runtimeState.mineralReservePolicy) return runtimeState.mineralReservePolicy.mining?.shortages.filter(row => row.factionID < 500005) || [];
    const ledger = getCorporationStockLedger(), supply = createFactionSupply();
    return require("./livingLowsecMiningDemand").shortages(
      ledger.factionAccess.stations("mining").map(base => ({ ...catalog.getStation(base.stationID), ...base })),
      new Map(), supply.getStockRow, listUncreditedCustodyStock(),
      [...listReplacementRequirements(), ...listStockInputRows()], catalog);
  }

  function getPirateMiningShortfalls() {
    if (!runtimeState) return [];
    if (runtimeState.mineralReservePolicy) return require("../../../_secondary/pirateMiningShortfalls")
      .fromPolicy(runtimeState.mineralReservePolicy);
    const ledger = getCorporationStockLedger(), pool = ledger.factionResources;
    const materials = require("../../../_secondary/pirateFactoryMaterials");
    return materials.createMaterialAllocator(runtimeState, {
      employer: require("./factionProductionOwners").getEmployer,
      requirements: () => [...listReplacementRequirements(), ...listStockInputRows().filter(row => row.demandClass !== "reserve")],
      catalog, stations: materials.materialStations(ledger, catalog, createFactionSupply().stations()),
      oreGoods: reprocessingStage.listOreGoods(), reprocessing: getReprocessing(), efficiency: getNpcRefineryEfficiency,
      available: (factionID, typeID, stationID) => pool.available(factionID, typeID, stationID),
      receipt: plan => pool.getOperation(plan.corporationID, plan.token),
    }).shortfalls();
  }

  // b26 L6a: factions build to order for player buy orders at their factory stations (default off). The order
  // records live in runtimeState.factionMarkets.buildToOrder (meta row); bids are read from the server's own buy
  // escrow records, never from the market book.
  function buildToOrderEnabled() {
    return gates.isEnabled("livingEconomy.buildToOrder", config);
  }

  // Lane A (markets, 7 Dec 2026): the industry market line (off until the owner's proof run is green, order 50).
  function marketProductionEnabled() {
    return gates.isEnabled("livingEconomy.marketProduction", config);
  }

  // Lane A: the goods an open trade-war campaign of the faction in this region is undercutting for, so a market-line
  // build puts them first. Undercut lines only: those are the asks that need stock. A premium line is the faction
  // BUYING, and building its own good to sell into its own bid would only cost it the fees.
  function marketWarGoods(factionID, regionID) {
    return require("../../../_secondary/factionMarkets/campaigns").warGoodsOf(runtimeState, factionID, regionID);
  }
  function createBuildToOrderService(nowMs, stations = null) {
    const owners = require("./factionProductionOwners");
    const escrow = require("../../../services/market/marketEscrowState");
    let byID = null;
    return require("../../../_secondary/factionMarkets/buildToOrder").createBuildToOrder({
      root: runtimeState, nowMs,
      dailyLimit: config.livingEconomyBuildToOrderDailyLimit,
      marginPercent: config.livingEconomyBuildToOrderMarginPercent,
      factionIDs: [...new Set(owners.EMPLOYERS.map(employer => employer.factionID).filter(Boolean))],
      employerOf: owners.getEmployer,
      stationOf: stationID => (byID ||= new Map((stations || []).map(station => [Number(station.stationID), station])))
        .get(Number(stationID)) || null,
      eligible: (station, typeID) => industry.isCustomerEligible(station, typeID),
      listBids: () => escrow.listEscrowRecords(),
      getBid: orderID => escrow.getEscrowRecord(orderID),
      markDirty: markEconomyMetaDirty,
      log: message => log.info(message),
    });
  }
  async function settleBuildOrders(nowMs, workBudget) {
    const pool = getCorporationStockLedger().factionResources;
    return createBuildToOrderService(nowMs).settle({
      exchange: getStationExchange(),
      getJob: jobID => runtimeState.industryJobs?.[jobID] || null,
      tradeRow: tradeID => runtimeState.stationTrades?.[tradeID] || null,
      available: (factionID, typeID, stationID) => pool.available(factionID, typeID, stationID),
      checkpoint: workBudget && typeof workBudget.checkpoint === "function" ? () => workBudget.checkpoint() : null,
    });
  }
  function dropBuildOrders() {
    if (require("../../../_secondary/factionMarkets/buildToOrder").drop(runtimeState)) markEconomyMetaDirty();
  }
  // TEST ONLY (L6-1): EVEJS_TEST_BUILD_TO_ORDER_BID places one real player buy order, once per world.
  async function placeBuildToOrderTestBid() {
    const buildToOrder = require("../../../_secondary/factionMarkets/buildToOrder");
    if (!buildToOrder.readTestBid()) return null;
    const placed = await buildToOrder.placeTestBid({ root: runtimeState,
      executeBuy: require("../../../services/market/marketProxyService").__testHooks.executeBuyRequest,
      // A docked character session as the market tests build it; no socket, no client, no route.
      sessionFor: spec => buildToOrder.testBidSession(spec, {
        // The station record the market itself reads (stationStaticData), so session and market agree.
        station: require("../../../services/_shared/stationStaticData").getStationRecord(null, spec.stationID) || {},
        character: require("../../../services/character/characterState").getCharacterRecord(spec.characterID) || {} }),
      // #595 (b29): station "auto" -> a Caldari factory base from the station list the scan reads, with a worker
      // and the type eligible there. Runs only while an auto spec waits (at most TEST_BID_AUTO_MAX_WAITS pulses).
      resolveStation: spec => {
        const workers = require("./livingEconomyIndustrialWorkforce").createWorkerIndex(runtimeState);
        return buildToOrder.resolveTestBidStation(spec, { stations: createFactionSupply().stations(),
          employerOf: require("./factionProductionOwners").getEmployer,
          hasWorker: stationID => workers.hasWorker(stationID),
          eligible: (station, typeID) => industry.isCustomerEligible(station, typeID) });
      },
      // Only the first call (the flag is set) marks meta dirty; later pulses return at once (review note B). An
      // "auto" station that waits marks it once per waiting pulse, at most TEST_BID_AUTO_MAX_WAITS times.
      markDirty: markEconomyMetaDirty,
      log: message => log.info(message) });
    return placed;
  }

  async function runProduction(stockMap, nowMs, planningShard, workBudget) {
    ensureIndustryT1Access(nowMs);
    const supply = createFactionSupply({ protectHandouts: true });
    // Refreshed here, once per pulse, and shared with the per-tick actor sync.
    const allStations = supply.stations();
    if (getCorporationStockLedger().factionAccess.active()) industryStationView = allStations;
    const buildOrders = buildToOrderEnabled() ? createBuildToOrderService(nowMs, allStations) : null;
    // Lane A: the market line rides the same pulse and the same job cap; without its switch the dependency is absent
    // and industry plans exactly what it planned before (#296).
    const marketLine = marketProductionEnabled() ? { warGoods: marketWarGoods } : null;
    return industry.process(runtimeState, stockMap, {
      historyMutations: { changed: markEconomyDirty, removed: markEconomyRemoved,
        meta: markEconomyMetaDirty },
      getStockRow: supply.getStockRow,
      adjustStock: supply.adjustStock,
      adjustStocks: supply.adjustStocks,
      getCommittedQuantity: supply.getCommittedQuantity,
      accountForCopyInstallation: (job, paymentNowMs) => procurement.ensureCorporation(runtimeState,
        { ...catalog.getStation(job.stationID), corporationID: job.corporationID }, paymentNowMs),
      checkpointCopyInstallation: job => {
        commitFactionSource({ sourceRecords: [{ collection: "industryJobs", id: job.jobID },
          { collection: "industryBlueprints", id: job.blueprintAssetID },
          { collection: "industryPilots", id: job.pilotID }] });
        return true;
      },
      addEvent,
      stations: supply.stations(planningShard && planningShard.stations),
      allStations,
      factionScoped: true,
      priorityRequirements: listReplacementRequirements(),
      residentReserves: currentResidentReserves(),
      authoritativeManufacturerActors,
      authorizeWorkplace: supply.authorizeWorkplace,
      workBudget,
      reportFailure,
      ...(buildOrders ? { customerOrders: { requirements: buildOrders.intake, pays: buildOrders.pays,
        unitCost: buildOrders.unitCost, accept: buildOrders.accept, refuse: buildOrders.refuse } } : {}),
      ...(marketLine ? { marketLine } : {}),
    }, nowMs);
  }

  async function repriceShortages(stockMap, nowMs, planningShard, workBudget) {
    let reprices = 0;
    if (getMaxRepricesPerPulse() <= 0) {
      return;
    }
    const candidates = [];
    const stations = planningShard && Array.isArray(planningShard.stations)
      ? planningShard.stations
      : catalog.STATIONS;
    let scannedRows = 0;
    for (const station of stations) {
      for (const good of catalog.GOODS) {
        try {
          scannedRows += 1;
          if (
            workBudget &&
            typeof workBudget.checkpoint === "function" &&
            scannedRows % 128 === 0
          ) {
            await workBudget.checkpoint();
          }
          const target = catalog.getTargetQuantity(station, good);
          if (target <= 0) {
            continue;
          }
          // A starter-shop price stays as listed (owner, 28 Oct 2026).
          if (isFixedShopPrice(station.stationID, good.typeID)) {
            continue;
          }
          const row = getStockRow(stockMap, station.stationID, good.typeID);
          const desiredPrice = computePrice(good, station, row.quantity);
          const currentPrice = toFiniteNumber(row.price, 0);
          const changeRatio = currentPrice > 0
            ? Math.abs(desiredPrice - currentPrice) / currentPrice
            : 1;
          if (changeRatio < 0.03) {
            continue;
          }
          candidates.push({ station, good, row, desiredPrice, changeRatio });
        } catch (error) {
          require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "repricing", { stationID: station.stationID, typeID: good.typeID }, error, nowMs, reportFailure);
        }
      }
    }
    candidates.sort((left, right) => right.changeRatio - left.changeRatio);
    for (const candidate of candidates) {
      try {
        if (reprices >= getMaxRepricesPerPulse()) {
          break;
        }
        if (workBudget && typeof workBudget.checkpoint === "function") {
          await workBudget.checkpoint();
        }
        const quantity = toPositiveInt(candidate.row.quantity, 0);
        const result = await adjustStock({
          adjustmentID: makeAdjustmentID(
            "living-reprice",
            toPositiveInt(runtimeState.createdAtMs, 0),
            candidate.station.stationID,
            candidate.good.typeID,
            quantity,
            candidate.desiredPrice,
          ),
          station: candidate.station,
          good: candidate.good,
          deltaQuantity: 0,
          reason: "living economy stock-sensitive reprice",
          stockMap,
          workBudget,
        });
        if (result.success) {
          runtimeState.metrics.reprices += 1;
          reprices += 1;
        }
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "repricing", candidate, error, nowMs, reportFailure);
      }
    }
  }

  // X3 n2 (port 261126.2): `budget` = { left, used } shared by one pruneOldState pass; a deletion (and a tombstone made from a deposit, which is a write too) costs 1 and the scan of
  // the collection stops when it is spent - what is left stays stale and is taken by a later pass. Without a budget: today.
  // W20 Q4 (R38 05:15, N-11b): a pruned row must be COUNTED for the next economy flush. `collectionName` names the
  // persisted collection so each delete lands in persistenceRemovedIDs: without it the row left the state but no
  // removed*IDs list ever named it, so no delta write deleted it from the store (the row came back at the next load
  // and the prune ran on it again) and the backlog only ever left in some later full rewrite. The autoDiff collections
  // (reprocessingRuns, miningDemands) are compared in full on every write, so their deletes need no mark.
  async function pruneCollection(collection, shouldDelete, workBudget, budget = null, collectionName = null) {
    let scanned = 0;
    for (const key in collection) {
      if (!Object.prototype.hasOwnProperty.call(collection, key)) continue;
      if (budget && budget.left <= 0) return;
      scanned += 1;
      if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
      if (shouldDelete(collection[key])) {
        // markEconomyRemoved bumps handoutRequestRevision for replacementDemands itself, so the old
        // in-loop special case is gone.
        if (collectionName) markEconomyRemoved(collectionName, key);
        delete collection[key];
        if (budget) { budget.left -= 1; budget.used += 1; }
      }
    }
  }

  async function reconcileEstateDeliveryReceipts(
    livingState,
    stockMap,
    nowMs,
    workBudget = null,
  ) {
    if (!on("familyEstate.logistics")) return;
    const estateRuntime = getFamilyEstateProjectsRuntime();
    const permanentSettlementErrors = new Set([
      "FAMILY_ESTATE_DELIVERY_DESTINATION_UNAVAILABLE",
      "FAMILY_ESTATE_DELIVERY_IDENTITY_MISMATCH",
      "FAMILY_ESTATE_DELIVERY_RESERVATION_INVARIANT",
    ]);

    for (const job of Object.values(runtimeState.jobs)) {
      try {
        if (workBudget) await workBudget.checkpoint();
        if (!job || !job.estateDelivery) continue;
        let receipt = null;
        try {
          receipt = estateRuntime.getFamilyEstateNpcDelivery(job.jobID, nowMs);
        } catch (error) {
          job.estateDeliveryError = error.message;
          continue;
        }
        if (receipt && receipt.status === "delivered") {
          if (
            String(job.status || "") === "delivered" &&
            job.estateCloseConfirmedAtMs
          ) {
            continue;
          }
          const settlement = estateRuntime.settleFamilyEstateNpcDelivery(
            job.jobID,
            nowMs,
          );
          if (settlement && settlement.success) {
            finalizeEstateDeliveryJob(job, livingState, settlement, nowMs);
            job.recoveredSettlementAtMs = job.recoveredSettlementAtMs || nowMs;
          }
          continue;
        }
        if (receipt && ["lost", "cancelled"].includes(receipt.status)) {
          finalizeEstateTerminalJob(
            job,
            livingState,
            receipt.status,
            receipt.lastError || "estate-terminal-receipt-reconciled",
            nowMs,
          );
          continue;
        }
        if (receipt && isActiveJob(job)) {
          const destination = estateRuntime.validateFamilyEstateNpcDeliveryDestination(
            job.jobID,
            nowMs,
          );
          if (!destination.success && permanentSettlementErrors.has(destination.errorMsg)) {
            const quarantine = estateRuntime.quarantineFamilyEstateNpcDelivery(
              job.jobID,
              destination.errorMsg,
              nowMs,
            );
            if (quarantine && quarantine.success) {
              finalizeEstateTerminalJob(
                job,
                livingState,
                "cancelled",
                `quarantined:${destination.errorMsg}`,
                nowMs,
              );
            }
            continue;
          }
        }
        if (
          receipt &&
          isActiveJob(job) &&
          (!catalog.getStation(job.sourceStationID) || !catalog.getGood(job.typeID))
        ) {
          const quarantine = estateRuntime.quarantineFamilyEstateNpcDelivery(
            job.jobID,
            "source-catalog-entry-missing",
            nowMs,
          );
          if (quarantine && quarantine.success) {
            finalizeEstateTerminalJob(
              job,
              livingState,
              "cancelled",
              "source-catalog-entry-missing",
              nowMs,
            );
          }
          continue;
        }
        if (
          receipt &&
          ACTIVE_JOB_STATES.has(String(job.status || "")) &&
          receipt.escrowStatus !== "escrowed"
        ) {
          const escrow = estateRuntime.ensureFamilyEstateDeliveryEscrow(
            receipt.projectKey,
            receipt.reservationID,
            nowMs,
          );
          if (!escrow || escrow.success !== true) {
            job.estateDeliveryError = escrow && escrow.errorMsg ||
              "ESTATE_ESCROW_RECOVERY_FAILED";
            continue;
          }
          receipt = estateRuntime.getFamilyEstateNpcDelivery(job.jobID, nowMs);
          job.estateReservationConfirmedAtMs = job.estateReservationConfirmedAtMs || nowMs;
        }
        if (
          !job.estateCloseConfirmedAtMs &&
          ["lost", "cancelled"].includes(String(job.status || ""))
        ) {
          closeEstateDeliveryForJob(
            job,
            job.status,
            job.failureReason || "terminal-job-reconciliation",
            nowMs,
          );
        }

      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "estateReceiptReconcile", job, error, nowMs, reportFailure);
      }
    }

    let activeReservations = [];
    try {
      activeReservations = estateRuntime.listActiveFamilyEstateNpcDeliveries(nowMs);
    } catch (error) {
      reportFailure("estateReceiptReconcile", "stage", error);
      return;
    }
    for (const reservation of activeReservations) {
      try {
        if (workBudget) await workBudget.checkpoint();
        const matchingJob = runtimeState.jobs[
          reservation.jobID || reservation.reservationID
        ] || null;
        const destination = estateRuntime.validateFamilyEstateNpcDeliveryDestination(
          reservation.reservationID,
          nowMs,
        );
        if (!destination.success && permanentSettlementErrors.has(destination.errorMsg)) {
          const quarantine = estateRuntime.quarantineFamilyEstateNpcDelivery(
            reservation.reservationID,
            destination.errorMsg,
            nowMs,
          );
          if (quarantine && quarantine.success && matchingJob) {
            finalizeEstateTerminalJob(
              matchingJob,
              livingState,
              "cancelled",
              `quarantined:${destination.errorMsg}`,
              nowMs,
            );
          }
          continue;
        }
        if (reservation.escrowStatus !== "escrowed") {
          const escrow = estateRuntime.ensureFamilyEstateDeliveryEscrow(
            reservation.projectKey,
            reservation.reservationID,
            nowMs,
          );
          if (!escrow || escrow.success !== true) {
            if (matchingJob) {
              matchingJob.estateDeliveryError = escrow && escrow.errorMsg ||
                "ESTATE_ESCROW_RECOVERY_FAILED";
            }
            continue;
          }
        }
        if (reservation.status === "delivery_pending") {
          const settlement = estateRuntime.settleFamilyEstateNpcDelivery(
            reservation.reservationID,
            nowMs,
          );
          if (settlement && settlement.success) {
            if (matchingJob) {
              finalizeEstateDeliveryJob(matchingJob, livingState, settlement, nowMs);
              matchingJob.recoveredSettlementAtMs = matchingJob.recoveredSettlementAtMs || nowMs;
            }
          } else if (
            settlement &&
            permanentSettlementErrors.has(settlement.errorMsg)
          ) {
            const quarantine = estateRuntime.quarantineFamilyEstateNpcDelivery(
              reservation.reservationID,
              settlement.errorMsg,
              nowMs,
            );
            if (quarantine && quarantine.success && matchingJob) {
              finalizeEstateTerminalJob(
                matchingJob,
                livingState,
                "cancelled",
                `quarantined:${settlement.errorMsg}`,
                nowMs,
              );
            }
          }
          continue;
        }
        if (matchingJob) continue;
        const station = catalog.getStation(reservation.sourceStationID);
        const good = catalog.getGood(reservation.typeID);
        if (!station || !good) {
          estateRuntime.quarantineFamilyEstateNpcDelivery(
            reservation.reservationID,
            "source-catalog-entry-missing",
            nowMs,
          );
          continue;
        }
        const ensuredReserve = await adjustStock({
          adjustmentID: makeAdjustmentID(reservation.reservationID, "reserve"),
          station,
          good,
          deltaQuantity: -toPositiveInt(reservation.quantity, 0),
          reason: `orphan estate freight reserve reconciliation ${reservation.reservationID}`,
          stockMap,
          workBudget,
        });
        if (!ensuredReserve.success) {
          if (ensuredReserve.retryable === false) {
            estateRuntime.quarantineFamilyEstateNpcDelivery(
              reservation.reservationID,
              "orphan-source-stock-unavailable",
              nowMs,
            );
          }
          continue;
        }
        const refunded = await adjustStock({
          adjustmentID: makeAdjustmentID(reservation.reservationID, "reservation-refund"),
          station,
          good,
          deltaQuantity: toPositiveInt(reservation.quantity, 0),
          reason: `orphan estate freight refund ${reservation.reservationID}`,
          stockMap,
          workBudget,
        });
        if (!refunded.success) continue;
        estateRuntime.closeFamilyEstateNpcDelivery(
          reservation.reservationID,
          "cancelled",
          "orphan-estate-reservation-reconciled",
          nowMs,
        );
      } catch (error) {
        require("../../../_secondary/economyFailureIsolation").failItem(runtimeState, "estateReceiptReconcile", reservation.reservationID, error, nowMs, reportFailure);
      }
    }
  }

  const ARCHIVE_SPECS = archive.buildArchiveSpecs({ isUnresolvedEstateJob });

  /**
   * How long a finished record keeps its full shape before being compacted.
   * Telemetry reads finished records only within one capture interval, so two
   * intervals is the shortest delay that cannot cost a snapshot its detail. The
   * floor matters more than the default: a very short configured telemetry
   * interval must not drag the archive delay down with it.
   */
  function getArchiveDelayMs() {
    const configured = applyClamp(livingEconomyClamps.archiveDelaySeconds, config);
    if (configured > 0) return configured * 1_000;
    // The same key livingEconomyTelemetry paces its snapshots by, read off the
    // same declaration rather than off a second 600-and-60 pair.
    const telemetryIntervalMs = applyClamp(
      livingEconomyClamps.telemetryIntervalSeconds,
      config,
    ) * 1_000;
    return Math.max(15 * 60_000, telemetryIntervalMs * 2);
  }

  /**
   * Compact records that are finished and past the archive delay. Runs in the
   * pulse's retention stage, immediately before pruning, so a record that is
   * about to be deleted is never rewritten first.
   *
   * Each archived record is marked dirty individually. The retention stage takes
   * the full-rewrite branch today, so that is currently redundant - but it is
   * what makes this pass correct on its own if the pulse stages are ever
   * converted to named mutations, which is the follow-up the persistence doc
   * calls out.
   */
  async function archiveFinishedState(nowMs, workBudget = null) {
    const delayMs = getArchiveDelayMs();
    // The watermark telemetry has reported through. Nothing finished after this
    // is touched, because the next snapshot still has to report it.
    const capturedThroughMs = toFiniteNumber(
      runtimeState.telemetry && runtimeState.telemetry.lastSnapshotAtMs,
      0,
    );
    if (capturedThroughMs <= 0) return {};
    const archived = {};
    for (const spec of ARCHIVE_SPECS) {
      if (spec.preserveFullDetail) continue;
      const collection = runtimeState[spec.collection];
      if (!collection || typeof collection !== "object") continue;
      let scanned = 0;
      let count = 0;
      for (const key in collection) {
        if (!Object.prototype.hasOwnProperty.call(collection, key)) continue;
        scanned += 1;
        if (workBudget && scanned % 128 === 0) await workBudget.checkpoint();
        const record = collection[key];
        if (spec.collection === "replacementDemands" &&
            replacementHandout.waiting(record, worldPort.getActorByID(record.actorID))) continue;
        const archivable = archive.isArchivable(record, spec, {
          nowMs,
          delayMs,
          capturedThroughMs,
          isActiveJob,
        });
        if (!archivable) continue;
        archive.archiveRecord(record, spec, nowMs);
        markEconomyDirty(spec.collection, record);
        count += 1;
      }
      if (count > 0) archived[spec.collection] = count;
    }
    return archived;
  }

  // Finished station trades are kept only as long as something reads them.
  // Settled and lost purchases feed the 30-day valuation history
  // (livingStationValuation), so they live a day past that window. A rejected
  // purchase or a closed sale has no reader but an operator, and its idempotent
  // fill receipt only matters while the market could still retry that fill, so a
  // week is ample. Live, uncollected and held trades are never pruned, and neither
  // is a trade whose collection job is still open.
  function isPrunableStationTrade(trade, nowMs) {
    const status = String(trade && trade.status || "");
    const valuationHistory = trade && trade.kind === "buy" && ["settled", "lost"].includes(status);
    if (!valuationHistory && !["rejected", "cancelled", "expired", "filled"].includes(status)) return false;
    if (trade.holdReason) return false;
    const job = trade.collection && runtimeState.jobs && runtimeState.jobs[trade.collection.jobID];
    if (job && job.stationCollection && !job.collectionClosed) return false;
    const finishedAtMs = toFiniteNumber(
      trade.closedAtMs || trade.collectedAtMs || trade.settledAtMs || trade.createdAtMs, nowMs);
    const dayMs = 24 * 60 * 60 * 1_000;
    return finishedAtMs < nowMs - (valuationHistory ? 31 : 7) * dayMs;
  }

  // X3 n2 (port 261126.2, R35 C1-C5): the retention prune used to delete EVERY stale row in one pass: on a world with a long backlog (the owner copy) one npcRuntimeState batch of
  // 9,685 removals (34.6 MB with its upserts) held the writer for 53 s. Now a pass removes at most PRUNE_BUDGET rows (EVEJS_ECONOMY_PRUNE_BUDGET, 0 = unlimited = today), counted per
  // PERSISTED npc batch, not per pulse: the spent count resets when the npcRuntimeState journal epoch moves (a batch was acknowledged), so however many pulses / saves there are between
  // acknowledgements, one batch carries at most that many prune removals; a pass with the window spent skips. The collections start from a ROTATING position so no collection starves.
  // The rows are inert stale records (not active, completed / fulfilled past retention): one left behind by a pass or a crash is pruned by a later one.
  const PRUNE_BUDGET_DEFAULT = 150;
  const PRUNE_BACKLOG_WARN_PASSES = 10;
  const pruneState = { epoch: undefined, spent: 0, rotation: 0, passes: 0, skipped: 0, exhaustedInARow: 0, removedTotal: 0, warnedAtMs: -Infinity, loggedAtMs: -Infinity };
  function pruneBudgetSetting() {
    const raw = process.env.EVEJS_ECONOMY_PRUNE_BUDGET;
    if (raw === undefined || raw === "") return PRUNE_BUDGET_DEFAULT;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return PRUNE_BUDGET_DEFAULT;
    return value === 0 ? Infinity : Math.floor(value);
  }
  // W20 Q4 (R38 04:58): the window key is the ECONOMY's own write ACK (economyAckEpoch, bumped in
  // clearEconomyPersistenceDirtyState after a successful writeState), not the npcRuntimeState journal mark. The mark
  // moves on every take (flights/actors persist each pass), so R37 F-n2-1's mark-keyed window reset every pass while
  // the removed rows only left on the economy flush: one flush carried 6-9 x 150 deletes. Ack-keyed, all passes
  // between two economy writes share ONE budget, so every npc FINAL carries <= budget (150) deletes; the take and the
  // ack are synchronous (see economyAckEpoch), so the bound is exact. Always finite, so the caller's "undefined" guard
  // is now inactive.
  function pruneJournalEpoch() {
    return economyAckEpoch;
  }

  async function pruneOldState(nowMs, workBudget = null) {
    const dayMs = 24 * 60 * 60 * 1_000;
    const deliveredMiningRetentionMs = 2 * 60 * 60 * 1_000;
    const total = pruneBudgetSetting();
    let budget = null;
    if (Number.isFinite(total)) {
      const epoch = pruneJournalEpoch();
      if (epoch === undefined || epoch !== pruneState.epoch) { pruneState.epoch = epoch; pruneState.spent = 0; }
      budget = { left: total - pruneState.spent, used: 0 };
    }
    // b31 stuck-payout root guard: a delivered deposit older than the retention becomes a small TOMBSTONE (ID + cycle completion time, 6 h)
    // instead of vanishing, so an open manifest re-delivered after the prune cannot re-create the ID and collide with the surviving receipt.
    const depositTombstones = require("../../../_secondary/miningDepositTombstone");
    let tombstonesCreated = 0;
    const steps = [
      () => pruneCollection(runtimeState.jobs, (job) => (
        !isActiveJob(job) &&
        !isUnresolvedEstateJob(job) &&
        toFiniteNumber(job && job.completedAtMs, nowMs) < nowMs - (7 * dayMs)
      ), workBudget, budget, "jobs"),
      () => pruneCollection(runtimeState.miningDeposits, (deposit) => {
        const decision = depositTombstones.pruneDecision(deposit, nowMs, deliveredMiningRetentionMs);
        if (decision && decision.tombstone) {
          runtimeState.miningDeposits[deposit.depositID] = decision.tombstone;
          markEconomyDirty("miningDeposits", deposit.depositID);
          tombstonesCreated += 1;
          if (budget) { budget.left -= 1; budget.used += 1; }   // a tombstone is a write too
          return false;
        }
        return decision === "delete";
      }, workBudget, budget, "miningDeposits"),
      async () => {
        const result = industry.pruneHistory(runtimeState, nowMs, {
          changed: markEconomyDirty, removed: markEconomyRemoved, meta: markEconomyMetaDirty,
        }, budget ? Math.max(0, budget.left) : Infinity);
        if (budget && result) { const used = (Number(result.detail) || 0) + (Number(result.daily) || 0); budget.left -= used; budget.used += used; }
      },
      () => pruneCollection(runtimeState.replacementDemands, (demand) => (
        String(demand && demand.status || "") === "fulfilled" &&
        !replacementHandout.waiting(demand, worldPort.getActorByID(demand.actorID)) &&
        toFiniteNumber(demand && demand.fulfilledAtMs, nowMs) < nowMs - (7 * dayMs)
      ), workBudget, budget, "replacementDemands"),
      () => pruneCollection(runtimeState.campaignDemands, (demand) => (
        String(demand && demand.status || "") === "fulfilled" &&
        toFiniteNumber(demand && demand.fulfilledAtMs, nowMs) < nowMs - (7 * dayMs)
      ), workBudget, budget, "campaignDemands"),
      // reprocessingRuns / miningDemands: no collectionName - they are autoDiff (compared in full
      // on every write), so a delete is swept by the write's own compare, never a lost row.
      () => pruneCollection(
        runtimeState.reprocessingRuns,
        (run) => reprocessingStage.isPrunable(run, nowMs),
        workBudget, budget,
      ),
      () => pruneCollection(
        runtimeState.miningDemands,
        (demand) => miningDemand.isPrunable(demand, nowMs),
        workBudget, budget,
      ),
      () => pruneCollection(
        runtimeState.stationTrades,
        (trade) => {
          if (!isPrunableStationTrade(trade, nowMs)) return false;
          require("./livingStationExchange").forgetStationOrder(runtimeState, trade);
          return true;
        },
        workBudget, budget,
        "stationTrades",
      ),
    ];
    if (budget && budget.left <= 0) {
      pruneState.skipped += 1;
    } else {
      const start = budget ? pruneState.rotation % steps.length : 0;
      if (budget) pruneState.rotation += 1;
      for (let i = 0; i < steps.length; i += 1) {
        if (budget && budget.left <= 0) break;
        await steps[(start + i) % steps.length]();
      }
    }
    if (budget) {
      pruneState.passes += 1;
      // a batch was taken DURING this pass: the removals made so far may be in it or in the next one, so they are charged to the NEW window (never more than 2 x budget is possible)
      const markAtEnd = pruneJournalEpoch();
      if (markAtEnd !== undefined && markAtEnd !== pruneState.epoch) { pruneState.epoch = markAtEnd; pruneState.spent = budget.used; }
      else pruneState.spent += budget.used;
      pruneState.removedTotal += budget.used;
      pruneState.exhaustedInARow = budget.left <= 0 ? pruneState.exhaustedInARow + 1 : 0;
      const wallMs = Date.now();
      try {
        if (budget.left <= 0 && wallMs - pruneState.loggedAtMs >= 60_000) {
          pruneState.loggedAtMs = wallMs;
          log.info(`[LivingEconomy] retention prune paced: removed=${budget.used} window=${pruneState.spent}/${total} passes=${pruneState.passes} removedTotal=${pruneState.removedTotal} skippedPasses=${pruneState.skipped}`);
        }
        if (pruneState.exhaustedInARow >= PRUNE_BACKLOG_WARN_PASSES && wallMs - pruneState.warnedAtMs >= 10 * 60_000) {
          pruneState.warnedAtMs = wallMs;
          log.warn(`[LivingEconomy] retention prune backlog: ${pruneState.exhaustedInARow} passes in a row spent the whole budget (${total} per saved batch); removed ${pruneState.removedTotal} rows since start - the backlog is not shrinking by itself`);
        }
      } catch (_logError) { /* diagnostic only */ }
    }
    // The C4 digest reads this line for deliveries/h and the live tombstone count (life = depositTombstones.TOMBSTONE_RETENTION_MS, one constant).
    if (tombstonesCreated > 0) {
      try {
        const live = Object.values(runtimeState.miningDeposits).filter(row => row && row.tombstone === true).length;
        log.info(`[LivingEconomy] mining deposit tombstones created=${tombstonesCreated} live=${live} lifeMs=${depositTombstones.TOMBSTONE_RETENTION_MS}`);
      } catch (_logError) { /* diagnostic only */ }
    }
    // Owner hitch measurement (item 2 M): one INFO line per 10 sim-minutes, never throws.
    try {
      deploymentRowTelemetry ||= require("../../../_secondary/deploymentRowTelemetry").createDeploymentRowTelemetry({
        top: count => getCorporationStockLedger().deployments?.topRows?.(count),
        rowBytes: id => getCorporationStockLedger().deployments.rowBytes(id),
        diffTotals: () => require("../../../utils/mainThreadBlockLedger").phaseTotalsFor("diff", "livingCorporationStock"),
        log });
      deploymentRowTelemetry(nowMs);
    } catch (_telemetryError) { /* measurement only */ }
  }

  // Custody rows for refinery runs, industry jobs and mining deposits are the
  // replay guard for their tokens only while that record exists; after it is
  // pruned they are history, and a running world adds ~30k a day. Fold them in
  // paced batches. Economy state is written every pulse and a source is only
  // pruned hours after it finished, so a day-old row whose source is gone cannot
  // come back to life after a crash.
  //
  // W38 (port 261126.2): one 5,000-delete transaction on livingCorporationStock
  // held the persistence writer 16.7 s in the post-boot WAL burst and fenced the
  // game thread behind it (4 x 5 s give-ups). Each pass now folds at most 500
  // operations (one custody delete each), twelve times an hour: >= the 5,000/h
  // the single pass folded, so the ~30k/day backlog still drains. The first pass
  // only arms the timer, so the first compaction cannot land in the post-boot
  // burst. compactCustody also caps one transaction's deletes (its own named
  // const), so this chunk size is not the only guard.
  const CUSTODY_COMPACTION_INTERVAL_MS = 5 * 60 * 1_000;
  const CUSTODY_COMPACTION_MIN_AGE_MS = 24 * 60 * 60 * 1_000;
  const CUSTODY_COMPACTION_MAX_OPERATIONS = 500;
  let lastCustodyCompactionAtMs = null;
  function compactFactionCustody(nowMs) {
    if (lastCustodyCompactionAtMs === null) { lastCustodyCompactionAtMs = nowMs; return null; }
    if (nowMs - lastCustodyCompactionAtMs < CUSTODY_COMPACTION_INTERVAL_MS) return null;
    const resources = getCorporationStockLedger()?.factionResources;
    if (!resources) return null;
    const sources = { reprocessingRuns: runtimeState.reprocessingRuns, industryJobs: runtimeState.industryJobs,
      miningDeposits: runtimeState.miningDeposits };
    let result;
    try {
      result = resources.compactCustody({
        nowMs, minAgeMs: CUSTODY_COMPACTION_MIN_AGE_MS, maxOperations: CUSTODY_COMPACTION_MAX_OPERATIONS,
        // A collection this runtime does not hold counts as live: never fold blind.
        sourceLive: (collection, id) => !sources[collection] || Object.hasOwn(sources[collection], id),
      });
    } catch (error) {
      // W44/R39 Item 2 (b)+(c): the compaction is a class D op behind the bounded stock stage. A mark
      // still owed at the start refuses it (retryable, nothing staged): skip this pulse, keep the
      // interval unarmed so the next pulse retries, and swallow ONLY the retryable pending answer
      // (same pattern as refreshMineralPolicy's advanceUsageClock). Every other error propagates.
      if (!isFencePending(error)) throw error;
      return null;
    }
    // W44/R39 Item 2 (b): the interval advances only on a pass that actually ran (staged or landed),
    // never on a refused one: W38 R-d's >= 5,000 folds/h must not lose a beat to a refused attempt.
    lastCustodyCompactionAtMs = nowMs;
    if (result.folded > 0) log.info(`[LivingEconomy] Folded ${result.folded} finished custody row(s) into totals.`);
    return result;
  }

  // EVERYTHING A PULSE STAGE IS ALLOWED TO REACH FOR, IN ONE FROZEN OBJECT.
  //
  // This is the dependency port from ./livingEconomyPulseRegistry.js rule 1, and it
  // replaces seven hand-assembled bags. Each stage used to receive its own, built
  // inline at its call site with a different set of members and a different name
  // for the same seam, and because a bag cannot promise its members exist, the
  // callees defended themselves -- 83 `typeof x === "function"` guards across the
  // cluster. A stage declares the members it needs, the registry checks them when
  // the stage registers, and there is nothing left to guard.
  //
  // IT IS A RUNTIME VALUE, NOT AN EXPORT, and that is the whole reason the stages
  // could move into files at all. The stage bodies call this module's PRIVATE
  // functions; exporting those to let a stage file require them would have
  // re-widened the interface that
  // 2026-09-01-half-of-both-runtime-interfaces-has-no-consumer had just narrowed by
  // 61 symbols. module.exports is unchanged by this refactor.
  //
  // runtimeState and worldPort are getters because both are module-level `let`s
  // that are reassigned -- by initialize(), by reset(), and by installWorldPort().
  // A snapshot taken when the port was built would go stale mid-pulse, and the
  // pulse spans ticks.
  function buildPulsePort() {
    return Object.freeze({
      reportFailure,
      refreshMineralPolicy,
      get mineralPolicy() { return runtimeState.mineralReservePolicy; },
      // #262 exotic accrual: the published pilot usage snapshot (roster, consumers).
      getPilotProductionUsage: () => pilotProductionUsage,
      reviewMiningRefitRequests: miningRefitRequests.review,
      // #271 THE faction view: the same factory the building path (runProduction) uses, so a
      // planning stage carries the #253 own-pilots permit and the mineral policy by construction
      // instead of re-assembling them from port members and silently dropping one.
      createFactionSupply,
      get runtimeState() { return runtimeState; },
      get worldPort() { return worldPort; },
      stationCollection: require(path.join(__dirname, "./livingStationCollection")).createStationCollection({
        reportFailure, state: runtimeState, world: worldData, routePlanner, ledger: getCorporationStockLedger(),
        getDockedStationID, getFlightLogisticsProfile, markFlight: markLivingStateDirty, completeJob,
        assignRoute: (...args) => worldPort.assignFreightRoute(...args), exchange: getStationExchange,
        checkpoint: (jobID, tradeID) => commitFactionSource({ sourceRecords: [{ collection: "jobs", id: jobID },
          ...(tradeID ? [{ collection: "stationTrades", id: tradeID }] : [])] }),
        // b26 Card 1: read only for NEW pick-ups; open escorted pick-ups finish under their job mark.
        escortedRoutes: () => {
          if (!gates.isEnabled("livingEconomy.marketEscortedRoutes", config)) return null;
          const escorted = require("../../../_secondary/marketEscortedRoutes");
          return { giveUpMs: escorted.giveUpMinutes(config.livingEconomyMarketEscortGiveUpMinutes) * 60_000,
            perFaction: escorted.pickupsPerFaction(config.livingEconomyMarketLowsecPickupsPerFaction),
            // Whole milliseconds, like the world clock it is compared with (give-up minutes are whole numbers already).
            cooloffMs: Math.round(escorted.cooloffHours(config.livingEconomyMarketLowsecLossCooloffHours) * 3_600_000),
            // b27 Card 2: pirate pick-ups (needs this switch), bounded per pirate faction per world day.
            // 0 % = no pirate pick-ups at all (coordinator ruling sec. 14).
            pirates: gates.isEnabled("livingEconomy.marketPirateHaulers", config) &&
              escorted.pirateDailyPercent(config.livingEconomyMarketPiratePickupDailyCashPercent) > 0,
            pirateDailyPercent: escorted.pirateDailyPercent(config.livingEconomyMarketPiratePickupDailyCashPercent) };
        },
      }),
      factionLogistics: require(path.join(__dirname, "./livingFactionLogistics")).createFactionLogistics({
        trace: logisticsTrace,
        onResidentReserves: map => { residentReserveSnapshot = { state: runtimeState, map }; },
        // B2: side-station surplus by haulers; needs surplus selling ON (it only moves what the sale review could list).
        sideSurplus: { enabled: () => require("../../../_secondary/factionMarkets/sideSurplusFreight").enabled(gates, config),
          categories: () => factionSurplusCategories(),
          // MARKETS LANE D: the destination rule (a pirate faction's pinned low-sec sell points) while its switch is on.
          sellPoints: (nowMs) => require("../../../_secondary/factionMarkets/sellPoints").createSellPoints({
            root: runtimeState, config, nowMs, markDirty: () => markEconomyMetaDirty() }) },
        reportFailure, catalog, routePlanner, getLedger: getCorporationStockLedger,
        reprocessing: getReprocessing, efficiency: getNpcRefineryEfficiency,
        getState: () => runtimeState, persist: persistState,
        // b25: a timed-out checkpoint is pending (retried next pass), not STALLED.
        checkpointOrThrow,
        stagePersist: stageStateDurably, isStaged: isStateStagedDurable,
        stagingEnabled: () => stateStore.isStagingEnabled?.() === true,
        markJob: job => markEconomyDirty("jobs", job), markFlight: markLivingStateDirty,
        getDockedStationID, getFlightLogisticsProfile, getFactionFreightProfile,
        assignRoute: (...args) => worldPort.assignFreightRoute(...args),
        startReposition: startFreightReposition, closeReposition: closeFreightReposition, completeJob, allocateJobID,
        getMaxActiveJobs, getMaxJobsPerPulse, publicFreightEnabled: () => !gates.isEnabled("livingEconomy.stationTrading", config),
        // Replacement rows first; ordinary stock input requests ride along, ranked below.
        requirements: () => [...listReplacementRequirements(), ...listStockInputRows()],
        // Lane A C2: the SAME pending-bill list station trading now reads for its salvage/PI keep (listFactoryBatches).
        factoryBatches: listFactoryBatches,
        allowsRoute: require(path.join(__dirname, "./livingTerritorialPopulation")).allowsRoute,
        buildSourceReach: (livingState, plan) => {
          const travel = require("./livingTerritorialPopulation");
          const scope = travel.freightScope(livingState, null, plan);
          return require("../../../_secondary/freightSourceReach").createFreightSourceReach({
            livingState, employerOf: require("./factionProductionOwners").getEmployer,
            hasCargoHauler: require("./livingFactionLogistics").hasCargoHauler, getFlightLogisticsProfile,
            allowsRoute: (flight, route) => travel.allowsRoute(livingState, flight, route, null, plan),
            domestic: (flight, route) => scope.domestic(flight, route),
            routeSupportsProfile: routePlanner.routeSupportsProfile,
            reportFailure: (flight, error) => reportFailure("factionFreightPlanning", flight, error),
          });
        },
      }),

      // Collaborating modules, passed rather than re-required. Half of every old bag
      // was a pass-through of a module the callee already required -- catalog most
      // of all, which four stage modules received AND required, then fell back to
      // their own copy anyway.
      catalog,
      telemetry,
      mobilization,
      workforce,
      industry,
      procurement,
      getStationExchange,
      salvageRecovery,
      reprocessingStage,
      miningDemand,
      demandCoverage,

      // This module's own pulse work.
      reconcileAssignments,
      readPilotStock,
      lastGoodStock: () => (stockCacheRuntime.ready ? lastStockSnapshot : null),
      recoverStaleFreightJobs,
      reconcileEstateDeliveryReceipts,
      takeNextPlanningShard,
      listPlanningShards: getRegionalStockShards,
      archiveFinishedState,
      pruneOldState,
      compactFactionCustody,
      processPendingMiningDeposits,
      processPendingDeliveries,
      replenishFactionShipyards,
      finiteDeploymentStockEnabled: () => gates.isEnabled("livingUniverse.corporationStock", config),
      stationTradingEnabled: () => gates.isEnabled("livingEconomy.stationTrading", config),
      // MARKETS LANE D: the bound sell-points API for the station-trading stage (sell-only station views + home share).
      marketSellPoints: (nowMs) => require("../../../_secondary/factionMarkets/sellPoints").createSellPoints({
        root: runtimeState, config, nowMs, markDirty: () => markEconomyMetaDirty() }),
      factionTreasuryEnabled: () => gates.isEnabled("livingEconomy.factionTreasury", config),
      factionSurplusSalesEnabled: () => gates.isEnabled("livingEconomy.factionSurplusSales", config),
      factionLegacySurplusSalesEnabled: () => gates.isEnabled("livingEconomy.factionLegacySurplusSales", config),
      // b25 L1 (market later phase A): hauler imports (on by default) + dead-stock markdown (off by default).
      marketImportsEnabled: () => gates.isEnabled("livingEconomy.marketImports", config),
      // b29 #593-B: cross-faction surplus trade (needs imports), off by default.
      crossFactionTradeEnabled: () => gates.isEnabled("livingEconomy.crossFactionTrade", config),
      deadStockMarkdownEnabled: () => gates.isEnabled("livingEconomy.deadStockMarkdown", config),
      // b26 Card 1: escorted low-sec market pick-ups, on by default.
      marketEscortedRoutesEnabled: () => gates.isEnabled("livingEconomy.marketEscortedRoutes", config),
      // b27 Card 2: pirate pick-ups (needs Card 1's switch); a 0 % daily cash cap means none at all.
      marketPirateHaulersEnabled: () => gates.isEnabled("livingEconomy.marketPirateHaulers", config) &&
        require("../../../_secondary/marketEscortedRoutes")
          .pirateDailyPercent(config.livingEconomyMarketPiratePickupDailyCashPercent) > 0,
      // b27 L7: trade wars (stage 21-marketCampaigns), on by default.
      tradeWarsEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config),
      tradeWarBorderTensionEnabled: () => config.livingEconomyTradeWarBorderTensionEnabled !== false,
      // Market lane B (7 Dec, owner item 3): each widening piece has its own switch while it is being proven.
      tradeWarEconomicTriggerEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarEconomicTriggerEnabled === true,
      tradeWarColdStartEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarColdStartEnabled === true,
      tradeWarBasketGrowthEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarBasketGrowthEnabled === true,
      tradeWarTwoCampaignsEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarTwoCampaignsEnabled === true,
      tradeWarOrderLanesEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarOrderLanesEnabled === true,
      tradeWarShipsEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarShipsEnabled === true,
      tradeWarPhantomBidFloorEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config) &&
        config.livingEconomyTradeWarPhantomBidFloorEnabled === true,
      // Market lane C: the war's visible half (stage 21-tradeWarNotices) and the combat-effect sampler
      // (stage 22-tradeWarCombatSample); notices on by default, the sampler off.
      tradeWarNoticesEnabled: () => gates.isEnabled("livingEconomy.tradeWarNotices", config),
      tradeWarCombatSampleEnabled: () => gates.isEnabled("livingEconomy.tradeWarCombatSample", config),
      marketLowsecPickupPriceLimit: () => require("../../../_secondary/marketEscortedRoutes")
        .priceLimitFactor(config.livingEconomyMarketLowsecPickupPriceLimit),
      // b26 L6a: build to order (stage 21-industry), off by default.
      buildToOrderEnabled,
      settleBuildOrders,
      dropBuildOrders,
      placeBuildToOrderTestBid,
      // The world online clock (server-off time and pulse gaps over a minute do not count): one row read.
      // A stage that changed only meta state (no trade row) marks it here, so the next persist writes it.
      markEconomyMetaDirty,
      getOnlineMs: () => Number(require("../../../gameStore").read("livingCorporationStock", "/factionUsageClock").data?.onlineMs) || 0,
      // b26 TEST-ONLY phase A proof hook (stage 21-phaseAProofHook, auto key): where a docked hauler is.
      getDockedStationID,
      // b22 R2: NPC seed-stock restock (stage 25-npcRestock).
      npcRestockEnabled: () => gates.isEnabled("livingEconomy.npcRestock", config),
      npcRestockConfig: () => require("../../../_secondary/factionMarkets/npcRestock").readConfig(config),
      isEconomyStockKey,
      // Stable anchor: the LU catalog price, else the SDE base price of the type (skillbooks have one).
      referencePrice: (typeID) => Number(catalog.getGood(typeID)?.priceAnchor) ||
        Number(require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.basePrice) || 0,
      shopListPrice: (stationID, typeID) => (
        starterVendor.hasShop(runtimeState && runtimeState.localPricingPolicy) && starterVendor.isShopKey(stationID, typeID)
          ? starterVendor.listPrice(typeID) : 0),
      phantomCeilingOf,
      markNpcRestockDirty,
      markNpcRestockLine: (key) => markEconomyDirty("npcRestockLines", key),
      markNpcRestockLineRemoved: (key) => markEconomyRemoved("npcRestockLines", key),
      factionSellDailyBrokerBudgetPercent,
      factionSurplusCategories,
      factionSurplusBrokerFeeCapPercent,
      // Lane A (markets, 7 Dec 2026): own-need keeps for the new surplus kinds (gas, salvage, planetary) and the
      // industry market line. Absent means 0/no line, never a mint. factoryBatches feeds the C2 bill keep.
      listGasNeedTargets,
      listFactionStockInputNeed,
      factoryBatches: listFactoryBatches,
      computePrice,
      accountFor: corporationID => require(path.join(__dirname, "./livingFactionAccounts")).accountFor(runtimeState.procurement || { corporations: {} }, corporationID),
      processReplacementDemands,
      processCampaignDemands,
      recoverReservingJobs,
      runProduction,
      planStockInputs,
      getStockInputPlan,
      createJobs,
      repriceShortages,
      persistState,
      onPulseCheckpoint: result => { startupPulseCheckpointed = result === true; },
      checkpointOrThrow,

      // The stock seam. ONE spelling of the mutation verb: adjustStock for a row,
      // adjustStocks for a batch. `submitAdjustments` was a third name for
      // adjustStocks, used only by the reprocessing stage, and it is gone.
      getStockRow,
      adjustStock,
      adjustStocks,
      getCorporationStockLedger,
      commitFactionSource,
      markEconomyMetaDirty,
      addEvent,
      markEconomyFullRewrite,
      // #617 A: the named marks a pulse stage uses once the blanket restate is gone. A stage that
      // changes a persisted row calls one of these AFTER the change (see tests/helpers/economyStageDetector.js).
      markEconomyDirty,
      markEconomyRemoved,
      markEconomyTelemetryDirty,
      markEconomyClocksDirty,
      markEconomyMineralPolicyDirty,

      listReplacementRequirements,
      listUncreditedCustodyStock,
      getReprocessing,
      getNpcRefineryEfficiency,
      getOreReprocessingMaxRunsPerPulse,
      getMiningDemandBlockedForMs,

      toFiniteNumber,
      toPositiveInt,

      // The pulse's own bookkeeping, as one call.
      //
      // These five lines were loose statements between the marketReprice and
      // statePersist stages, and their POSITION is load-bearing: persistState writes
      // the lastPulseAtMs this sets, so it has to happen before that stage and after
      // every stage that could still fail. Three of the five assign module-level
      // `let`s a stage file cannot reach, which is why this is one port member
      // rather than five.
      recordPulseSuccess(stockMap, nowMs) {
        runtimeState.lastPulseAtMs = nowMs;
        adoptStockSnapshot(stockMap);
        // lastPulseError and the failure streak are settled by runPulse once every
        // stage, this one included, has had its chance to fail.
        // The pulse stages mutate broadly and are not individually classified yet,
        // so the periodic checkpoint restates every row. Unchanged rows are skipped
        // by the store, so this costs a compare and almost no writes.
        if (pulseBlanketMark) markFullRestate("pulse-blanket");
        else if (++pulsesSinceFullRestate >= fullRestateEveryPulses) {
          pulsesSinceFullRestate = 0;
          markFullRestate("pulse-periodic");
        }
      },
    });
  }

  // Built once, at first use, so the registry can check every stage's `requires`
  // against the real member list when the stage registers rather than when it runs.
  let pulseRegistry = null;
  function getPulseRegistry() {
    if (pulseRegistry === null) {
      const registry = createPulseRegistry({ portKeys: Object.keys(buildPulsePort()) });
      registerPulseStages(registry);
      pulseRegistry = registry;
    }
    return pulseRegistry;
  }

  // The pulse: build the port, then run every registered stage in declared order.
  //
  // The 23 stages that used to be the body of this function are one file each in
  // ./livingEconomyPulseStages/, and the order that used to be the sequence of
  // statements is their `order` field, checked against their declared inputs at
  // registration.
  //
  // The work-budget wrapper is unchanged. `stage` is handed to the registry as
  // `runStage`, so every stage is still timed and still checkpoints after itself.
  async function runPulse(livingState, nowMs) {
    failureAtMs = nowMs;
    // The X-Eve durability breaker gates the whole pulse. addEvent refuses to
    // journal while it is open, and per-item isolation must not be what decides
    // whether stock and ISK settle without their events.
    assertEventProductionAvailable(nowMs);
    const workBudget = createWorkBudget({
      budgetMs: getWorkBudgetMs(),
      honourForce: workBudgetOverrideMs === null,
    });
    workBudget.reportFailure = reportFailure;
    lastStateWrite = null;
    const stage = (name, operation) => workBudget.runStage(name, async () => {
      const result = await operation();
      if (deltaDetector) deltaDetector.check(name, runtimeState);
      await workBudget.checkpoint();
      return result;
    });
    try {
      await workBudget.checkpoint(true);
      const failedStages = await getPulseRegistry().run({
        port: buildPulsePort(),
        livingState,
        nowMs,
        workBudget,
        runStage: stage,
        reportFailure,
      });
      if (failedStages && failedStages.length > 0) {
        // A pulse with a failed stage is a failed pulse: it must not clear the last
        // error or the streak, or a permanently broken stage would never escalate.
        notePulseFailure(`stages failed: ${failedStages.join(", ")}`, null);
        lastPulseError = lastPulseError || `STAGES_FAILED: ${failedStages.join(", ")}`;
      } else {
        lastPulseError = null;
        pulseTiming.consecutivePulseFailures = 0;
      }
    } finally {
      const report = workBudget.finish();
      pulseTiming.lastWorkBudget = report;
      pulseTiming.cooperativeYields += report.yields;
      foldStageSlices(report, nowMs);
    }
  }

  // b30 econ pulse slices Part B (DESIGN-b30-econ-pulse-slices-20261121.md s4): telemetry
  // keeps only the last pulse's work budget, so a long slice in any other pulse was never
  // seen. Every pulse now adds its stage and step slices to counters kept since boot:
  // pulses, slices over 100 ms and over 250 ms, and the longest. One entry per stage or
  // step name (fixed names, capped below), plain numbers.
  const STAGE_SLICE_NAMES_MAX = 256;
  function describeStateWrite(result, batch) {
    const stats = result && result.stats || {};
    let unchangedRows = 0;
    for (const row of Object.values(stats.collections || {})) unchangedRows += toFiniteNumber(row && row.unchanged, 0);
    return {
      fullRewrite: result && typeof result.fullRewrite === "boolean" ? result.fullRewrite : batch.fullRewrite === true,
      totalWrites: toFiniteNumber(stats.totalWrites, 0),
      totalRemovals: toFiniteNumber(stats.totalRemovals, 0),
      unchangedRows,
    };
  }
  function foldStageSlices(report, nowMs) {
    const write = lastStateWrite;
    lastStateWrite = null;
    const slices = pulseTiming.stageSlices || (pulseTiming.stageSlices = {});
    const stages = report && report.stages || {};
    for (const [name, row] of Object.entries(stages)) {
      const sliceMs = Math.max(0, toFiniteNumber(row && row.maximumSliceMs, 0));
      let entry = slices[name];
      if (!entry) {
        if (Object.keys(slices).length >= STAGE_SLICE_NAMES_MAX) continue;
        entry = slices[name] = { pulses: 0, over100: 0, over250: 0, maxSliceMs: 0 };
      }
      entry.pulses += 1;
      if (sliceMs > 100) entry.over100 += 1;
      if (sliceMs > 250) entry.over250 += 1;
      entry.maxSliceMs = Math.max(entry.maxSliceMs, sliceMs);
    }
    // statePersist: the slowest one so far, with the shape of the write it made. The
    // stage is the pulse's last writer, so the last write of the pulse is its own.
    const persist = stages.statePersist;
    if (!persist) return;
    if (write && write.fullRewrite) pulseTiming.statePersistFullRewrites = (pulseTiming.statePersistFullRewrites || 0) + 1;
    const sliceMs = Math.max(0, toFiniteNumber(persist.maximumSliceMs, 0));
    if (pulseTiming.statePersistWorst && sliceMs <= pulseTiming.statePersistWorst.sliceMs) return;
    pulseTiming.statePersistWorst = { sliceMs, atMs: nowMs, wrote: Boolean(write), ...(write || {}) };
  }

  // Counts one failed pulse and escalates once it is clearly not a one-off. A dying
  // pulse silences the supply side (staging, freight settlement and planning,
  // industry, mobilization) while event-driven counters keep moving, so the streak
  // is what the stress sampler tripwires on and what raises the log to ERROR.
  function notePulseFailure(summary, stack) {
    pulseTiming.pulseFailures = Math.min(1_000_000_000, (pulseTiming.pulseFailures || 0) + 1);
    pulseTiming.consecutivePulseFailures = Math.min(1_000_000_000, (pulseTiming.consecutivePulseFailures || 0) + 1);
    if (pulseTiming.consecutivePulseFailures >= 4) {
      log.error(
        `[LivingEconomy] Pulse failed ${pulseTiming.consecutivePulseFailures}x in a row ` +
        `- the living economy is STALLED: ${stack || summary}`,
      );
    }
  }

  function tick(livingState, nowMs = simNow(), options = {}) {
    if (!on("livingEconomy")) {
      return;
    }
    lastTickLivingState = livingState || null;
    initialize(nowMs);
    installWorldPort(options);
    try {
      syncPilotProductionUsage(options.pilotProductionUsage !== undefined
        ? options.pilotProductionUsage : pendingPilotProductionUsage);
    } catch (error) {
      // b24: a pending grant fence (already logged once a minute) ends this tick as before, without
      // a "[LivingModuleHost] livingEconomy tick failed" WARN each tick; the next tick retries it.
      if (!isFencePending(error)) throw error;
      return;
    }
    tickProfiler.section("livingEconomy.syncManufacturers",
      () => syncManufacturerActors(options.authoritativeManufacturerActors, nowMs));
    if (shuttingDown || pulsePromise || nowMs - toFiniteNumber(runtimeState.lastPulseAtMs, 0) < getPulseIntervalMs()) {
      return;
    }
    const pulseStartedAtMs = performance.now();
    startupPulseStateRef = null;
    startupPulseCheckpointed = false;
    pulsePromise = runPulse(livingState, nowMs)
      .then(() => {
        // #452 S1e: orphan ages count completed pulses only; a pulse with a failed stage is a failed pulse.
        if (lastPulseError !== null) return;
        try {
          completeEconomyPulse(nowMs);
          if (runtimeState && startupPulseCheckpointed && !isEventProductionPaused(nowMs)) {
            startupPulseStateRef = new WeakRef(runtimeState);
          }
        } catch (error) { reportFailure("sourceEvent", "orphan-sweep", error); }
      })
      .catch((error) => {
        if (isFencePending(error)) return;
        lastPulseError = error.message;
        // Infrastructure faults are visible too; stage faults never arrive here.
        reportFailure("pulseInfrastructure", "pulse", error);
        notePulseFailure(error.message, error.stack);
        runtimeState.lastPulseAtMs = nowMs;
        markEconomyFullRewrite();
        try { persistState(nowMs); } catch (saveError) { reportFailure("statePersist", "pulse", saveError); }
      })
      .finally(() => {
        const durationMs = Math.max(0, performance.now() - pulseStartedAtMs);
        pulseTiming.completedPulses += 1;
        pulseTiming.totalDurationMs += durationMs;
        pulseTiming.lastDurationMs = durationMs;
        pulseTiming.maxDurationMs = Math.max(pulseTiming.maxDurationMs, durationMs);
        pulsePromise = null;
        // Failures reported outside a pulse carry the real time, not this pulse's.
        failureAtMs = 0;
      });
  }

  function getNextWakeAtMs(nowMs = simNow()) {
    if (!on("livingEconomy")) {
      return Number.POSITIVE_INFINITY;
    }
    initialize(nowMs);
    if (pulsePromise) {
      return nowMs + 1_000;
    }
    const lastPulseAtMs = toFiniteNumber(runtimeState.lastPulseAtMs, 0);
    return lastPulseAtMs > 0
      ? Math.max(nowMs, lastPulseAtMs + getPulseIntervalMs())
      : nowMs;
  }

  // #388: called by the game runtime lifecycle after ticking has stopped and
  // BEFORE the GameStore shutdown flush. No new pulse starts, an in-flight pulse
  // is awaited, and one final durable checkpoint is written, so nothing from the
  // economy reaches the store after it closes.
  // The wait is bounded under the store's 10 s hook timeout; a hung pulse is
  // abandoned (logged) and the final checkpoint is still attempted. Repeat calls
  // share the first run.
  let shutdownPromise = null;
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    // L5 (b29 perf): the Living Universe pass is spread over ticks, so a stop can
    // land between two of its stages. Run the rest of that pass now -- ticking has
    // stopped, this is the lifecycle's next step -- so its finalize persists the
    // population before the economy checkpoints and the store flushes. No new
    // pulse starts in it (shuttingDown is set). No-op without a pass in flight.
    try {
      require("./livingModuleHost").finishDefaultPassInFlight();
    } catch (error) {
      log.warn(`[LivingEconomy] shutdown: finishing the Living Universe pass in flight failed: ${error.message}`);
    }
    shutdownPromise = (async () => {
      const inFlight = pulsePromise;
      let hung = false;
      if (inFlight) {
        let timer = null;
        const waitMs = toFiniteNumber(options.shutdownPulseWaitMs, 5_000);
        hung = await Promise.race([
          inFlight.then(() => false, () => false),
          new Promise((resolve) => { timer = setTimeout(() => resolve(true), waitMs); }),
        ]);
        clearTimeout(timer);
        if (hung) log.warn(`[LivingEconomy] shutdown: pulse still running after ${waitMs}ms, checkpointing without it`);
      }
      // b31 P3b core (B5, R19 L2-5): AFTER the in-flight pulse is awaited (it may stage custody ops until it ends), right before the
      // final checkpoint: an owed stock fence is paid synchronously here, so no mark outlives the shutdown.
      try { getCorporationStockLedger().dropOwedMark?.(); }
      catch (error) { log.warn(`[LivingEconomy] shutdown: owed stock fence failed: ${error.message}`); }
      if (!runtimeState) return { checkpointed: false, hung };
      markFullRestate("shutdown");
      return { checkpointed: persistState(simNow(), { force: true, durable: true, caller: "economy.shutdown" }) === true, hung };
    })();
    return shutdownPromise;
  }

  function forcePulse(livingState, nowMs = simNow(), options = {}) {
    initialize(nowMs);
    runtimeState.lastPulseAtMs = 0;
    tick(livingState, nowMs, options);
    return getStatus();
  }

  // The three collection projections moved to livingEconomyInspector.js, where
  // they are pure `(state, nowMs)` reads testable from a state literal. These
  // wrappers keep the runtime's own callers and its exported surface unchanged.
  function summarizeReplacementPipeline(nowMs = simNow()) {
    return inspector.summarizeReplacementPipeline(runtimeState, nowMs);
  }

  function summarizeFreightPipeline(nowMs = simNow()) {
    return inspector.summarizeFreightPipeline(runtimeState, nowMs);
  }

  function summarizeRuntimeCollections(nowMs = simNow()) {
    return inspector.summarizeRuntimeCollections(runtimeState, nowMs);
  }

  function getStockCacheStatus(nowMs = simNow()) {
    const shard = getRegionalStockShards()[
      stockCacheRuntime.reconcileRegionIndex % Math.max(1, getRegionalStockShards().length)
    ] || null;
    const currentRegion = getRegionalStockShards().find(
      (entry) => Number(entry.regionID) === Number(stockCacheRuntime.currentRegionID),
    ) || shard;
    return {
      ready: stockCacheRuntime.ready,
      rows: lastStockSnapshot.size,
      catalogKeys: getCatalogStockKeys().length,
      regions: getRegionalStockShards().length,
      dirtyKeys: stockCacheRuntime.dirtyKeys.size,
      currentRegionID: currentRegion ? currentRegion.regionID : null,
      currentRegionName: currentRegion ? currentRegion.regionName : null,
      reconcileRegionIndex: stockCacheRuntime.reconcileRegionIndex,
      reconcileKeyIndex: stockCacheRuntime.reconcileKeyIndex,
      reconcileBatchSize: getStockReconcileBatchSize(),
      bootstrapBatchSize: getStockBootstrapBatchSize(),
      bootstrapStartedAtMs: stockCacheRuntime.bootstrapStartedAtMs,
      bootstrapCompletedAtMs: stockCacheRuntime.bootstrapCompletedAtMs,
      lastReconcileAtMs: stockCacheRuntime.lastReconcileAtMs,
      lastFullReconcileAtMs: stockCacheRuntime.lastFullReconcileAtMs,
      fullReconcileAgeMs: stockCacheRuntime.lastFullReconcileAtMs > 0
        ? Math.max(0, nowMs - stockCacheRuntime.lastFullReconcileAtMs)
        : null,
      targetFullReconcileMs: getFullStockReconcileMs(),
      automaticRegionalStock: {
        ...stockCacheRuntime.automaticRegionalStock,
      },
      metrics: { ...stockCacheRuntime.metrics },
    };
  }

  function getStatus() {
    initialize();
    const telemetryState = telemetry.normalizeTelemetryState(runtimeState.telemetry);
    const procurementStatus = procurement.getStatus(runtimeState);
    const industryStatus = industry.getStatus(runtimeState);
    const collections = summarizeRuntimeCollections(simNow());
    return {
      enabled: on("livingEconomy"),
      catalogRevision: CATALOG_REVISION,
      stations: catalog.STATIONS.length,
      goods: catalog.GOODS.length,
      routes: catalog.FREIGHT_ROUTES.length,
      activeJobs: collections.activeJobs,
      jobStatuses: collections.jobStatuses,
      pendingMiningDeposits: collections.pendingMiningDeposits,
      heldMiningDeposits: collections.heldMiningDeposits,
      freight: collections.freight,
      metrics: { ...runtimeState.metrics },
      mobilization: mobilization.getStatus(),
      lastPulseAtMs: runtimeState.lastPulseAtMs,
      lastPulseError,
      stageFailures: require("../../../_secondary/economyFailureIsolation").snapshotFailures(runtimeState),
      pulseTiming: {
        ...pulseTiming,
        averageDurationMs: pulseTiming.completedPulses > 0
          ? pulseTiming.totalDurationMs / pulseTiming.completedPulses
          : 0,
      },
      stockRows: lastStockSnapshot.size,
      stockCache: getStockCacheStatus(),
      routePlanning: {
        cachedOpportunities: routePlanningRuntime.opportunities.length,
        lastBuiltAtMs: routePlanningRuntime.lastBuiltAtMs,
        lastDurationMs: routePlanningRuntime.lastDurationMs,
        maximumDurationMs: routePlanningRuntime.maximumDurationMs,
        builds: routePlanningRuntime.builds,
        intervalMs: getRoutePlanningIntervalMs(),
        lastPlanningRegionID: routePlanningRuntime.lastPlanningRegionID,
        freightRepositions: {
          active: Math.max(
            0,
            toPositiveInt(runtimeState.metrics.freightRepositionsAssigned, 0) -
              toPositiveInt(runtimeState.metrics.freightRepositionsCompleted, 0) -
              toPositiveInt(runtimeState.metrics.freightRepositionsAbandoned, 0),
          ),
          maximumActive: getMaxActiveRepositions(),
          maximumPerPulse: getMaxRepositionsPerPulse(),
          maximumPerSource: FREIGHT_REPOSITION_MAX_PER_SOURCE,
          assignedLastPulse:
            routePlanningRuntime.repositionsAssignedLastPulse,
          replacementSharePercent: getReplacementFreightShare() * 100,
          replacementMaximumPerSource:
            getReplacementRepositionMaxPerSource(),
          cooldownMs: getFreightRepositionCooldownMs(),
        },
      },
      marketBatches: { ...marketBatchRuntime },
      // #255: treasuries, money sources, open asks and blockers per faction.
      factionMarkets: require("../../../_secondary/factionMarkets/projection").summarizeFactionMarkets(runtimeState, simNow(),
        { employerOf: require(path.join(__dirname, "./factionProductionOwners")).getEmployer }),
      stockInputs: stockInputs.summarize(stockInputPlan),
      telemetry: {
        intervalMs: telemetryState.intervalMs,
        snapshots: telemetryState.snapshots.length,
        lastSnapshotAtMs: telemetryState.lastSnapshotAtMs,
      },
      eventBridge: getXEveEventBridge().getStatus({
        nowMs: simNow(),
        journalRows: Array.isArray(runtimeState.events) ? runtimeState.events.length : 0,
      }),
      procurement: procurementStatus,
      salvage: salvageRecovery.getStatus(runtimeState),
      industry: industryStatus,
      replacements: collections.replacements,
      campaignSupply: collections.campaignSupply,
      demandCoverage: demandCoverage.getStatus(runtimeState),
      oreReprocessing: reprocessingStage.getStatus(runtimeState),
      miningDemand: miningDemand.getStatus(runtimeState),
    };
  }

  /**
   * The mining demands the economy is currently carrying, for whoever is going to
   * fly them.
   *
   * The mission layer lives on the secondary seam and is off by default, so it
   * polls this rather than being called: the economy files a demand when a line
   * has been blocked long enough to be worth a mining trip, and a mission service
   * that is running claims one with `resolveMiningDemand`. Nothing here knows or
   * cares whether anybody is listening.
   */
  function listOpenMiningDemands() {
    initialize();
    return miningDemand.listOpenDemands(runtimeState);
  }

  /**
   * How a mission service claims, renews or closes one of those demands. Writing
   * a mission ID onto a demand is what stops the next pulse filing it again;
   * closing it is what lets a still-blocked line ask a second time.
   */
  function resolveMiningDemand(demandID, patch = {}, nowMs = simNow()) {
    return resolveMiningDemands([{ demandID, patch }], nowMs)[0];
  }

  // One synchronous pump pass has one persistence boundary. The existing
  // dirty-state machinery retains failed writes for the next retry.
  function resolveMiningDemands(updates, nowMs = simNow()) {
    if (updates.length === 0) return [];
    initialize(nowMs);
    const results = [];
    let changed = false;
    try {
      for (const { demandID, patch = {} } of updates) {
        const result = miningDemand.resolveDemand(runtimeState, demandID, patch, nowMs);
        results.push(result);
        if (result.success) {
          markEconomyMetaDirty();
          changed = true;
        }
      }
    } finally {
      if (changed) persistState(nowMs);
    }
    return results;
  }

  function getEventJournal(limit = X_EVE_MAX_EVENT_ROWS) {
    initialize();
    const maximumRows = X_EVE_MAX_EVENT_ROWS;
    const boundedLimit = Math.max(1, Math.min(
      maximumRows,
      toPositiveInt(limit, maximumRows),
    ));
    const stored = stateStore.readSourceJournal({ strict: true });
    if (
      stored.exists &&
      stored.sourceEpochMs === toPositiveInt(runtimeState.createdAtMs, 0)
    ) {
      return {
        sourceEpochMs: stored.sourceEpochMs,
        maximumRows,
        events: stored.events.slice(-boundedLimit),
      };
    }
    return {
      sourceEpochMs: toPositiveInt(runtimeState.createdAtMs, 0),
      maximumRows,
      events: JSON.parse(JSON.stringify(
        (Array.isArray(runtimeState.events) ? runtimeState.events : []).slice(-boundedLimit),
      )),
    };
  }

  function rekeySourceJournalEvents(replacements = {}, options = {}) {
    const nowMs = Math.max(0, Math.trunc(toFiniteNumber(options.nowMs, simNow())));
    initialize(nowMs);
    const stored = stateStore.readSourceJournal({ strict: true });
    const sourceEpochMs = toPositiveInt(stored && stored.sourceEpochMs, 0);
    const expectedSourceEpochMs = toPositiveInt(options.sourceEpochMs, 0);
    if (!stored.exists || !sourceEpochMs ||
        (expectedSourceEpochMs > 0 && expectedSourceEpochMs !== sourceEpochMs)) {
      return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_REKEY_EPOCH_MISMATCH" };
    }

    const entries = Object.entries(
      replacements && typeof replacements === "object" && !Array.isArray(replacements)
        ? replacements
        : {},
    );
    if (entries.length <= 0) {
      return { success: true, rekeyed: 0, sourceEpochMs };
    }
    const sourceIDs = new Set(stored.events.map((event) => String(event.eventID || "")));
    const targetIDs = new Set();
    for (const [sourceID, targetIDValue] of entries) {
      const targetID = String(targetIDValue || "");
      if (!/^LEE-\d{8,}$/.test(sourceID) || !/^LEE-\d{8,}$/.test(targetID) ||
          sourceID === targetID || !sourceIDs.has(sourceID) || sourceIDs.has(targetID) ||
          targetIDs.has(targetID)) {
        return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_REKEY_INVALID" };
      }
      targetIDs.add(targetID);
    }

    const replacementByID = new Map(entries.map(([sourceID, targetID]) => [
      sourceID,
      String(targetID),
    ]));
    const rewritten = stored.events
      .map((event) => {
        const eventID = replacementByID.get(event.eventID);
        return eventID ? { ...JSON.parse(JSON.stringify(event)), eventID } : event;
      })
      .sort((left, right) => (
        Number(String(left.eventID || "").replace(/^LEE-/, "")) -
        Number(String(right.eventID || "").replace(/^LEE-/, ""))
      ));
    const nextEventNumber = Math.max(
      toPositiveInt(runtimeState.nextEventNumber, 1),
      toPositiveInt(stored.nextEventNumber, 1),
      rewritten.reduce((maximum, event) => (
        Math.max(maximum, Number(String(event.eventID).replace(/^LEE-/, "")) + 1)
      ), 1),
    );
    const replacement = stateStore.replaceSourceJournal({
      createdAtMs: sourceEpochMs,
      nextEventNumber,
      events: rewritten,
    }, {
      durable: true,
      nowMs,
    });
    if (!replacement || replacement.success !== true) {
      return {
        success: false,
        errorMsg: replacement && replacement.errorMsg ||
          "LIVING_ECONOMY_SOURCE_REKEY_PERSIST_FAILED",
      };
    }

    // The durable journal lands first. If the shorter split-state ring cannot
    // be staged, the next boot takes the journal as authority and finishes the
    // repair without reintroducing the retired ID.
    runtimeState.events = rewritten.slice(-X_EVE_RUNTIME_EVENT_ROWS);
    runtimeState.nextEventNumber = nextEventNumber;
    markEconomyMetaDirty();
    if (!persistState(nowMs, { force: true })) {
      return { success: false, errorMsg: "LIVING_ECONOMY_SOURCE_REKEY_STATE_STAGE_FAILED" };
    }
    log.warn(
      `[LivingEconomy] Reassigned ${entries.length} source event ID(s) after ` +
        `an X-Eve receipt identity conflict.`,
    );
    return {
      success: true,
      rekeyed: entries.length,
      replacements: Object.fromEntries(entries),
      sourceEpochMs,
      nextEventNumber,
    };
  }

  function formatStatus() {
    const status = getStatus();
    const statuses = Object.entries(status.jobStatuses)
      .sort((left, right) => right[1] - left[1])
      .map(([name, count]) => `${name} ${count}`)
      .join(", ");
    const setAsideRuns = status.oreReprocessing.byStatus.adjustment_conflict || 0;
    const waitingRuns = status.oreReprocessing.oreTakenWaiting;
    const setAsideJobs = status.industry.statuses.adjustment_conflict || 0;
    const heldWork = [
      setAsideRuns ? `${setAsideRuns} refinery run(s) set aside` : "",
      waitingRuns ? `${waitingRuns} refinery run(s) with ore taken and not all minerals delivered for over 1 h` : "",
      setAsideJobs ? `${setAsideJobs} factory job(s) set aside` : "",
    ].filter(Boolean).join(", ");
    return [
      `Living economy is ${status.enabled ? "enabled" : "disabled"}: ${status.stations} regional stations, ${status.goods} basic goods, ${status.routes} authored fallback routes plus dynamic pathfinding.`,
      `Jobs active ${status.activeJobs}/${getMaxActiveJobs()}${statuses ? ` (${statuses})` : ""}.`,
      `Delivered ${status.metrics.jobsDelivered || 0}, lost ${status.metrics.jobsLost || 0}, produced ${(status.metrics.unitsProduced || 0).toLocaleString("en-US")} manufactured units, refined ${(status.metrics.mineralUnitsRefined || 0).toLocaleString("en-US")} mineral/ice-product units from ${status.metrics.miningDepositsDelivered || 0} miner return(s), moved ${Number(status.metrics.cargoVolumeDeliveredM3 || 0).toLocaleString("en-US", { maximumFractionDigits: 1 })} m3 in ${(status.metrics.unitsDelivered || 0).toLocaleString("en-US")} freight units.`,
      `Shadow accounting: miners ${Number(status.metrics.minerGrossMarketValue || 0).toLocaleString("en-US")} ISK gross value; traders spent ${Number(status.metrics.traderSpend || 0).toLocaleString("en-US")} ISK, received ${Number(status.metrics.traderRevenue || 0).toLocaleString("en-US")} ISK, gross margin ${Number(status.metrics.traderGrossMargin || 0).toLocaleString("en-US")} ISK. Telemetry has ${status.telemetry.snapshots} snapshot(s) at ${Math.round(status.telemetry.intervalMs / 60_000)}-minute intervals.`,
      `Procurement: ${status.procurement.openOrders} funded corporation buy orders, ${Number(status.procurement.cashISK || 0).toLocaleString("en-US")} ISK cash, ${Number(status.procurement.escrowISK || 0).toLocaleString("en-US")} ISK in escrow, ${Number(status.procurement.spentISK || 0).toLocaleString("en-US")} ISK spent.`,
      `Salvage recovery: ${status.salvage.activeJobs} active crew(s), ${status.metrics.salvageWrecksRecovered || 0} wreck(s) recovered, ${status.metrics.salvageWrecksClaimedByPlayers || 0} claimed first by players, and ${Number(status.metrics.salvageUnitsRecovered || 0).toLocaleString("en-US")} material units returned to regional stock.`,
      `Industry: ${status.industry.activeJobs} active blueprint job(s), ${status.industry.jobsCompleted} completed, ${Number(status.industry.inputUnitsConsumed || 0).toLocaleString("en-US")} mineral units consumed, ${Number(status.industry.outputUnitsProduced || 0).toLocaleString("en-US")} finished units produced.`,
      ...(heldWork ? [`Held work: ${heldWork}.`] : []),
      `Replacement demand: ${status.replacements.pending} pending, ${status.replacements.fulfilled} fulfilled; ${status.metrics.replacementHullLosses || 0} hull losses have requested ${(status.metrics.replacementUnitsRequested || 0).toLocaleString("en-US")} hull/module/ammunition units worth ${Number(status.metrics.replacementValueISK || 0).toLocaleString("en-US")} ISK.`,
      `Replacement freight: ${status.freight.replacementPriority.activeJobs} active job(s), ${status.freight.replacementPriority.jobsAssigned} assigned and ${status.freight.replacementPriority.jobsDelivered} delivered; route recovery has repaired ${status.freight.recovery.routesRecovered}, replanned ${status.freight.recovery.routesReplanned}, safely unloaded ${status.freight.recovery.unloads}, and has ${status.freight.recovery.activeIssues} active issue(s).`,
      `Demand coverage: ${status.demandCoverage.requirements} open requirement line(s); ${status.demandCoverage.byStatus.awaiting_inputs || 0} awaiting factory-input freight, ${status.demandCoverage.byStatus.blocked_inputs || 0} blocked by exhausted inputs, ${status.demandCoverage.byStatus.awaiting_production || 0} ready for production, ${status.demandCoverage.byStatus.in_production || 0} in production, ${status.demandCoverage.byStatus.awaiting_freight || 0} awaiting output freight, and ${status.demandCoverage.byStatus.awaiting_faction_import || 0} awaiting scarce faction imports.`,
      `Pulse timing: last ${status.pulseTiming.lastDurationMs.toFixed(2)} ms, average ${status.pulseTiming.averageDurationMs.toFixed(2)} ms, max ${status.pulseTiming.maxDurationMs.toFixed(2)} ms.`,
      `Regional stock cache: ${status.stockCache.ready ? "ready" : "warming"}, ${status.stockCache.rows.toLocaleString("en-US")}/${status.stockCache.catalogKeys.toLocaleString("en-US")} rows represented, ${status.stockCache.dirtyKeys} dirty key(s), reconciling ${status.stockCache.currentRegionName || "unassigned"} in ${status.stockCache.reconcileBatchSize}-row slices.`,
      status.lastPulseError ? `Last pulse error: ${status.lastPulseError}.` : "Market link is healthy.",
    ].join(" ");
  }

  function formatJobs(limit = 8) {
    initialize();
    const active = Object.values(runtimeState.jobs)
      .filter(isActiveJob)
      .sort((left, right) => toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0))
      .slice(0, Math.max(1, toPositiveInt(limit, 8)));
    if (active.length <= 0) {
      return "No active living-economy freight jobs. The next market pulse will create work when a station has a shortage and a carrier is docked at a valid source.";
    }
    return active.map((job) => {
      const source = catalog.getStation(job.sourceStationID);
      const destination = catalog.getStation(job.destinationStationID);
      return `${job.jobID} ${job.status}: ${Number(job.quantity).toLocaleString("en-US")} ${job.typeName} | ${source ? source.name : job.sourceStationID} -> ${destination ? destination.name : job.destinationStationID} | ${job.logisticsClass || "legacy"} ${Math.round(toFiniteNumber(job.capacityUtilization, 0) * 100)}% load, ${job.riskBand || "highsec"}${job.dynamicRoute ? `, ${job.jumps || 0} jumps / ~${Math.round(toFiniteNumber(job.estimatedTravelMinutes, 0))} min` : ""}${job.procurementOrderID ? `, fulfilling buy order ${job.procurementOrderID}` : ""} | ${job.assignedFlightID}`;
    }).join("; ");
  }

  function formatProcurement(limit = 12) {
    initialize();
    const status = procurement.getStatus(runtimeState);
    const orders = procurement.listOpenOrders(runtimeState)
      .sort((left, right) => (
        toFiniteNumber(right.escrowISK, 0) - toFiniteNumber(left.escrowISK, 0)
      ))
      .slice(0, Math.max(1, toPositiveInt(limit, 12)));
    const summary =
      `NPC procurement has ${status.openOrders} funded buy orders across ${status.corporations} corporation(s): ` +
      `${Number(status.cashISK || 0).toLocaleString("en-US")} ISK cash, ` +
      `${Number(status.escrowISK || 0).toLocaleString("en-US")} ISK escrow, ` +
      `${Number(status.spentISK || 0).toLocaleString("en-US")} ISK spent.`;
    if (orders.length <= 0) return summary;
    return `${summary} ` + orders.map((order) => {
      const station = catalog.getStation(order.stationID);
      return `${order.orderID}: ${Number(order.remainingQuantity).toLocaleString("en-US")} ${order.typeName} @ ${Number(order.price).toLocaleString("en-US")} ISK, ${station ? station.name : order.stationID}`;
    }).join("; ");
  }

  // Market lane C: /tradewars, the player-facing list. Read-only and cheap: the same projection the
  // Monitor card reads (factionMarkets/warStatus.js), with the region and goods names this catalog holds.
  // The score is units the market actually moved for the campaign (players buying the war asks, players
  // selling into the premium bids) -- it is not ISK and nothing here can spend. The wording lives in the
  // pure factionMarkets/tradeWarText.js, so every line the player reads is tested without a live runtime.
  function formatTradeWars(limit = 8) {
    initialize();
    const wars = require("../../../_secondary/factionMarkets/warStatus").summarizeTradeWars(runtimeState, simNow());
    const regionName = new Map();
    for (const station of catalog.STATIONS) {
      const id = Number(station.regionID) || 0;
      if (id && !regionName.has(id)) regionName.set(id, String(station.regionName || ""));
    }
    return require("../../../_secondary/factionMarkets/tradeWarText").formatTradeWars(wars, {
      limit,
      regionNameOf: regionID => regionName.get(Math.max(0, Math.trunc(Number(regionID) || 0))) || "",
      goodName: typeID => String((catalog.getGood(typeID) || {}).name || `type ${typeID}`),
    });
  }

  // Market lane C measurement: the war side of one combat-effect sample (open campaigns, goods, spend),
  // read from the same state the campaigns engine keeps. No store, no status walk.
  function getTradeWarSummary() {
    initialize();
    return require("../../../_secondary/factionMarkets/warStatus").summarizeWarSpend(runtimeState);
  }

  function formatIndustry(limit = 12) {
    initialize();
    return industry.format(runtimeState, limit);
  }

  function formatLosses(limit = 12) {
    initialize();
    const demands = Object.values(runtimeState.replacementDemands || {})
      .sort((left, right) => toFiniteNumber(right.createdAtMs, 0) - toFiniteNumber(left.createdAtMs, 0));
    const pending = demands.filter((demand) => String(demand.status || "") === "pending").length;
    const fulfilled = demands.filter((demand) => String(demand.status || "") === "fulfilled").length;
    const summary = `Living losses: ${demands.length} replacement demand(s), ${pending} pending and ${fulfilled} fulfilled; ${Number(runtimeState.metrics.replacementValueISK || 0).toLocaleString("en-US")} ISK of governed hulls/fittings requested.`;
    if (demands.length <= 0) return `${summary} No encounter losses have reached the economy yet.`;
    return `${summary} ` + demands.slice(0, Math.max(1, toPositiveInt(limit, 12))).map((demand) => {
      const station = catalog.getStation(demand.stationID);
      const fulfilledUnits = Object.values(demand.fulfilledQuantities || {}).reduce(
        (sum, quantity) => sum + toPositiveInt(quantity, 0),
        0,
      );
      return `${demand.demandID} ${demand.status}: ${demand.shipName}, ${fulfilledUnits}/${demand.requestedUnits} replacement units at ${station ? station.name : demand.stationID} (${demand.encounterID})`;
    }).join("; ");
  }

  function formatStations() {
    initialize();
    if (lastStockSnapshot.size <= 0) {
      return "No station stock snapshot is loaded yet. Wait for the first living-economy pulse.";
    }
    return catalog.STATIONS.map((station) => {
      let targetUnits = 0;
      let stockUnits = 0;
      let stockedTypes = 0;
      let targetTypes = 0;
      for (const good of catalog.GOODS) {
        const target = catalog.getTargetQuantity(station, good);
        if (target <= 0) {
          continue;
        }
        targetTypes += 1;
        targetUnits += target;
        const quantity = toPositiveInt(getStockRow(lastStockSnapshot, station.stationID, good.typeID).quantity, 0);
        stockUnits += Math.min(target, quantity);
        if (quantity > 0) {
          stockedTypes += 1;
        }
      }
      const fillPercent = targetUnits > 0 ? Math.round((stockUnits / targetUnits) * 100) : 0;
      return `${station.name} [${station.hubTier || "local"}]: ${stockedTypes}/${targetTypes} types, ${fillPercent}% target fill`;
    }).join("; ");
  }

  // ---------------------------------------------------------------------------
  // The industry projection: the gather-to-build chain, grouped by the
  // corporation that owns the station.
  //
  // A pure read over runtimeState, the catalog and the stock snapshot. It returns
  // IDs and never names a corporation, because this module has no business
  // reaching for the corporation table -- the operator tool joins the name on.
  //
  // Two shapes in one call, for the reason the panel has two: the summary is one
  // row per canonical faction and is polled every few seconds, while detail is
  // selected by faction with an optional corporation-attribution drill-down.
  // Building all faction detail every poll would put every station's stock on
  // the wire to draw a dozen headline numbers.
  // ---------------------------------------------------------------------------

  // Which side of the chain a good sits on. Everything a faction plan *spends*
  // counts as material; everything its factories *finish* counts as product.
  // Ore and ice are materials even though a miner brings them in, because
  // procurement bids for them and industry consumes them.
  // Legal station and job ownership remains corporation-attributed even though
  // planning and station-local availability are reduced by faction.
  // Rows with no stock and no target are dropped: a station that was never asked
  // to hold Megacyte holding none of it is not a finding.
  /**
   * The gather-to-build chain, one row for each canonical faction, plus full
   * faction detail and an optional corporation attribution drill-down.
   *
   * `options.factionID` selects faction detail and `options.corporationID`
   * narrows legal attribution within it. `options.buildLogLimit`,
   * `options.activeLimit` and `options.depositLimit` bound the three lists; the
   * defaults are a screenful each.
   */
  function getIndustrySourceRevision(nowMs = simNow()) {
    const enabled = on("livingEconomy");
    if (enabled) initialize(nowMs);
    const factionStock = enabled && typeof getCorporationStockLedger().getIndustryRevision === "function"
      ? getCorporationStockLedger().getIndustryRevision()
      : { state: "unavailable", revision: 0, reason: "faction stock revision is unavailable" };
    return {
      economy: industryProjectionRevision,
      factionStock: toPositiveInt(factionStock.revision, 0),
      factionStockState: String(factionStock.state || "unavailable"),
      population: industryProjectionRevision,
      pilotProductionUsage: pilotProductionUsage?.revision || 0,
      facilities: CATALOG_REVISION,
      permissions: inspector.factionIndustryContractRevision,
      summaryWindow: Math.floor(nowMs / 86_400_000),
      marketStock: [
        stockCacheRuntime.ready === true ? 1 : 0,
        toPositiveInt(stockCacheRuntime.bootstrapCompletedAtMs, 0),
        toPositiveInt(stockCacheRuntime.metrics && stockCacheRuntime.metrics.knownMutationsApplied, 0),
      ].join(":"),
    };
  }

  // LU Monitor's Market view (faction-market Phase 0). Built only when the bridge
  // asks, from what this process already holds: the pilot stock cache (never
  // refreshed for this), station-local faction balances, station trades and
  // procurement orders. Never part of getStatus or a pulse; the bridge retains
  // the answer for at most a minute. A source this process cannot read is
  // reported unavailable and passed as missing, never as an empty world.
  // `options.stationID` narrows the catalog to that one station, for the
  // per-item drill-down: the same projection over one station's goods.
  // #355: the per-listing broker fee cap, a percent of spendable cash. A value
  // outside (0, 100] falls back to the default of 1 rather than switching the cap off.
  function factionSurplusBrokerFeeCapPercent() {
    const percent = Number(config.livingEconomyFactionSurplusBrokerFeeCapPercent);
    return percent > 0 && percent <= 100 ? percent : 1;
  }

  // b22 C3 section 4: what surplus selling may list once its switch is on (default datacores only in the b22
  // fallback; the shipped list is all eight kinds). Lane A (7 Dec 2026): gas, salvage and planetary are configured
  // like the other kinds but only become listable while their own switch is on, so the category list can ship with
  // them and the coordinator turns each on without editing config.
  function factionSurplusCategories() {
    return require("../../../_secondary/factionMarkets").surplusCategories(config.livingEconomyFactionSurplusCategories,
      id => gates.isEnabled(id, config));
  }

  // b22 C3: the ONE daily broker budget of both sell paths (the old branch and surplus sales), a percent
  // of spendable cash per faction and day. A value outside 0-1 falls back to the old b21.x key
  // (livingEconomyFactionLegacySellDailyBrokerBudgetPercent), then to the default of 0.25, never to "no budget".
  function factionSellDailyBrokerBudgetPercent() {
    return require("../../../_secondary/factionMarkets/brokerBudget").resolvePercent(config);
  }

  // Phantom bids wait for the economy state to be loaded. (There is no starter-seed cleanup any more.)
  function isStarterSeedCleanupSettled() {
    if (!on("livingEconomy")) return true;
    return Boolean(initialized && runtimeState);
  }

  function readPhantomBidsBlock(nowMs) {
    try {
      return require("../../../_secondary/phantomBids/server").getBlock(nowMs);
    } catch (error) {
      return { enabled: false, state: "unavailable", reason: String(error && error.message || error) };
    }
  }

  // #578 (TickGap): the Monitor's world market build is ~1 s of game-thread time when run in one piece. `prepareMarketSnapshot` does the
  // small, immediate part (the input maps, the flags) and hands back how to finish; `getMarketSnapshot` finishes it in one go (every
  // existing caller), `getMarketSnapshotSliced` finishes it in time slices (the Monitor's world read) and resolves to the same answer.
  function getMarketSnapshot(options = {}) {
    const prepared = prepareMarketSnapshot(options);
    if (prepared.early) return prepared.early;
    return prepared.finish(require("../../../_secondary/factionMarkets/snapshot").buildMarketSnapshot(prepared.input, options.limits || {}));
  }

  async function getMarketSnapshotSliced(options = {}) {
    const prepared = prepareMarketSnapshot(options);
    if (prepared.early) return prepared.early;
    const generation = stockCacheGeneration;
    const { buildMarketSnapshotSteps } = require("../../../_secondary/factionMarkets/snapshot");
    const built = await require("../../../_secondary/slicedRun").runSliced(buildMarketSnapshotSteps(prepared.input, options.limits || {}),
      { phase: ["luMonitor.market", "worldSlice"] }); // LU JOB M3: each turn named in the performance capture
    const answer = prepared.finish(built.value);
    answer.slices = { turns: built.turns, maxTurnMs: built.maxTurnMs, maxTurnCpuMs: built.maxTurnCpuMs, cpuMs: built.cpuMs };
    // One line per world build (a build is at most one in 3 minutes): the longest turn is the number that says whether the slicing works.
    if (built.maxTurnMs <= 100) log.info(`[LivingEconomy] market world build: ${built.turns} turns, longest ${Math.round(built.maxTurnMs)} ms (thread cpu ${Math.round(built.maxTurnCpuMs)} ms; whole build ${Math.round(built.cpuMs)} ms)`);
    if (built.maxTurnMs > 100) log.warn(`[LivingEconomy] market world build: one of ${built.turns} turns held the thread ${Math.round(built.maxTurnMs)} ms (thread cpu ${Math.round(built.maxTurnCpuMs)} ms; ran through ${(built.maxTurnPhases || []).join(",")}; whole build ${Math.round(built.cpuMs)} ms)`);
    // The stock map was cleared/replaced, or the stock cache was not ready, while this build ran: the answer is true to nothing settled.
    if (generation !== stockCacheGeneration || stockCacheRuntime.ready !== true) answer.stockUnsettled = true;
    return answer;
  }

  function prepareMarketSnapshot(options = {}) {
    const nowMs = toPositiveInt(options.nowMs, simNow());
    if (!on("livingEconomy")) return { early: { running: false, reason: "the living economy is off" } };
    initialize(nowMs);
    const stationID = toPositiveInt(options.stationID, 0);
    let marketCatalog = catalog;
    if (stationID) {
      const station = catalog.STATIONS.find((row) => Number(row.stationID) === stationID);
      if (!station) return { early: { running: true, nowMs, snapshot: null, reason: "that station is not an economy station" } };
      marketCatalog = {
        STATIONS: [station],
        TRADE_GOODS: catalog.TRADE_GOODS,
        getTargetQuantity: (row, good) => catalog.getTargetQuantity(row, good),
      };
    }
    const sources = {
      publicStock: stockCacheRuntime.ready === true
        ? { state: "available", reason: null }
        : { state: "unavailable", reason: "the market stock cache is still loading" },
      factionStock: { state: "available", reason: null },
    };
    let factionBalances = null, datacoreSources = [];
    try {
      factionBalances = getCorporationStockLedger().factionResources.listBalances();
      datacoreSources = getCorporationStockLedger().factionResources.listExoticSources().filter(row => row?.lane === "datacore");
    } catch (error) {
      sources.factionStock = { state: "unavailable", reason: `faction stock could not be read: ${error.message}` };
    }
    const input = {
      catalog: marketCatalog,
      stockMap: sources.publicStock.state === "available" ? lastStockSnapshot : null,
      factionBalances,
      stationTrades: runtimeState.stationTrades,
      buyingSkips: runtimeState.stationTradingBuyingSkips,
      brokerBudgetDays: runtimeState.stationTradingLegacyBrokerDays,
      datacoreSources,
      procurementOrders: runtimeState.procurement && runtimeState.procurement.orders,
      factionAccounts: runtimeState.procurement && runtimeState.procurement.factions,
      employerOf: require(path.join(__dirname, "./factionProductionOwners")).getEmployer,
      // The phantom-bid service's Monitor block (null when it never started); the one-station
      // drill-down does not need it.
      phantomBids: stationID ? null : readPhantomBidsBlock(nowMs),
      nowMs,
    };
    // #355: which trading switches are really on once their prerequisites are applied.
    const flags = { stationTrading: on("livingEconomy.stationTrading"), surplusSales: on("livingEconomy.factionSurplusSales"),
      legacySurplusSales: on("livingEconomy.factionLegacySurplusSales"),
      orderExpiry: on("livingEconomy.factionOrderExpiry"), treasury: on("livingEconomy.factionTreasury"),
      surplusBrokerFeeCapPercent: factionSurplusBrokerFeeCapPercent(),
      npcRestock: on("livingEconomy.npcRestock"),
      // b25 L1 (market later phase A): imports and dead-stock markdown, resolved with their prerequisites.
      marketImports: on("livingEconomy.marketImports"), deadStockMarkdown: on("livingEconomy.deadStockMarkdown"),
      // b26 Card 1: escorted low-sec pick-ups, resolved with station trading.
      marketEscortedRoutes: on("livingEconomy.marketEscortedRoutes"),
      // b27 Card 2: pirate pick-ups, resolved with Card 1's switch.
      marketPirateHaulers: on("livingEconomy.marketPirateHaulers"),
      // b29 #593-B: cross-faction surplus trade, resolved with market imports.
      crossFactionTrade: on("livingEconomy.crossFactionTrade") };
    // b22 R2: the restock row (cursor, pass time, counts); null while the switch is off.
    const npcRestock = flags.npcRestock
      ? require("../../../_secondary/factionMarkets/npcRestock").monitorRow(runtimeState.npcRestock, nowMs, require("../../../_secondary/factionMarkets/npcRestock").trackedCount(runtimeState.npcRestockLines || (runtimeState.npcRestockLines = {}))) : null;
    // b25 L1: two existing counters, read only while either L1 switch is on (absent otherwise; no scan).
    const marketL1 = flags.marketImports || flags.deadStockMarkdown || flags.marketEscortedRoutes ? {
      importsStarted: Number(runtimeState.metrics?.marketImportsStarted) || 0,
      markdownSteps: Number(runtimeState.factionMarkets?.markdownSteps) || 0,
      // b26: escorted low-sec pick-ups started (existing metrics row), only while that switch is on.
      ...(flags.marketEscortedRoutes ? { escortedPickupsStarted: Number(runtimeState.metrics?.marketEscortedPickupsStarted) || 0 } : {}),
      // b29 #593-B: cross-faction pick-ups started (metrics row), only while that switch is on.
      ...(flags.crossFactionTrade ? { crossFactionTradesStarted: Number(runtimeState.metrics?.crossFactionTradesStarted) || 0 } : {}),
    } : null;
    return { input, finish: snapshot => ({ running: true, nowMs, sources, flags, ...(npcRestock ? { npcRestock } : {}), ...(marketL1 ? { marketL1 } : {}), snapshot }) };
  }

  // b23 C1 + C3: LU Monitor's Market tab. Read-only and on request only; the Monitor bridge keeps
  // each answer a minute. The faction half is one pass over the in-memory trade rows and bids, run
  // in slices of 2,000 rows with a yield between them (orderBook.SLICE_ROWS).
  async function listFactionMarketOrders(options = {}) {
    if (!on("livingEconomy")) return { running: false, reason: "the living economy is off" };
    if (!initialized || !runtimeState) return { running: false, reason: "the living economy has not started yet" };
    const book = await require("../../../_secondary/factionMarkets/orderBook").buildFactionOrderBookSliced({
      stationTrades: runtimeState.stationTrades,
      procurementOrders: runtimeState.procurement && runtimeState.procurement.orders,
      employerOf: require(path.join(__dirname, "./factionProductionOwners")).getEmployer,
      describeStation: options.describeStation,
      maxRows: options.maxRows,
    });
    return { running: true, ...book };
  }

  // Phantom bids live only in the market daemon. One keyset page of the existing read-only
  // ListSeedBuyOrders for ONE region or station (the daemon runs the query off its event loop);
  // never a world walk.
  async function listPhantomMarketOrders(options = {}) {
    const regionID = toPositiveInt(options.regionID, 0), stationID = toPositiveInt(options.stationID, 0);
    if (!regionID && !stationID) return { running: false, reason: "pick a region or a station first" };
    const request = { source: "phantom", limit: Math.min(200, Math.max(1, toPositiveInt(options.limit, 100))) };
    if (stationID) request.station_id = stationID; else request.region_id = regionID;
    const afterStationID = toPositiveInt(options.afterStationID, 0), afterTypeID = toPositiveInt(options.afterTypeID, 0);
    if (afterStationID) { request.after_station_id = afterStationID; request.after_type_id = afterTypeID; }
    const rows = await marketDaemonClient.call("ListSeedBuyOrders", request);
    const list = Array.isArray(rows) ? rows : [];
    const mapped = list.map(require("../../../_secondary/factionMarkets/orderBook").phantomRow);
    const last = list[list.length - 1];
    return { running: true, rows: mapped,
      next: list.length >= request.limit && last ? { afterStationID: Number(last.station_id), afterTypeID: Number(last.type_id) } : null };
  }

  // C3 spot check: the shop stock this runtime holds in its cache against the daemon's own answer
  // for at most 25 goods of one station. Targeted Map lookups; the daemon answer is NOT written back.
  async function spotCheckShopStock(options = {}) {
    if (!on("livingEconomy")) return { running: false, reason: "the living economy is off" };
    const stationID = toPositiveInt(options.stationID, 0);
    if (!stationID) return { running: false, reason: "no station given" };
    if (stockCacheRuntime.ready !== true) return { running: false, reason: "the market stock cache is still loading" };
    const orderBook = require("../../../_secondary/factionMarkets/orderBook");
    const cached = (station, typeID) => lastStockSnapshot.get(stockKey(station, typeID)) || null;
    const keys = orderBook.spotCheckKeys({ stationID, typeIDs: catalog.TRADE_GOODS.map((good) => good.typeID),
      cached, limit: options.limit });
    if (!keys.length) return { running: true, stationID, summary: { checked: 0, matching: 0, differing: 0, missingLive: 0 }, rows: [] };
    const live = await marketDaemonClient.call("GetSeedStocks", { keys });
    return { running: true, stationID, ...orderBook.compareSpotCheck({ keys, cached, live: Array.isArray(live) ? live : [] }) };
  }

  // The operator projection reads its stations from the catalog. Faction industry
  // bases, pirate facilities among them, are planning-view stations (see
  // getIndustryStationView): the raw catalog lists some of them without a
  // production profile, or not at all, while the scheduler runs lines there. The
  // projection is handed the catalog with those stations in place of their raw
  // entries, so what it reports as a facility is what the scheduler will use.
  // Everything else in the catalog is untouched, and so is the projection's
  // contract: the readiness receipt is built from the same index.
  function getProjectionCatalog() {
    const view = getIndustryStationView();
    if (view === catalog.STATIONS) return catalog;
    return createFactionSupply().projectionCatalog();
  }

  function industryIndexDeps(options, sourceRevisions, nowMs) {
    const ledger = getCorporationStockLedger();
    const factionStock = typeof ledger.getIndustrySnapshot === "function"
      ? ledger.getIndustrySnapshot()
      : {
          state: "unavailable",
          reason: "faction stock snapshot is unavailable",
          revision: 0,
        };
    return industryIndexDepsFrom(options, sourceRevisions, nowMs, factionStock, getProjectionCatalog());
  }

  // LU JOB M5a (21 Nov 2026, R14 FINAL 10k read: 'projectionDeps' 260-288 ms in one piece, on the Monitor's request, 12 of 12 reads):
  // the same capture as a generator the sliced rebuild runs as its first turns. The stock copy pauses between collections and every
  // few hundred rows (ledger.getIndustrySnapshotSteps); the catalog view is its own turn. The pause names say where a slow turn was.
  function* industryIndexDepsSteps(options, sourceRevisions, nowMs) {
    const ledger = getCorporationStockLedger();
    const factionStock = typeof ledger.getIndustrySnapshotSteps === "function"
      ? yield* ledger.getIndustrySnapshotSteps()
      : typeof ledger.getIndustrySnapshot === "function"
        ? ledger.getIndustrySnapshot()
        : { state: "unavailable", reason: "faction stock snapshot is unavailable", revision: 0 };
    yield "projectionDeps:stock";
    const projectionCatalog = getProjectionCatalog();
    yield "projectionDeps:catalog";
    return industryIndexDepsFrom(options, sourceRevisions, nowMs, factionStock, projectionCatalog);
  }

  function industryIndexDepsFrom(options, sourceRevisions, nowMs, factionStock, projectionCatalog) {
    return {
      state: runtimeState,
      catalog: projectionCatalog,
      industry,
      factionStock,
      replacementSource: options.requestSources?.replacementSource,
      sourceRevisions,
      sourceAvailability: {
        economy: {
          state: "available",
          generation: toPositiveInt(runtimeState.updatedAtMs, 0),
          reason: null,
        },
      },
      stockCacheStatus: getStockCacheStatus(nowMs),
      // What only this process knows for the Requests view: the stock-class
      // input rows of the last pulse (in memory, never persisted) and whether
      // anything is listening for mining demands.
      requestSources: {
        stockInputRows: listStockInputRows(),
        getMission: options.requestSources && options.requestSources.getMission,
        pirateSupply: options.requestSources?.pirateSupply,
      },
      enabled: true,
    };
  }

  function warnIndustryRefresh(text) {
    const wallNow = industryWallNow();
    if (wallNow - industryRefreshWarnAtMs < 60_000) return;
    industryRefreshWarnAtMs = wallNow;
    log.warn(`[LivingEconomy] industry index refresh ${text}`);
  }

  // LU JOB M4a (20 Nov 2026): the parts of an allowStale read (the Monitor's) are named phases, so a 10k run says which part of the
  // ~280 ms 'luMonitor.industry:projection' block to cut next. Naming only: nothing is computed differently.
  function industryReadPhase(part, fn) {
    return require("../../../utils/mainThreadBlockLedger").measurePhase("luMonitor.industry", part, fn);
  }

  // One sliced rebuild at a time. It installs only into the world it started in (a reset swaps runtimeState).
  function startIndustryIndexBuild(revisionKey, options, sourceRevisions, nowMs) {
    if (industryIndexBuild) return;
    const build = { revisionKey, state: runtimeState, seq: industryIndexSeq };
    industryIndexBuild = build;
    // LU JOB M5a: the source capture is no longer a phase of the caller's read (M4a's 'projectionDeps', 260-288 ms at 10k): it is the
    // first turns of the sliced rebuild, in parts. A capture that fails ends the build like any failed turn (warned, build slot freed).
    const steps = (function* captureThenBuild() {
      const deps = yield* industryIndexDepsSteps(options, sourceRevisions, nowMs);
      return yield* inspector.buildFactionIndustryIndexSteps(deps, { ...options, nowMs });
    })();
    inspector.runIndexBuildSliced(steps,
      { phase: ["luMonitor.industry", "indexSlice"] }) // LU JOB M3: each turn named in the performance capture
      .then(({ index, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases, cpuMs }) => {
        index.performance = { ...index.performance, indexBuildMs: cpuMs, slices: turns, maxSliceMs: maxTurnMs, maxSliceCpuMs: maxTurnCpuMs };
        // Installed only if nothing newer was installed since this build started (a sync read may have built a newer index meanwhile).
        if (industryIndexBuild === build && runtimeState === build.state && industryIndexSeq === build.seq) {
          industryIndexSeq += 1;
          industryLastIndex = { index, builtAtMs: industryWallNow(), state: build.state };
          industryProjectionCache = { revisionKey: build.revisionKey, index, maximumEntries: 1 };
          // A turn that held the thread over 100 ms is worth one line: with the CPU time of that turn it says whether it computed or waited.
          if (maxTurnMs > 100) log.warn(`[LivingEconomy] industry index rebuild: one of ${turns} turns held the thread ${Math.round(maxTurnMs)} ms (thread cpu ${Math.round(maxTurnCpuMs)} ms; ran through ${(maxTurnPhases || []).join(",")}; whole rebuild ${Math.round(cpuMs)} ms)`);
        }
      })
      .catch(error => warnIndustryRefresh(`failed: ${error && error.message || error}`))
      .finally(() => { if (industryIndexBuild === build) industryIndexBuild = null; });
  }

  function getIndustryProjection(options = {}) {
    const nowMs = toPositiveInt(options.nowMs, simNow());
    const enabled = on("livingEconomy");
    if (enabled) initialize(nowMs);
    if (!enabled) {
      return inspector.getIndustryProjection({ enabled: false }, { ...options, nowMs });
    }
    const sourceRevisions = options.allowStale === true
      ? industryReadPhase("projectionRevision", () => getIndustrySourceRevision(nowMs)) : getIndustrySourceRevision(nowMs);
    const revisionKey = JSON.stringify({ ...sourceRevisions,
      replacementNeeds: [options.requestSources?.replacementSource?.revision || 0,
        options.requestSources?.replacementSource?.actors !== undefined],
      pirateSupply: options.requestSources?.pirateSupply?.revision || 0 });
    if (!industryProjectionCache || industryProjectionCache.revisionKey !== revisionKey) {
      const last = industryLastIndex;
      if (options.allowStale === true && last && last.state === runtimeState && industryWallNow() - last.builtAtMs < INDUSTRY_STALE_MAX_MS) {
        startIndustryIndexBuild(revisionKey, options, sourceRevisions, nowMs);
        return {
          ...industryReadPhase("projectionSelect", () => inspector.selectFactionIndustry(last.index, {
            ...options, catalog, nowMs, ownedBlueprints: blueprintHoldings.listFactionOwnedOriginals,
          })),
          indexRefreshing: true,
          indexAgeMs: Math.max(0, industryWallNow() - last.builtAtMs),
        };
      }
      // (c) No index to serve: the very first read of a server life, one from before a reset, or one older than the stale cap. A caller that allows it (the Monitor)
      // is never made to wait for a one-piece build: the sliced build starts, and the answer says so (running:false, warming:true); the next poll gets the index.
      // Anyone else builds at once.
      if (options.allowStale === true) {
        startIndustryIndexBuild(revisionKey, options, sourceRevisions, nowMs);
        return {
          running: false,
          warming: true,
          reason: "the industry index is being rebuilt (first read since this start, or the last one was too old to show); it is ready in a few seconds",
          serverTime: nowMs,
          factions: inspector.canonicalIndustryFactions().map(row => ({ ...row, state: "warming" })),
          detail: null,
        };
      }
      const index = inspector.buildFactionIndustryIndex(industryIndexDeps(options, sourceRevisions, nowMs), { ...options, nowMs });
      industryIndexSeq += 1;
      industryLastIndex = { index, builtAtMs: industryWallNow(), state: runtimeState };
      industryProjectionCache = { revisionKey, index, maximumEntries: 1 };
    }
    return inspector.selectFactionIndustry(industryProjectionCache.index, {
      ...options,
      catalog,
      nowMs,
      // Owner, 3 Nov 2026: the faction's whole library, not only what a factory
      // has touched. Read for the selected faction only, outside the cached index.
      ownedBlueprints: blueprintHoldings.listFactionOwnedOriginals,
    });
  }

  // Replacement cost per loss, every corporation in one pass: LU Monitor's
  // cluster-wide loss list. Null while the economy is off, which is a different
  // answer from "no demands".
  function listReplacementCostsByLoss(options = {}) {
    if (!on("livingEconomy")) return null;
    initialize(toPositiveInt(options.nowMs, simNow()));
    // Reuse the same capture and boarding evidence as Economy's Shortfalls.
    // The bridge passes the same sources, so /industry and /losses share one index.
    if (options.requestSources?.replacementSource) {
      getIndustryProjection(options);
      // A caller that allows stale data (the Monitor) never builds the index in one piece here (#578): it prices from the cached index, or the last
      // one still inside the stale cap, or says it is still being built ({ warming: true }) while the sliced build runs.
      const usable = industryProjectionCache && industryProjectionCache.index ? industryProjectionCache.index
        : options.allowStale === true && industryLastIndex && industryLastIndex.state === runtimeState &&
          industryWallNow() - industryLastIndex.builtAtMs < INDUSTRY_STALE_MAX_MS ? industryLastIndex.index : null;
      // null already means 'the economy is off' to every reader: while the index is being built the answer is its own thing.
      if (!usable) return { warming: true };
      return inspector.listReplacementCostsByLoss(runtimeState, usable.replacementNeeds.byDemandID);
    }
    return inspector.listReplacementCostsByLoss(runtimeState);
  }

  /**
   * The industry projection of the authoritative ambient Manufacturer pilots,
   * as rows rather than as a count. Each row carries the explicit identity link
   * back to its actor; migration-pending legacy rows remain visible but do not
   * count toward the authoritative population floor.
   */
  function listIndustrialists(options = {}) {
    const nowMs = toPositiveInt(options.nowMs, simNow());
    if (on("livingEconomy")) initialize(nowMs);
    return inspector.listIndustrialists(runtimeState, options);
  }

  function prepareReset(nowMs = simNow()) {
    if (pulsePromise) {
      const error = new Error("LIVING_ECONOMY_RESET_PULSE_ACTIVE");
      error.code = "LIVING_ECONOMY_RESET_PULSE_ACTIVE";
      throw error;
    }
    initialize(nowMs);
    const unresolvedEstateJobs = Object.values(runtimeState.jobs).filter(
      isUnresolvedEstateJob,
    );
    let activeEstateReservations = [];
    if (on("familyEstate.logistics")) {
      activeEstateReservations = getFamilyEstateProjectsRuntime()
        .listActiveFamilyEstateNpcDeliveries(nowMs);
    }
    if (unresolvedEstateJobs.length > 0 || activeEstateReservations.length > 0) {
      const error = new Error("LIVING_ECONOMY_ESTATE_DELIVERIES_ACTIVE");
      error.code = "LIVING_ECONOMY_ESTATE_DELIVERIES_ACTIVE";
      error.activeEstateJobs = unresolvedEstateJobs.length;
      error.activeEstateReservations = activeEstateReservations.length;
      throw error;
    }
    const bridgeResult = getXEveEventBridge()
      .drainBeforeSourceReset({
        nowMs,
        journalRows: Array.isArray(runtimeState.events) ? runtimeState.events.length : 0,
        sourceCheckpoint: checkpointXEveSourceJournal,
      });
    if (!bridgeResult || bridgeResult.success !== true) {
      const error = new Error(
        bridgeResult && bridgeResult.errorMsg || "X_EVE_SOURCE_RESET_DRAIN_FAILED",
      );
      error.code = bridgeResult && bridgeResult.errorMsg ||
        "X_EVE_SOURCE_RESET_DRAIN_FAILED";
      error.xEveProductionPaused = true;
      throw error;
    }
    const previousSourceEpochMs = Math.max(
      0,
      Math.trunc(Number(runtimeState.createdAtMs) || 0),
    );
    if (!Number.isSafeInteger(previousSourceEpochMs) || previousSourceEpochMs >= Number.MAX_SAFE_INTEGER) {
      const error = new Error("LIVING_ECONOMY_SOURCE_EPOCH_EXHAUSTED");
      error.code = "LIVING_ECONOMY_SOURCE_EPOCH_EXHAUSTED";
      throw error;
    }
    const requestedSourceEpochMs = Math.trunc(Number(nowMs));
    const safeRequestedSourceEpochMs = (
      Number.isSafeInteger(requestedSourceEpochMs) && requestedSourceEpochMs > 0
    ) ? requestedSourceEpochMs : Math.trunc(Date.now());
    const nextSourceEpochMs = Math.max(
      previousSourceEpochMs + 1,
      safeRequestedSourceEpochMs,
    );
    const nextState = stateStore.buildDefaultState();
    preserveExternalAdjustmentCounters(runtimeState, nextState);
    nextState.catalogRevision = CATALOG_REVISION;
    nextState.createdAtMs = nextSourceEpochMs;
    nextState.updatedAtMs = nextSourceEpochMs;
    preparedResetToken = {
      sourceEpochMs: previousSourceEpochMs,
      nextEventNumber: Math.max(1, toPositiveInt(runtimeState.nextEventNumber, 1)),
      previousState: JSON.parse(JSON.stringify(runtimeState)),
      nextState,
      staged: false,
      rollbackStaged: false,
    };
    return { success: true, token: preparedResetToken };
  }

  function formatSalvage(limit = 12) {
    initialize();
    const status = salvageRecovery.getStatus(runtimeState);
    const nowMs = simNow();
    const active = salvageRecovery.listActiveJobs(runtimeState)
      .sort((left, right) => toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0))
      .slice(0, Math.max(1, toPositiveInt(limit, 12)));
    const summary =
      `Living salvage: ${status.activeJobs} active recovery job(s) across ${status.sites} retained site(s); ` +
      `${runtimeState.metrics.salvageWrecksRecovered || 0} wreck(s) recovered, ` +
      `${runtimeState.metrics.salvageWrecksClaimedByPlayers || 0} already claimed by players, and ` +
      `${Number(runtimeState.metrics.salvageUnitsRecovered || 0).toLocaleString("en-US")} material units delivered.`;
    if (active.length <= 0) return `${summary} No recovery crew is currently underway.`;
    return `${summary} ` + active.map((job) => {
      const site = runtimeState.salvageSites[job.siteID] || {};
      const station = catalog.getStation(job.destinationStationID);
      const dueAtMs = job.status === "outbound"
        ? job.arrivesAtMs
        : job.status === "recovering"
          ? job.recoveryCompletesAtMs
          : job.status === "returning"
            ? job.returnsAtMs
            : nowMs;
      const dueSeconds = Math.max(0, Math.ceil((toFiniteNumber(dueAtMs, nowMs) - nowMs) / 1_000));
      return `${job.jobID} ${job.status}: ${site.wrecks ? site.wrecks.length : 0} wreck(s) in system ${job.systemID}, ${job.jumpCount || 0} jump(s) from ${station ? station.name : job.destinationStationID}, next event in ~${dueSeconds}s`;
    }).join("; ");
  }

  function isCurrentResetToken(resetToken) {
    return resetToken === preparedResetToken &&
      Boolean(resetToken) &&
      resetToken.sourceEpochMs === Math.max(0, Number(runtimeState.createdAtMs) || 0) &&
      resetToken.nextEventNumber === Math.max(1, toPositiveInt(runtimeState.nextEventNumber, 1));
  }

  function stagePreparedReset(resetToken) {
    if (pulsePromise) {
      return { success: false, errorMsg: "LIVING_ECONOMY_RESET_PULSE_ACTIVE" };
    }
    if (!isCurrentResetToken(resetToken)) {
      return { success: false, errorMsg: "LIVING_ECONOMY_RESET_TOKEN_STALE" };
    }
    let writeResult;
    try {
      writeResult = stateStore.writeState(resetToken.nextState, {
        trustedNormalizedState: true,
      });
    } catch (error) {
      writeResult = {
        success: false,
        errorMsg: error && (error.code || error.message) || "RESET_STAGE_THROWN",
      };
    }
    if (!writeResult || writeResult.success !== true) {
      return {
        success: false,
        errorMsg: writeResult && writeResult.errorMsg || "LIVING_ECONOMY_RESET_STAGE_FAILED",
      };
    }
    resetToken.staged = true;
    resetToken.rollbackStaged = false;
    return { success: true };
  }

  function rollbackPreparedReset(resetToken, options = {}) {
    if (resetToken !== preparedResetToken || !resetToken) {
      return { success: false, errorMsg: "LIVING_ECONOMY_RESET_TOKEN_STALE" };
    }
    let restoreResult;
    try {
      restoreResult = stateStore.writeState(resetToken.previousState, {
        trustedNormalizedState: true,
      });
      if (
        restoreResult &&
        restoreResult.success === true &&
        options.durable === true
      ) {
        restoreResult = stateStore.flushDurably({ caller: "economy.reset-restore" });
        if (
          restoreResult &&
          restoreResult.success === true
        ) {
          restoreResult = stateStore.replaceSourceJournal(resetToken.previousState, {
            durable: true,
            nowMs: resetToken.previousState.updatedAtMs,
          });
        }
      }
    } catch (error) {
      restoreResult = {
        success: false,
        errorMsg: error && (error.code || error.message) || "RESET_ROLLBACK_THROWN",
      };
    }
    if (!restoreResult || restoreResult.success !== true) {
      stateStore.suspendPersistence(
        restoreResult && restoreResult.errorMsg || "LIVING_ECONOMY_RESET_ROLLBACK_FAILED",
      );
      return restoreResult || {
        success: false,
        errorMsg: "LIVING_ECONOMY_RESET_ROLLBACK_FAILED",
      };
    }
    resetToken.staged = false;
    resetToken.rollbackStaged = true;
    if (options.finalize !== false) preparedResetToken = null;
    return { success: true };
  }

  function finalizePreparedResetRollback(resetToken) {
    if (
      resetToken !== preparedResetToken ||
      !resetToken ||
      resetToken.rollbackStaged !== true
    ) {
      return { success: false, errorMsg: "LIVING_ECONOMY_RESET_TOKEN_STALE" };
    }
    preparedResetToken = null;
    return { success: true };
  }

  function commitPreparedReset(resetToken) {
    if (
      !isCurrentResetToken(resetToken) ||
      resetToken.staged !== true ||
      resetToken.rollbackStaged === true
    ) {
      return { success: false, errorMsg: "LIVING_ECONOMY_RESET_TOKEN_STALE" };
    }
    runtimeState = resetToken.nextState;
    authoritativeManufacturerActors = undefined;
    industryStationView = null;
    stockInputPlan = null;
    preparedResetToken = null;
    initialized = true;
    lastStockSnapshot = new Map(); stockCacheGeneration += 1;
    lastPulseError = null;
    pulseTiming = createPulseTiming();
    stockCacheRuntime = createStockCacheRuntime();
    routePlanningRuntime = createRoutePlanningRuntime();
    marketBatchRuntime = createMarketBatchRuntime();
    // The whole port goes, not two of its three members: the next universe tick
    // reinstalls it, and a half-cleared port is how route assignment used to go
    // quiet while dirty-flight marking carried on.
    worldPort = NULL_WORLD_PORT;
    return { success: true, data: getStatus() };
  }

  function reset(nowMs = simNow(), options = {}) {
    initialize(nowMs);
    let resetToken = options.resetToken;
    if (!isCurrentResetToken(resetToken)) resetToken = prepareReset(nowMs).token;
    const staged = stagePreparedReset(resetToken);
    let flushResult = staged;
    if (staged && staged.success === true) {
      try {
        flushResult = stateStore.flushDurably({ caller: "economy.reset" });
      } catch (error) {
        flushResult = {
          success: false,
          errorMsg: error && (error.code || error.message) || "RESET_PERSIST_THROWN",
        };
      }
    }
    if (
      flushResult &&
      flushResult.success === true
    ) {
      try {
        flushResult = stateStore.replaceSourceJournal(resetToken.nextState, {
          durable: true,
          nowMs,
        });
      } catch (error) {
        flushResult = {
          success: false,
          errorMsg: error && (error.code || error.message) ||
            "LIVING_ECONOMY_SOURCE_JOURNAL_RESET_FAILED",
        };
      }
    }
    if (!flushResult || flushResult.success !== true) {
      const rollback = rollbackPreparedReset(resetToken, { durable: true });
      if (!rollback || rollback.success !== true) {
        stateStore.suspendPersistence(
          rollback && rollback.errorMsg || "LIVING_ECONOMY_RESET_ROLLBACK_FAILED",
        );
        log.warn(
          `[LivingEconomy] Failed to restore state after reset error: ` +
          `${rollback && rollback.errorMsg || "UNKNOWN"}`,
        );
      }
      const reason = flushResult && flushResult.errorMsg ||
        "LIVING_ECONOMY_RESET_PERSIST_FAILED";
      getXEveEventBridge()
        .reportLivingEconomyDurabilityFailure(reason, {
          nowMs,
          bufferedEvents: 0,
          countRejected: false,
        });
      const error = new Error(reason);
      error.code = reason;
      error.xEveProductionPaused = true;
      throw error;
    }
    const committed = commitPreparedReset(resetToken);
    if (!committed || committed.success !== true) {
      const error = new Error(
        committed && committed.errorMsg || "LIVING_ECONOMY_RESET_COMMIT_FAILED",
      );
      error.code = committed && committed.errorMsg || "LIVING_ECONOMY_RESET_COMMIT_FAILED";
      throw error;
    }
    return committed.data;
  }

  return {
    CATALOG_REVISION,
    adoptFreightDetour,
    tick,
    shutdown,
    getNextWakeAtMs,
    // For the warp driver (./livingSimWarp.js), which must not move the clock
    // while a pulse is still running on the time it started with.
    getPulsePromise: () => pulsePromise,
    confirmStartupPulse() {
      return runtimeState !== null && startupPulseStateRef?.deref() === runtimeState && !pulsePromise &&
        lastPulseError === null && fenceEconomyState({ boundedWait: true, caller: "economy.update-startup" });
    },
    // The snapshots the economy already keeps (capped by its own retention
    // setting): this reads them and adds nothing to what is saved. Live
    // objects, not copies: a caller reads and projects them.
    listTelemetrySnapshots(sinceMs = 0) {
      const snapshots = runtimeState && runtimeState.telemetry && runtimeState.telemetry.snapshots;
      if (!Array.isArray(snapshots)) return [];
      const since = toFiniteNumber(sinceMs, 0);
      return snapshots.filter((snapshot) => toFiniteNumber(snapshot && snapshot.capturedAtMs, 0) >= since);
    },
    setWorkBudgetOverrideMs(ms) {
      const value = Number(ms);
      workBudgetOverrideMs = Number.isFinite(value) && value > 0 ? value : null;
      return workBudgetOverrideMs;
    },
    getStatus,
    getEventJournal,
    rekeySourceJournalEvents,
    formatStatus,
    formatJobs,
    formatProcurement,
    formatIndustry,
    formatSalvage,
    // Market lane C: the read-only trade-war list and its war-spend summary (no store, no status walk).
    formatTradeWars,
    getTradeWarSummary,
    formatLosses,
    formatStations,
    // The structured read behind LU Monitor's Industry tab. A pure projection:
    // the chat formatters above are the same numbers as prose.
    getIndustryProjection,
    // LU Monitor's Market view; on request only (see the function).
    getMarketSnapshot,
    getMarketSnapshotSliced,
    listFactionMarketOrders,
    listPhantomMarketOrders,
    spotCheckShopStock,
    isStarterSeedCleanupSettled,
    listReplacementCostsByLoss,
    getPirateMiningShortfalls,
    getLowsecMiningShortfalls,
    getGasMiningShortfalls,
    getNpcRefineryEfficiency,
    getIndustrySourceRevision,
    syncManufacturerActors,
    syncPilotProductionUsage,
    prepareIndustryT1Access,
    planManufacturerResearchCollections,
    getManufacturerWorkplaces,
    // The same workforce the Industry tab counts, as a roster the Pilots page
    // can list. Separate from getIndustryProjection because that one is keyed
    // by corporation and bounded per corporation; this one is one flat,
    // filterable population.
    listIndustrialists,
    getFlightCargo,
    getFlightFreightOrigin: flight => getFlightJob(flight)?.sourceStationID || 0,
    cancelFreightForRecovery: freightRecovery.cancel,
    returnFreightForRecovery: freightRecovery.returnAtOrigin,
    releaseReturnedFreight: freightRecovery.release,
    getFreightRecoveryJob: id => runtimeState?.jobs?.[id] || null,
    getFlightFreightRisk,
    getFlightFreightHullCount,
    getActorCargo,
    isFlightCargoHull,
    actorCarriesFreight,
    hasFreightCarrierManifest,
    getAllocationRetirementBlockers,
    buildAllocationReferenceIndex,
    getSharedAllocationReferenceIndex,
    getSharedAllocationReferenceStats,
    hasReplacementPriorityFreightWork,
    noteCollectionSentHome,
    shouldHoldFreightFlight,
    shouldHoldMiningFlight,
    shouldHoldReplacementFlight,
    getRoleWorkEvidence,
    getRoleWorkEvidenceSteps,
    registerReplacementLoss,
    replacementDemandForLoss,
    getReplacementDemandSnapshot,
    getReplacementHandoutRequests,
    recordReplacementHandout,
    closeReplacementDemandForFetch,
    listReplacementRequirements,
    auditReplacementCoverage,
    auditReplacementCoverageSteps,
    auditReplacementActor,
    foldReplacementCoverage,
    registerCampaignDemand,
    registerSalvageOpportunity,
    notifyStationArrival,
    describeSafeReturnCargo(actor, flight, nativeCargo = []) {
      const current = getFlightJob(flight);
      if (current) getActorCargo(actor, flight); // Freeze the original carrier before a removal.
      const job = current || runtimeState.jobs[nativeCargo.find(item => item.freightJobID)?.freightJobID];
      const cargo = job?.carrierCargoByActorID?.[actor.actorID];
      if (!cargo || cargo.issueToken && cargo.issueToken !== actor.stockReservationID) return null;
      const settled = Boolean(cargo.settlement) || ["delivered", "cancelled", "returned_held"].includes(job.status);
      if (!settled && cargo.status !== "carrying") return null;
      return { ...freightRecovery.portionDetails(job, actor.actorID, cargo, "returned", 0),
        jobID: job.jobID, actorID: actor.actorID, factionLogistics: job.factionLogistics === true, settled };
    },
    completeSafeReturnCargo(actor, flight, row) {
      if (!row.freight || row.freight.settled) return true;
      const job = runtimeState.jobs[row.freight.jobID];
      const cargo = job?.carrierCargoByActorID?.[actor.actorID];
      if (!cargo) return false;
      if (cargo.safeReturnID && cargo.safeReturnID !== row.id) throw Error("SAFE_RETURN_FREIGHT_OWNER_COLLISION");
      if (!cargo.safeReturnID) {
        if (cargo.status !== "carrying" || JSON.stringify(cargo.items) !== JSON.stringify(row.freight.items)) return false;
        cargo.status = "safe-returned"; cargo.safeReturnID = row.id; cargo.returnedAtMs = row.atMs;
        cargo.settlement = { status: "safe-returned", disposition: "returned", safeReturnID: row.id,
          arrivedStationID: row.stationID };
        job.survivingQuantity = freightRecovery.quantity(job);
        if (!job.survivingQuantity) {
          job.status = "cancelled"; job.completedAtMs = row.atMs; job.failureReason = "noncombat-safe-return";
          if (flight?.freightJobID === job.jobID) { flight.freightJobID = null; markLivingStateDirty(flight); }
        }
        markEconomyDirty("jobs", job);
      }
      return persistState(row.atMs, { durable: true, caller: "economy.custody-438" });
    },
    notifyCapsuleerCargoLoss(flight, row, nowMs) {
      if (!row.continuation.freightJobID) return true;
      if (!on("livingEconomy")) return false;
      notifyFlightLoss(flight, [row.ownerPilotID], nowMs, { jobID: row.continuation.freightJobID });
      return persistState(nowMs, { durable: true, caller: "economy.capsuleer-cargo-loss" });
    },
    notifyMiningArrival,
    notifyCustodyDelivery,
    listOpenMiningDemands,
    resolveMiningDemand,
    resolveMiningDemands,
    notifyFlightLoss,
    getStationExchange,
    getLuMissionEconomy,
    settleProcurementFill,
    validateProcurementFill,
    recheckProcurementFill,
    endProcurementFill,
    checkpointXEveSourceJournal,
    notifyMarketStockMutation,
    notifyExternalFreightDemandMutation,
    isEventProductionPaused,
    commitPreparedReset,
    finalizePreparedResetRollback,
    prepareReset,
    rollbackPreparedReset,
    reset,
    stagePreparedReset,
    _testing: {
      isActiveReferenceForTest: row => isAllocationActiveReference(row),
      markEconomyDirtyForTest: (collection, recordOrID) => markEconomyDirty(collection, recordOrID),
      getRuntimeState: () => runtimeState,
      getDeltaDetector: () => deltaDetector,
      getAllocationEpochForTest: () => allocationReferenceEpoch,
      reportFailureForTest: (stage, item, error) => reportFailure(stage, item, error),
      markEconomyMetaDirtyForTest: () => markEconomyMetaDirty(),
      markEconomyFullRewriteForTest: () => markEconomyFullRewrite(),
      clearDirtyForTest: () => clearEconomyPersistenceDirtyState(),
      // W20 Q4 row: what the next economy flush will carry as DELETES (the removed-ID sets), so a row can prove
      // "<= budget deletes per flush" across the collections, and that every removed id is already gone from state.
      getPersistenceRemovedForTest: () => {
        const byCollection = {};
        let total = 0;
        for (const [collection, set] of persistenceRemovedIDs) {
          if (set.size > 0) byCollection[collection] = set.size;
          total += set.size;
        }
        return { total, byCollection, ids: [...persistenceRemovedIDs.values()].flatMap(set => [...set]) };
      },
      getEconomyAckEpochForTest: () => economyAckEpoch,
      getPulseTimingForTest: () => pulseTiming,
      getLastStateWrite: () => lastStateWrite,
      getDirtyShape: () => ({ fullRewrite: persistenceFullRewriteRequired, economyDirty }),
      fenceEconomyState: fenceOptions => fenceEconomyState(fenceOptions),
      checkpointOrThrow: (nowMs, checkpointOptions, failedMessage) => checkpointOrThrow(nowMs, checkpointOptions, failedMessage),
      setIndustryAccessGrantFencePending: value => { industryAccessGrantFencePending = value === true; },
      applyStockInputPlan,
      reconcileSourceJournal,
      getPendingIntentStats: () => ({ entries: pendingSourceEvents.size, peak: pendingIntentMaxEntries }),
      getJoblessHoldStats: () => ({ held: pendingJoblessCount, replays: joblessReplays, lostAtBoot: sourceEventsLostAtBoot }),
      getPendingIntentMaxSweepMs: () => maxSweepMs,
      completeEconomyPulse,
      // Every clamp reader in this runtime, by the name the declaration uses --
      // see the twin in livingUniverseRuntime and the walk in
      // server/tests/livingClampReaders.test.js.
      clampReaders: {
        ...Object.fromEntries(Object.keys(require("../../../_secondary/mineralReserveConfig").clamps)
          .map(name => [name, () => getMineralReserveSettings()[name]])),
        pulseIntervalMs: getPulseIntervalMs,
        workBudgetMs: getWorkBudgetMs,
        stockBootstrapBatchSize: getStockBootstrapBatchSize,
        stockReconcileBatchSize: getStockReconcileBatchSize,
        fullStockReconcileMs: getFullStockReconcileMs,
        routePlanningIntervalMs: getRoutePlanningIntervalMs,
        maxActiveJobs: getMaxActiveJobs,
        maxJobsPerPulse: getMaxJobsPerPulse,
        replacementFreightShare: getReplacementFreightShare,
        maxActiveRepositions: getMaxActiveRepositions,
        maxRepositionsPerPulse: getMaxRepositionsPerPulse,
        maxRepricesPerPulse: getMaxRepricesPerPulse,
        stockInputProductsPerStation: getStockInputProductsPerStation,
        stockInputMaxRowsPerPulse: getStockInputMaxRowsPerPulse,
        factionShipyardHullsPerPulse: getFactionShipyardHullsPerPulse,
        smugglerDeliveryAgeMs: getSmugglerDeliveryAgeMs,
        oreReprocessingMaxRunsPerPulse: getOreReprocessingMaxRunsPerPulse,
        miningDemandBlockedForMs: getMiningDemandBlockedForMs,
        npcRefineryGlobalMultiplier: getNpcRefineryGlobalMultiplier,
        archiveDelayMs: getArchiveDelayMs,
      },
      // The pulse stage registry, forced. Registration is lazy -- the first pulse
      // builds it -- so the guard test in livingEconomyPulseStages.test.js needs a
      // way to make it happen now, and that is the entire reason this is here. It
      // checks every stage's declared port members against the real port and every
      // consumed value against its producer's order, which is the half a registry
      // cannot do for itself.
      getPulseRegistry,
      buildPulsePort,
      buildEconomyPersistenceBatch,
      freightRecovery,
      computePrice,
      seedStockPrice,
      makeCampaignAdjustmentID,
      adjustStock,
      isNonRetryableStockAdjustmentError,
      invalidateRejectedStockReservation,
      buildNpcRefineryOutputs,
      buildCustodyDeliveryOutputs,
      listUncreditedCustodyStock,
      notifyCustodyDelivery,
      makeMiningRefineAdjustmentID,
      processPendingMiningDeposits,
      MINING_REFINE_COLLISION_SALT_LIMIT,
      reprocessingStage,
      miningDemand,
      findFreightCandidate,
      getFreightReposition,
      getActiveFreightRepositions,
      settleFreightRepositionAtStation,
      createJobs,
      recoverStaleFreightJobs,
      getStockRow,
      recordMinerDepositValue,
      recordTraderPurchase,
      recordTraderSale,
      recordTraderCargoLoss,
      buildReplacementRequirements,
      buildReplacementRequirementPackage,
      processReplacementDemands,
      reconcileReplacementHandouts,
      createFactionSupply,
      auditReplacementCoverage,
      auditReplacementCoverageSteps,
      auditReplacementActor,
      foldReplacementCoverage,
      summarizeReplacementPipeline,
      summarizeFreightPipeline,
      buildCampaignSupplyRequirements,
      processCampaignDemands,
      processPendingDeliveries,
      reconcileEstateDeliveryReceipts,
      isUnresolvedEstateJob,
      pruneOldState,
      pruneStats: () => ({ ...pruneState }),
      resetPruneStats: () => { Object.assign(pruneState, { epoch: undefined, spent: 0, rotation: 0, passes: 0, skipped: 0, exhaustedInARow: 0, removedTotal: 0, warnedAtMs: -Infinity, loggedAtMs: -Infinity }); },
      compactFactionCustody,
      getStockCacheStatus,
      getFlightLogisticsProfile,
      initializeMissingRegionalStock,
      bootstrapStockCache,
      refreshRegionalStockSlice,
      refreshDirtyStock,
      getRegionalOpportunities,
      notifyMarketStockMutation,
      preserveExternalAdjustmentCounters,
      getCachedStockRow(stationID, typeID) {
        return getStockRow(lastStockSnapshot, stationID, typeID);
      },
      adoptStockSnapshotForTest: adoptStockSnapshot,
      getStockMapForTest: () => lastStockSnapshot,
      getStockCacheGenerationForTest: () => stockCacheGeneration,
      setStockCacheForTest(rows = [], options = {}) {
        lastStockSnapshot = new Map(); stockCacheGeneration += 1;
        for (const row of Array.isArray(rows) ? rows : []) updateStockMap(lastStockSnapshot, row);
        stockCacheRuntime = createStockCacheRuntime();
        stockCacheRuntime.ready = options.ready !== false;
        stockCacheRuntime.bootstrapCompletedAtMs = stockCacheRuntime.ready ? simNow() : 0;
        return getStockCacheStatus();
      },
      getRoutePlanningForTest() {
        return {
          ...routePlanningRuntime,
          opportunities: routePlanningRuntime.opportunities,
        };
      },
      setRoutePlanningOpportunitiesForTest(opportunities = [], lastBuiltAtMs = simNow()) {
        routePlanningRuntime.opportunities = Array.isArray(opportunities) ? opportunities : [];
        routePlanningRuntime.lastBuiltAtMs = toFiniteNumber(lastBuiltAtMs, simNow());
        return routePlanningRuntime.opportunities;
      },
      // Property getters, not values: reading either one loads the space world,
      // and the point of the exercise is that requiring this module does not.
      get REGIONAL_STOCK_SHARDS() {
        return getRegionalStockShards();
      },
      get AUTOMATIC_REGIONAL_STOCK_SPECS() {
        return getAutomaticRegionalStockSpecs();
      },
      EXTERNAL_ADJUSTMENT_COUNTER_KEYS,
      // Owner rule 7 Nov 2026: the no-client acceptance check that every faction ledger change has a
      // daemon order. `getOrder(id)` is the read-only GetOrder RPC; see factionMarkets/ledgerAudit.js.
      auditFactionOrders: getOrder => require("../../../_secondary/factionMarkets/ledgerAudit").auditFactionLedgers({
        accounts: Object.values(runtimeState.procurement?.factions || {}), trades: Object.values(runtimeState.stationTrades || {}),
        procurementOrders: Object.values(runtimeState.procurement?.orders || {}), getOrder,
        factionOf: id => require("./factionProductionOwners").getEmployer(id)?.factionID }),
      setRuntimeStateForTest(state, nowMs = simNow()) {
        runtimeState = state;
        invalidateIndustryProjection();
        authoritativeManufacturerActors = undefined;
        industryStationView = null;
        stockInputPlan = null;
        allocationRetirementSnapshot = null;
        initialized = true;
        // Installing a state marks the runtime initialized, so initialize() early-returns from
        // here on and its `if (!runtimeState.createdAtMs)` stamp never runs again. A state built
        // by buildDefaultState() carries createdAtMs 0, and the first addEvent() then persists a
        // journal validateSourceJournal() rejects on every later strict read. It stays rejected,
        // because writeState() does not validate. Stamp the epoch the way initialize() and
        // commitPreparedReset() already do.
        if (runtimeState && !runtimeState.createdAtMs) {
          runtimeState.createdAtMs = toPositiveInt(nowMs, simNow());
        }
        pulsePromise = null;
        shuttingDown = false;
        shutdownPromise = null;
        skippedWriteAfterShutdownLogged = false;
        pendingPilotProductionUsage = undefined;
        lastStockSnapshot = new Map(); stockCacheGeneration += 1;
        lastPulseError = null;
        pulseTiming = createPulseTiming();
        stockCacheRuntime = createStockCacheRuntime();
        routePlanningRuntime = createRoutePlanningRuntime();
        marketBatchRuntime = createMarketBatchRuntime();
      },
      syncManufacturerActorsForTest(actors = [], nowMs = simNow()) {
        return syncManufacturerActors(actors, nowMs);
      },
      stageStateDurablyForTest() {
        return stageStateDurably(simNow());
      },
      persistStateForTest(persistOptions = {}) {
        return persistState(simNow(), persistOptions);
      },
      setPulseActiveForTest(active) {
        pulsePromise = active && typeof active.then === "function" ? active : active === true ? Promise.resolve() : null;
      },
      // Replaces rather than merges: a test that names one adapter wants the
      // others gone, not inherited from whatever ran before it.
      setFreightAdaptersForTest(options = {}) {
        worldPort = NULL_WORLD_PORT;
        return installWorldPort(options);
      },
      getWorldPortForTest() {
        return worldPort;
      },
    },
  };
}

// The one instance production wires up. Everything that reached this module before the
// factory existed still reaches exactly one runtime, so space/runtime.js, the universe
// runtime and the verify suite are unchanged by the conversion; what changed is that a test
// can build its own instead of borrowing this one.
let defaultRuntime = null;

function getDefaultLivingEconomyRuntime() {
  if (!defaultRuntime) defaultRuntime = createLivingEconomyRuntime();
  return defaultRuntime;
}

// The old export surface, name for name, served off the default instance by getter.
//
// Getters rather than wrapper functions for two reasons. A getter is right whatever the member
// is -- CATALOG_REVISION is a number and _testing is an object, and a wrapper would have turned
// both into functions. And it resolves on read, so the singleton is still built on first use
// rather than at require time; that laziness is what the 2026-08-29 import-cost work bought and
// a top-level `const instance = create...()` here would spend all of it.
//
// This is only safe because no consumer destructures the module -- every one of the 13 call
// sites across src, scripts and tools holds the module object and calls through it. A
// `const { tick } = require(...)` at module scope would resolve the getter at require time and
// build the singleton there, which is exactly what must not happen.
const DELEGATED = Object.freeze([
  "adoptFreightDetour",
  "CATALOG_REVISION",
  "_testing",
  "syncManufacturerActors",
  "syncPilotProductionUsage",
  "prepareIndustryT1Access",
  "planManufacturerResearchCollections",
  "tick",
  "shutdown",
  "getNextWakeAtMs",
  "getPulsePromise",
  "confirmStartupPulse",
  "setWorkBudgetOverrideMs",
  "listTelemetrySnapshots",
  "getStatus",
  "getEventJournal",
  "rekeySourceJournalEvents",
  "formatStatus",
  "formatJobs",
  "formatProcurement",
  "formatIndustry",
  "formatSalvage",
  "formatTradeWars",
  "getTradeWarSummary",
  "formatLosses",
  "formatStations",
  "getIndustryProjection",
  "getMarketSnapshot",
  "getMarketSnapshotSliced",
  "listFactionMarketOrders",
  "listPhantomMarketOrders",
  "spotCheckShopStock",
  "isStarterSeedCleanupSettled",
  "listReplacementCostsByLoss",
  "getIndustrySourceRevision",
  "listIndustrialists",
  "getManufacturerWorkplaces",
  "getFlightCargo",
  "getFlightFreightOrigin",
  "cancelFreightForRecovery",
  "returnFreightForRecovery",
  "releaseReturnedFreight",
  "getFreightRecoveryJob",
  "getAllocationRetirementBlockers",
  "buildAllocationReferenceIndex",
  "getSharedAllocationReferenceIndex",
  "getSharedAllocationReferenceStats",
  "getActorCargo",
  "hasFreightCarrierManifest",
  "getFlightFreightRisk",
  "getFlightFreightHullCount",
  "isFlightCargoHull",
  "actorCarriesFreight",
  "hasReplacementPriorityFreightWork",
  "noteCollectionSentHome",
  "shouldHoldFreightFlight",
  "shouldHoldMiningFlight",
  "shouldHoldReplacementFlight",
  "getRoleWorkEvidence",
  "getRoleWorkEvidenceSteps",
  "registerReplacementLoss",
  "replacementDemandForLoss",
  "getReplacementDemandSnapshot",
  "getReplacementHandoutRequests",
  "recordReplacementHandout",
  "closeReplacementDemandForFetch",
  "listReplacementRequirements",
  "auditReplacementCoverage",
  "auditReplacementCoverageSteps",
  "auditReplacementActor",
  "foldReplacementCoverage",
  "registerCampaignDemand",
  "registerSalvageOpportunity",
  "notifyStationArrival",
  "notifyCapsuleerCargoLoss",
  "describeSafeReturnCargo",
  "completeSafeReturnCargo",
  "notifyMiningArrival",
  "notifyCustodyDelivery",
  "listOpenMiningDemands",
  "getPirateMiningShortfalls",
  "getLowsecMiningShortfalls",
  "getGasMiningShortfalls",
  "getNpcRefineryEfficiency",
  "resolveMiningDemand",
  "resolveMiningDemands",
  "notifyFlightLoss",
  "getStationExchange",
  "getLuMissionEconomy",
  "settleProcurementFill",
  "validateProcurementFill",
  "recheckProcurementFill",
  "endProcurementFill",
  "checkpointXEveSourceJournal",
  "notifyMarketStockMutation",
  "notifyExternalFreightDemandMutation",
  "isEventProductionPaused",
  "commitPreparedReset",
  "finalizePreparedResetRollback",
  "prepareReset",
  "rollbackPreparedReset",
  "reset",
  "stagePreparedReset",
]);

module.exports = {
  createLivingEconomyRuntime,
  getDefaultLivingEconomyRuntime,
};

for (const name of DELEGATED) {
  Object.defineProperty(module.exports, name, {
    enumerable: true,
    get() {
      return getDefaultLivingEconomyRuntime()[name];
    },
  });
}
