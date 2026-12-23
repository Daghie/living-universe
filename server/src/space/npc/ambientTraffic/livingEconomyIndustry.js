"use strict";
const { failItem, settleBatch, adjustStocksOf } = require("../../../_secondary/economyFailureIsolation");

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const config = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const database = require(path.join(__dirname, "../../../gameStore"));
const worldData = require(path.join(__dirname, "../../worldData"));
const { DeadlineQueue } = require(path.join(__dirname, "../../liveEvents/deadlineQueue"));
const refineryIdentity = require("../../../_secondary/refineryIdentity");
const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const blueprintAuthority = require(path.join(__dirname, "./livingEconomyBlueprintAuthority"));
const blueprintHoldings = require(path.join(__dirname, "./livingEconomyBlueprintHoldings"));
const inspector = require(path.join(__dirname, "./livingEconomyInspector"));
const workforce = require(path.join(__dirname, "./livingEconomyIndustrialWorkforce"));
const manufacturerIdleState = require("../../../_secondary/manufacturerIdleState");
const manufacturerIdentity = require(path.join(
  __dirname,
  "./manufacturerIndustryIdentityBridge",
));
const mobilization = require(path.join(__dirname, "./livingEconomyMobilization"));
const {
  identityErrorMessage,
  isIdentityCollision,
  makeAdjustmentID,
  promoteLegacyNamespace,
  quarantineConflict,
} = require(path.join(__dirname, "./livingEconomyStockAdjustmentIdentity"));

// Declared in livingEconomyInspector.js, because the workforce rollup and LU
// Monitor's Industry tab read the same three states and a fourth copy is how a
// job ends up busy to one of them and idle to another.
const ACTIVE_STATES = inspector.ACTIVE_INDUSTRY_JOB_STATES;
const ACTIVITY = Object.freeze({
  MANUFACTURING: "manufacturing",
  COPYING: "copying",
  RESEARCH_MATERIAL: "research_material",
  RESEARCH_TIME: "research_time",
  // #261 X3: faction invention, owned by _secondary/exoticMaterials.
  INVENTION: "invention",
});
const exoticIndustry = require("./livingExoticMaterials").industry;
const priorityInputEligibility = require("../../../_secondary/priorityInputEligibility").createPriorityInputEligibility({
  getGood: typeID => catalog.getGood(typeID),
  getRecipe: (good, corporationID) => getRecipe(good, corporationID),
  factionOf: corporationID => exoticIndustry.factionOf(corporationID),
  mayManufacture: (station, good) => corporationMayManufacture(station, good),
  pickCopy: (copies, runs) => exoticIndustry.pickCopy(copies, runs),
  getRuns: (station, good, recipe, shortage) => getProductionCandidateRuns({
    demandDriven: true, good, recipe, shortage,
    preferredOutput: Math.max(recipe.productQuantityPerRun,
      Math.round(toPositiveInt(good.productionBatch, 1) * catalog.getProductionMultiplier(station, good.category))),
    maximumRunsByDuration: Math.max(1, Math.floor(getMaximumJobSeconds() / recipe.timePerRunSeconds)),
  }),
});
const industryHistory = require("../../../_secondary/industryHistory").createIndustryHistory({
  getFactionID: corporationID => require("./factionProductionOwners").getEmployer(corporationID)?.factionID,
  getOnlineMs: () => database.read("livingCorporationStock", "/factionUsageClock").data?.onlineMs || 0,
  createQueue: () => new DeadlineQueue(),
  isUnfinished: job => ACTIVE_STATES.has(String(job.status)),
});
// #296: one definition of what a faction requires on its shelves, shared by the
// candidate builder and the stock-input planner (both go through buildCandidate).
const factionRequirements = require("../../../_secondary/factionRequirements").createFactionRequirements({
  getEmployer: corporationID => require("./factionProductionOwners").getEmployer(corporationID),
  employers: require("./factionProductionOwners").EMPLOYERS,
  getGood: typeID => catalog.getGood(typeID),
  isManufactured: good => !catalog.isMineralGood(good) && toPositiveInt(good.productionBatch, 0) > 0,
  getRecipe: (good, corporationID) => getRecipe(good, corporationID),
  inventionInputs: good => {
    if (good?.factionRecipe?.kind !== "advanced") return [];
    try {
      const exotic = require("./livingExoticMaterials");
      const plan = require("../../../_secondary/exoticMaterials/factionInvention").recipeFor(good,
        { catalog: exotic.getCatalog(), index: exotic.getIndex() });
      return (plan?.datacores || []).map(core => core.typeID);
    } catch (_error) { return []; }
  },
});
const BLUEPRINT_TARGET_ME = 8;
const BLUEPRINT_TARGET_TE = 16;
const COMPLETION_RETRY_MS = 30_000;
const COMPLETED_JOB_PRUNE_INTERVAL_MS = 10 * 60 * 1_000;
const INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION = 2;
const INDUSTRY_JOB_ID_PATTERN = /^LEI-(\d+)$/;
const recipeCache = new Map();
let blueprintDefinitionsByProductTypeID = null;
const completionDeadlineQueue = new DeadlineQueue();
let indexedIndustryJobs = null;
let nextCompletedJobPruneAtMs = 0;
const industryJobCounterFloors = new WeakMap();
const activeJobIDs = new Set();
const activeJobIDsByProductTypeID = new Map();
const activeBlueprintAssetIDs = new Set();
const reservingJobIDs = new Set();
const completionScheduleMetrics = {
  rebuilds: 0,
  schedules: 0,
  dueJobsProcessed: 0,
  completionFailuresRetried: 0,
  completionBatches: 0,
  maximumCompletionBatchSize: 0,
  pruneRuns: 0,
};

// These products are already part of the living-universe doctrine catalog, but
// their current SDE blueprints either depend on the not-yet-modelled component
// industry or are absent from the bundled blueprint export (two shuttles). Keep
// their losses economically real during the foundation/T1 phase by consuming a
// conservative mineral basket. The full component and invention chain can
// replace these explicit bridge recipes without changing replacement demands.
const FOUNDATION_ASSEMBLY_PRODUCT_TYPE_IDS = new Set([
  11993, 11999, 12023, 12003, // Cerberus, Vagabond, Deimos, Zealot
  11132, 11134, // Minmatar and Amarr shuttles
  // 24688 (Rokh) was missing from this line while its three Tier-2 siblings
  // were on it, so the police command doctrine flew the one racial battleship
  // the economy had a good for and no production path to -- which is the
  // second half of what `verifyLivingReplacementCoverage` was reporting.
  638, 24688, 24690, 24692, 24694, // racial battleships
  1319, // Expanded Cargohold II
  12731, 12735, 12745, 12753, // deep-space/blockade transports
  20183, 20185, 20187, 20189, // freighters
  21947, // Structure Construction Parts (PI-chain bridge)
  35899, // Standup Reprocessing Facility I (component-chain bridge)
  // Active mining doctrines already fly these T2/ORE hulls and modules. The
  // foundation economy does not yet model invention, moon materials, or
  // advanced components, so their replacement path consumes an equivalent
  // conservative mineral-value basket until those upstream chains exist.
  482, 2048, 3831, 17912, 22229, 24348, 28576, 42528, 42830,
  22544, 22546, 22548, 28606, 42244,
  // Pirate-faction corporations own their designs, but their current SDE
  // recipes depend on advanced materials outside the foundation economy.
  // Their nullsec assembly plants therefore consume the same conservative
  // mineral-value bridge as other not-yet-modelled component chains.
  ...catalog.PIRATE_FACTION_HULL_TYPE_IDS,
]);

// Nanite paste is the first deliberately non-mineral production bridge. It
// consumes ordinary salvage bought by industrial corporations, giving campaign
// repair demand a real upstream sink without pretending it is mined from rocks.
const FOUNDATION_SPECIAL_RECIPES = new Map([
  [28668, Object.freeze({
    blueprintTypeID: 900_028_668,
    blueprintName: "Nanite Repair Paste Salvage Reclamation Plan",
    productTypeID: 28668,
    productTypeName: "Nanite Repair Paste",
    productQuantityPerRun: 10,
    timePerRunSeconds: 600,
    maxProductionLimit: 100,
    copyingTimeSeconds: 480,
    materialResearchTimeSeconds: 900,
    timeResearchTimeSeconds: 900,
    foundationAssembly: true,
    salvageReclamation: true,
    materials: Object.freeze([
      Object.freeze({ typeID: 25590, typeName: "Contaminated Nanite Compound", quantityPerRun: 3 }),
      Object.freeze({ typeID: 25598, typeName: "Tripped Power Circuit", quantityPerRun: 2 }),
      Object.freeze({ typeID: 34, typeName: "Tritanium", quantityPerRun: 20 }),
    ]),
  })],
]);
const FOUNDATION_MINERAL_VALUE_SHARES = Object.freeze([
  Object.freeze({ typeID: 34, share: 0.40 }),
  Object.freeze({ typeID: 35, share: 0.22 }),
  Object.freeze({ typeID: 36, share: 0.15 }),
  Object.freeze({ typeID: 37, share: 0.10 }),
  Object.freeze({ typeID: 38, share: 0.06 }),
  Object.freeze({ typeID: 39, share: 0.04 }),
  Object.freeze({ typeID: 40, share: 0.03 }),
]);

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundMoney(value) {
  return Math.round(toFiniteNumber(value, 0) * 100) / 100;
}

function stockKey(stationID, typeID) {
  return `${Number(stationID)}:${Number(typeID)}`;
}

function reconcileIndustryJobCounter(economyState) {
  const persistedNext = Math.max(
    1,
    toPositiveInt(economyState.nextIndustryJobNumber, 1),
    toPositiveInt(economyState.industryHistory?.allocatedThrough, 0) + 1,
  );
  const cachedFloor = industryJobCounterFloors.get(economyState);
  if (cachedFloor) {
    const next = Math.max(persistedNext, cachedFloor);
    economyState.nextIndustryJobNumber = next;
    industryJobCounterFloors.set(economyState, next);
    return next;
  }
  let next = persistedNext;
  for (const jobID of Object.keys(economyState.industryJobs || {})) {
    const match = INDUSTRY_JOB_ID_PATTERN.exec(jobID);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  economyState.nextIndustryJobNumber = next;
  industryJobCounterFloors.set(economyState, next);
  return next;
}

function ensureIndustryState(economyState) {
  if (!economyState.industryJobs || typeof economyState.industryJobs !== "object") {
    economyState.industryJobs = {};
  }
  if (!economyState.metrics || typeof economyState.metrics !== "object") {
    economyState.metrics = {};
  }
  reconcileIndustryJobCounter(economyState);
  if (!economyState.productionClocks || typeof economyState.productionClocks !== "object") {
    economyState.productionClocks = {};
  }
  if (!economyState.industryBlueprints || typeof economyState.industryBlueprints !== "object") {
    economyState.industryBlueprints = {};
  }
  economyState.nextIndustryBlueprintNumber = Math.max(
    1,
    toPositiveInt(economyState.nextIndustryBlueprintNumber, 1),
  );
  workforce.ensureState(economyState);
  industryHistory.ensure(economyState, simNow());
  return economyState.industryJobs;
}

function getMaxActiveJobs() {
  return Math.max(
    1,
    Math.min(1_000, toPositiveInt(config.livingEconomyMaxActiveIndustryJobs, 320)),
  );
}

function getMaxInstallsPerPulse() {
  const base = Math.max(
    1,
    Math.min(100, toPositiveInt(config.livingEconomyMaxProductionRunsPerPulse, 4)),
  );
  return mobilization.scaleUp(base, 2.5, mobilization.getIndustryRamp(), 100);
}

function getInstallIntervalMs() {
  const base = Math.max(
    30_000,
    toFiniteNumber(config.livingEconomyProductionIntervalSeconds, 120) * 1_000,
  );
  return mobilization.scaleDown(base, 4, mobilization.getIndustryRamp(), 30_000);
}

function getMaximumJobSeconds() {
  return Math.max(
    300,
    toFiniteNumber(config.livingEconomyIndustryMaximumJobSeconds, 7_200),
  );
}

function getMaxParallelHullLines() {
  // The fallback of 1 (legacy serialization) applies only when the config
  // entry is absent entirely; scripts loading the real config run at the
  // configured value. The limit is a ceiling, not a target: science jobs and
  // blueprint-copy turns still serialize within it. Under war-economy
  // mobilization the ceiling interpolates toward the hard clamp of 8.
  const base = Math.max(
    1,
    Math.min(8, toPositiveInt(config.livingEconomyMaxParallelHullLines, 1)),
  );
  return mobilization.scaleUp(base, 8 / 3, mobilization.getIndustryRamp(), 8);
}

function getTimeScale() {
  return Math.max(
    0.01,
    Math.min(100, toFiniteNumber(config.livingEconomyIndustryTimeScale, 1)),
  );
}

function getStationCorporationID(station) {
  const authored = toPositiveInt(station && station.corporationID, 0);
  if (authored > 0) return authored;
  const row = worldData.getStationByID(station && station.stationID);
  return toPositiveInt(row && (row.corporationID || row.ownerID), 0);
}

// Ownership refusals, counted rather than logged: the planner reaches this on
// the order of forty thousand times per full scan, so a line per refusal would
// be a log nobody can read. livingEconomyIndustry.getMetrics() carries them.
const blueprintAuthorityMetrics = {
  refusedBoundaryType: 0,
  refusedNotTheOwner: 0,
};

// The station's corporation must be able to answer for the design before its
// factory can build it. Only two answers refuse: the type may never come from a
// blueprint at all, or this corporation is one the authority describes and it is
// not the one holding the original. Everything the authority is silent about --
// tech II, which comes from invention, and the 155 station-owning corporations
// the library does not cover -- builds exactly as it did before.
function corporationMayManufacture(station, good) {
  if (good.factionRecipe) return true;
  if (!gates.isEnabled("livingEconomy.blueprintOwnership", config)) return true;
  const corporationID = getStationCorporationID(station);
  const productTypeID = toPositiveInt(good && good.typeID, 0);
  if (corporationID <= 0 || productTypeID <= 0) return true;
  const verdict = blueprintAuthority.mayCorporationManufacture(
    corporationID,
    productTypeID,
  );
  if (verdict.allowed) return true;
  if (verdict.reason === blueprintAuthority.REFUSAL.BOUNDARY) {
    blueprintAuthorityMetrics.refusedBoundaryType += 1;
  } else {
    blueprintAuthorityMetrics.refusedNotTheOwner += 1;
  }
  return false;
}

function getBlueprintAuthorityMetrics() {
  return {
    enforced: gates.isEnabled("livingEconomy.blueprintOwnership", config),
    ...blueprintAuthorityMetrics,
    holdings: blueprintHoldings.getMetrics(),
  };
}

function getBlueprintDefinitionByProductTypeID(productTypeID) {
  if (!blueprintDefinitionsByProductTypeID) {
    blueprintDefinitionsByProductTypeID = new Map();
    const result = database.read("industryBlueprints", "/");
    const definitions = result.success && result.data &&
      Array.isArray(result.data.blueprintDefinitions)
      ? result.data.blueprintDefinitions
      : [];
    for (const definition of definitions) {
      const typeID = toPositiveInt(definition && definition.productTypeID, 0);
      if (typeID > 0) blueprintDefinitionsByProductTypeID.set(typeID, definition);
    }
  }
  return blueprintDefinitionsByProductTypeID.get(toPositiveInt(productTypeID, 0)) || null;
}

function getFoundationAssemblyTimeSeconds(good, definition) {
  const authored = toFiniteNumber(
    definition && definition.activities && definition.activities.manufacturing &&
      definition.activities.manufacturing.time,
    0,
  );
  if (authored > 0) return authored;
  if (Number(good && good.typeID) === 1319) return 2_340;
  const valueISK = toFiniteNumber(good && good.priceAnchor, 0);
  if (valueISK <= 50_000) return 500;
  if (valueISK >= 1_000_000_000) return 1_500_000;
  if (valueISK >= 100_000_000) return 240_000;
  return 18_000;
}

function buildFoundationAssemblyRecipe(good, definition) {
  const typeID = toPositiveInt(good && good.typeID, 0);
  if (!FOUNDATION_ASSEMBLY_PRODUCT_TYPE_IDS.has(typeID)) return null;
  const factionAssembly = catalog.isPirateFactionHull(typeID);
  const materialBudgetISK = Math.max(1, toFiniteNumber(good.priceAnchor, 1) * 0.82);
  const timePerRunSeconds = getFoundationAssemblyTimeSeconds(good, definition);
  const sourceBlueprintTypeID = toPositiveInt(definition && definition.blueprintTypeID, 0);
  return Object.freeze({
    blueprintTypeID: sourceBlueprintTypeID || (900_000_000 + typeID),
    blueprintName: factionAssembly
      ? `${good.name} Faction Assembly Plan`
      : `${good.name} Foundation Assembly Plan`,
    sourceBlueprintTypeID,
    foundationAssembly: true,
    factionAssembly,
    productTypeID: typeID,
    productTypeName: String(good.name),
    productQuantityPerRun: 1,
    timePerRunSeconds,
    maxProductionLimit: Math.max(1, toPositiveInt(definition && definition.maxProductionLimit, 1)),
    copyingTimeSeconds: Math.max(1, Math.round(timePerRunSeconds * 0.8)),
    materialResearchTimeSeconds: Math.max(1, Math.round(timePerRunSeconds * 1.5)),
    timeResearchTimeSeconds: Math.max(1, Math.round(timePerRunSeconds * 1.5)),
    materials: Object.freeze(FOUNDATION_MINERAL_VALUE_SHARES.map((entry) => {
      const mineral = catalog.getGood(entry.typeID);
      const unitValue = Math.max(0.01, toFiniteNumber(mineral && mineral.priceAnchor, 0.01));
      return Object.freeze({
        typeID: entry.typeID,
        typeName: mineral && mineral.name,
        quantityPerRun: Math.max(1, Math.round((materialBudgetISK * entry.share) / unitValue)),
      });
    })),
  });
}

function getRecipe(good, corporationID) {
  const typeID = toPositiveInt(good && good.typeID, 0);
  if (!typeID) return null;
  const factionRecipe = require("./factionProductionRecipes").recipe(good, catalog, undefined, 1, corporationID);
  if (factionRecipe) return factionRecipe;
  // With faction shipyards enabled, pirate faction hulls are supplied by
  // their owning faction's shipyard stock instead of being assembled from
  // empire minerals: no recipe means demand coverage classifies them as
  // faction_import and industry never plans a mineral-consuming line.
  if (
    gates.isEnabled("livingEconomy.factionShipyard", config) &&
    catalog.isPirateFactionHull(typeID)
  ) {
    return null;
  }
  if (recipeCache.has(typeID)) return recipeCache.get(typeID);
  if (FOUNDATION_SPECIAL_RECIPES.has(typeID)) {
    const specialRecipe = FOUNDATION_SPECIAL_RECIPES.get(typeID);
    recipeCache.set(typeID, specialRecipe);
    return specialRecipe;
  }
  const definition = getBlueprintDefinitionByProductTypeID(typeID);
  const activity = definition && definition.activities && definition.activities.manufacturing;
  const product = Array.isArray(activity && activity.products)
    ? activity.products.find((entry) => toPositiveInt(entry && entry.typeID, 0) === typeID)
    : null;
  const materials = Array.isArray(activity && activity.materials)
    ? activity.materials.map((entry) => {
        const materialGood = catalog.getGood(entry && entry.typeID);
        return {
          typeID: toPositiveInt(entry && entry.typeID, 0),
          typeName: materialGood && materialGood.name,
          quantity: toPositiveInt(entry && entry.quantity, 0),
          good: materialGood,
        };
      })
    : [];
  const staticRecipe = definition && activity && product && materials.length > 0 &&
    materials.every((entry) => entry.typeID > 0 && entry.quantity > 0 && catalog.isMineralGood(entry.good))
    ? Object.freeze({
        blueprintTypeID: toPositiveInt(definition.blueprintTypeID, 0),
        blueprintName: String(definition.blueprintName || `${good.name} Blueprint`),
        productTypeID: typeID,
        productTypeName: String(good.name),
        productQuantityPerRun: toPositiveInt(product.quantity, 1),
        timePerRunSeconds: Math.max(1, toFiniteNumber(activity.time, 1)),
        maxProductionLimit: Math.max(1, toPositiveInt(definition.maxProductionLimit, 1)),
        copyingTimeSeconds: Math.max(
          1,
          toFiniteNumber(definition.activities && definition.activities.copying &&
            definition.activities.copying.time, activity.time),
        ),
        materialResearchTimeSeconds: Math.max(
          1,
          toFiniteNumber(definition.activities && definition.activities.research_material &&
            definition.activities.research_material.time, activity.time),
        ),
        timeResearchTimeSeconds: Math.max(
          1,
          toFiniteNumber(definition.activities && definition.activities.research_time &&
            definition.activities.research_time.time, activity.time),
        ),
        materials: Object.freeze(materials.map((entry) => Object.freeze({
          typeID: entry.typeID,
          typeName: entry.typeName,
          quantityPerRun: entry.quantity,
        }))),
      })
    : null;
  const recipe = staticRecipe || buildFoundationAssemblyRecipe(good, definition);
  recipeCache.set(typeID, recipe);
  return recipe;
}

function isActiveJob(job) {
  return Boolean(job && ACTIVE_STATES.has(String(job.status || "")));
}

function listActiveJobs(economyState) {
  ensureCompletionSchedule(economyState);
  const jobs = economyState.industryJobs;
  return [...activeJobIDs]
    .map((jobID) => jobs[jobID])
    .filter(isActiveJob);
}

function activeProductKey(productTypeID) {
  return toPositiveInt(productTypeID, 0);
}

function indexActiveJob(job) {
  if (!isActiveJob(job) || !job.jobID) return;
  activeJobIDs.add(job.jobID);
  const productTypeID = activeProductKey(job.productTypeID);
  if (productTypeID) {
    let jobIDs = activeJobIDsByProductTypeID.get(productTypeID);
    if (!jobIDs) {
      jobIDs = new Set();
      activeJobIDsByProductTypeID.set(productTypeID, jobIDs);
    }
    jobIDs.add(job.jobID);
  }
  const blueprintAssetID = String(job.blueprintAssetID || "").trim();
  if (blueprintAssetID) activeBlueprintAssetIDs.add(blueprintAssetID);
  if (String(job.status || "") === "reserving") reservingJobIDs.add(job.jobID);
}

function unindexActiveJob(job) {
  if (!job || !job.jobID) return;
  activeJobIDs.delete(job.jobID);
  reservingJobIDs.delete(job.jobID);
  const productTypeID = activeProductKey(job.productTypeID);
  const productJobIDs = activeJobIDsByProductTypeID.get(productTypeID);
  if (productJobIDs) {
    productJobIDs.delete(job.jobID);
    if (productJobIDs.size <= 0) activeJobIDsByProductTypeID.delete(productTypeID);
  }
  const blueprintAssetID = String(job.blueprintAssetID || "").trim();
  if (blueprintAssetID) {
    const stillActive = [...activeJobIDs].some((jobID) => (
      String(indexedIndustryJobs && indexedIndustryJobs[jobID] &&
        indexedIndustryJobs[jobID].blueprintAssetID || "").trim() === blueprintAssetID
    ));
    if (!stillActive) activeBlueprintAssetIDs.delete(blueprintAssetID);
  }
}

function getActiveProductJobs(economyState, productTypeID) {
  ensureCompletionSchedule(economyState);
  const jobIDs = activeJobIDsByProductTypeID.get(activeProductKey(productTypeID));
  if (!jobIDs) return [];
  return [...jobIDs]
    .map((jobID) => economyState.industryJobs[jobID])
    .filter(isActiveJob);
}

function getCompletionDueAtMs(job, nowMs = simNow()) {
  const status = String(job && job.status || "");
  if (status === "running") {
    return Math.max(0, toFiniteNumber(job.endsAtMs, 0));
  }
  if (status === "output_pending") {
    return Math.max(
      toFiniteNumber(job.endsAtMs, 0),
      toFiniteNumber(job.nextCompletionAttemptAtMs, nowMs),
    );
  }
  return 0;
}

function scheduleCompletion(job, nowMs = simNow()) {
  const dueAtMs = getCompletionDueAtMs(job, nowMs);
  if (!job || !job.jobID || dueAtMs <= 0) {
    if (job && job.jobID) completionDeadlineQueue.remove(job.jobID);
    return false;
  }
  completionDeadlineQueue.schedule(job.jobID, dueAtMs, null);
  completionScheduleMetrics.schedules += 1;
  return true;
}

function rebuildCompletionSchedule(economyState, nowMs = simNow()) {
  const jobs = ensureIndustryState(economyState);
  completionDeadlineQueue.clear();
  activeJobIDs.clear();
  activeJobIDsByProductTypeID.clear();
  activeBlueprintAssetIDs.clear();
  reservingJobIDs.clear();
  for (const job of Object.values(jobs)) {
    scheduleCompletion(job, nowMs);
    indexActiveJob(job);
  }
  indexedIndustryJobs = jobs;
  nextCompletedJobPruneAtMs = 0;
  completionScheduleMetrics.rebuilds += 1;
}

function ensureCompletionSchedule(economyState, nowMs = simNow()) {
  const jobs = ensureIndustryState(economyState);
  if (indexedIndustryJobs !== jobs) rebuildCompletionSchedule(economyState, nowMs);
  return completionDeadlineQueue;
}

function getProductionCandidateRuns(details = {}) {
  const recipe = details.recipe || {};
  const productQuantityPerRun = Math.max(
    1,
    toPositiveInt(recipe.productQuantityPerRun, 1),
  );
  const shortage = Math.max(1, toPositiveInt(details.shortage, 1));
  const preferredOutput = Math.max(
    productQuantityPerRun,
    toPositiveInt(details.preferredOutput, productQuantityPerRun),
  );
  const maximumRunsByDuration = Math.max(
    1,
    toPositiveInt(details.maximumRunsByDuration, 1),
  );
  // Hull replacements and premium hulls install one hull per line.
  // A premium stock batch must fit the gate's one-spare allowance; ordinary
  // stock-driven ships and non-ship production keep their batch calculation.
  // b19 Fix 4: permanent pirate hull recipes are premium too, so membership
  // in premiumIDs() counts as well as finiteness.
  const incrementalHullLimit = (
    details.good &&
    details.good.category === catalog.CATEGORY.SHIP &&
    (details.demandDriven === true || recipe.finiteRuns === true ||
      exoticIndustry.premiumIDs().has(Number(details.good.typeID)))
  )
    ? 1
    : Number.MAX_SAFE_INTEGER;
  return Math.max(1, Math.min(
    Math.ceil(shortage / productQuantityPerRun),
    Math.ceil(preferredOutput / productQuantityPerRun),
    maximumRunsByDuration,
    incrementalHullLimit,
  ));
}

function hasActiveProductJob(economyState, stationID, productTypeID) {
  return getActiveProductJobs(economyState, productTypeID).some((job) => (
    Number(job.stationID) === Number(stationID) &&
    Number(job.productTypeID) === Number(productTypeID)
  ));
}

function buildPriorityInputReservations(priorityRequirements = [], context = null) {
  const reservationsByStation = new Map();
  const comparePriority = (left, right) => (
    Number(String(right.outputRequirementKind || "") === "hull") -
      Number(String(left.outputRequirementKind || "") === "hull") ||
    (
      toPositiveInt(left.demandCreatedAtMs, Number.MAX_SAFE_INTEGER) -
      toPositiveInt(right.demandCreatedAtMs, Number.MAX_SAFE_INTEGER)
    ) ||
    toPositiveInt(left.outputTypeID, 0) - toPositiveInt(right.outputTypeID, 0)
  );
  const requirements = Array.isArray(priorityRequirements) ? priorityRequirements : [];
  const inputs = requirements.filter(row => row?.demandKind === "production_input");
  const eligible = context && inputs.length ? priorityInputEligibility({ ...context, requirements }) : null;
  // Same hull/age/product order and scalar amounts. Check the complete bill
  // before claiming any of it, so a missing input cannot hold unrelated stock.
  const ordered = eligible ? inputs.sort(comparePriority) : inputs;
  for (const requirement of ordered) {
    if (String(requirement && requirement.demandKind || "") !== "production_input") {
      continue;
    }
    const stationID = toPositiveInt(requirement && requirement.stationID, 0);
    const materialTypeID = toPositiveInt(requirement && requirement.typeID, 0);
    const outputTypeID = toPositiveInt(requirement && requirement.outputTypeID, 0);
    const remainingQuantity = toPositiveInt(
      requirement && requirement.remainingQuantity,
      0,
    );
    if (!stationID || !materialTypeID || !outputTypeID || !remainingQuantity) {
      continue;
    }
    if (eligible && !eligible(requirement, reservationsByStation)) continue;
    if (!reservationsByStation.has(stationID)) {
      reservationsByStation.set(stationID, new Map());
    }
    const stationReservations = reservationsByStation.get(stationID);
    const next = {
      materialTypeID,
      outputTypeID,
      outputRequirementKind: String(
        requirement.outputRequirementKind || "",
      ),
      demandCreatedAtMs: toPositiveInt(
        requirement.demandCreatedAtMs,
        Number.MAX_SAFE_INTEGER,
      ),
      remainingQuantity,
    };
    const current = stationReservations.get(materialTypeID);
    if (!current || comparePriority(next, current) < 0) {
      stationReservations.set(materialTypeID, next);
    } else if (current.outputTypeID === outputTypeID) {
      current.remainingQuantity = Math.max(
        current.remainingQuantity,
        remainingQuantity,
      );
    }
  }
  return reservationsByStation;
}

function getPriorityInputReserveByTypeID(
  reservationsByStation,
  stationID,
  candidateOutputTypeID,
) {
  const result = new Map();
  const stationReservations = reservationsByStation instanceof Map
    ? reservationsByStation.get(Number(stationID))
    : null;
  if (!(stationReservations instanceof Map)) return result;
  for (const [materialTypeID, reservation] of stationReservations.entries()) {
    if (Number(reservation.outputTypeID) === Number(candidateOutputTypeID)) {
      continue;
    }
    result.set(
      Number(materialTypeID),
      toPositiveInt(reservation.remainingQuantity, 0),
    );
  }
  return result;
}

function buildCandidate(economyState, stockMap, getStockRow, station, good, nowMs, options = {}) {
  // #296 (owner, 7 Oct 2026): shelf stock only for what the faction requires.
  // A demand-driven line (replacement request, other order) is built for any
  // item exactly as before; the stock-driven path below asks the faction's
  // requirement set first, so the three-batch floor cannot shelve unused items.
  // b26 L6a: a customer line (a player's buy order, `customerUnits`) is demand too: it skips the #296
  // requirement set and the full-shelf return, but it is NOT demand-driven (no priority score, no war clock,
  // no parallel-hull exception) and leaves no idle reason or input request behind (review must-fix 3).
  // Lane A (markets, 7 Dec 2026): a market line (`marketUnits`) is the same shape - the owner's 24 Nov/7 Dec order
  // lifts #296 for THIS lane only, because the goods are built to be sold, not shelved for the faction.
  const customerUnits = toPositiveInt(options.customerUnits, 0);
  const marketUnits = toPositiveInt(options.marketUnits, 0);
  if (customerUnits > 0 || marketUnits > 0) options = { ...options, idleRecorder: null, onShortInputs: null, priorityDemandUnits: 0 };
  if (!(toPositiveInt(options.priorityDemandUnits, 0) > 0) && !customerUnits && !marketUnits &&
      factionRequirements.requires(station, good) === false) return null;
  let recipe = getRecipe(good, station.corporationID);
  if (!recipe || recipe.exoticBlocked) return null;
  if (!corporationMayManufacture(station, good)) return null;
  const activeStationJobs = getActiveProductJobs(economyState, good.typeID)
    .filter((job) => Number(job.stationID) === Number(station.stationID));
  if (activeStationJobs.length > 0) {
    // Demand-driven hull replacement may run several one-hull lines side by
    // side at the same producer; everything else keeps the legacy rule of
    // one active job per station and product.
    const parallelHullEligible =
      toPositiveInt(options.priorityDemandUnits, 0) > 0 &&
      good.category === catalog.CATEGORY.SHIP &&
      activeStationJobs.every(
        (job) =>
          String(job.activity || ACTIVITY.MANUFACTURING) ===
            ACTIVITY.MANUFACTURING,
      ) &&
      activeStationJobs.length < getMaxParallelHullLines();
    if (!parallelHullEligible) {
      options.idleRecorder?.decision(station.stationID, good.typeID, "NO_FREE_SLOT");
      return null;
    }
  }
  const producerCeiling = catalog.getProducerCeiling(station, good);
  if (producerCeiling <= 0) return null;
  const productRow = getStockRow(stockMap, station.stationID, good.typeID);
  // Spares kept for the pilots who live here are not shelf stock: the factory
  // builds until they are complete and its own shelf is free to send out.
  const residentKept = toPositiveInt(options.residentReserves?.get(
    `${station.factionID}:${station.stationID}:${good.typeID}`), 0);
  const currentQuantity = Math.max(0, toPositiveInt(productRow && productRow.quantity, 0) - residentKept);
  const normalShortage = Math.max(0, producerCeiling - currentQuantity);
  const priorityDemandUnits = toPositiveInt(options.priorityDemandUnits, 0);
  const demandDriven = priorityDemandUnits > 0;
  const shelfSatisfied = !demandDriven && !customerUnits && !marketUnits &&
    (normalShortage <= 0 || currentQuantity >= Math.round(producerCeiling * 0.7));
  // Owner, 23 Oct 2026 (#275): full shelves still prepare finite copies.
  // The candidate is research-only; the existing threshold still stops builds.
  if (shelfSatisfied && recipe.finiteRuns !== true) return null;
  const shortage = demandDriven ? priorityDemandUnits : customerUnits || marketUnits || normalShortage;
  const clockKey = stockKey(station.stationID, good.typeID);
  if (nowMs - toFiniteNumber(economyState.productionClocks[clockKey], 0) < getInstallIntervalMs()) {
    options.idleRecorder?.decision(station.stationID, good.typeID, "AWAITING_SCHEDULER");
    return null;
  }
  const productionMultiplier = catalog.getProductionMultiplier(station, good.category);
  const preferredOutput = Math.max(
    recipe.productQuantityPerRun,
    Math.round(toPositiveInt(good.productionBatch, 1) * productionMultiplier),
  );
  const maximumRunsByDuration = Math.max(
    1,
    Math.floor(getMaximumJobSeconds() / recipe.timePerRunSeconds),
  );
  const runs = getProductionCandidateRuns({
    // A customer hull is built one per line, like a replacement hull; a market line runs one production batch.
    demandDriven: demandDriven || customerUnits > 0 || marketUnits > 0,
    good,
    recipe,
    shortage,
    preferredOutput,
    maximumRunsByDuration,
  });
  if (good.factionRecipe?.kind === "advanced") {
    recipe = require("./factionProductionRecipes").recipe(good, catalog,
      typeID => Number(getStockRow(stockMap, station.stationID, typeID)?.quantity || 0), runs, station.corporationID);
  }
  const inputs = recipe.materials.map((material) => {
    const quantity = material.quantityPerRun * runs;
    const row = getStockRow(stockMap, station.stationID, material.typeID);
    const materialGood = catalog.getGood(material.typeID);
    const available = toPositiveInt(row && row.quantity, 0);
    const reservedForPriorityDemand = Math.min(
      available,
      toPositiveInt(
        options.priorityInputReserveByTypeID instanceof Map
          ? options.priorityInputReserveByTypeID.get(Number(material.typeID))
          : 0,
        0,
      ),
    );
    const unitValue = Math.max(
      0.01,
      toFiniteNumber(row && row.price, materialGood && materialGood.priceAnchor || 0.01),
    );
    return {
      typeID: material.typeID,
      typeName: material.typeName,
      quantity,
      unitValue,
      valueISK: roundMoney(quantity * unitValue),
      available,
      reservedForPriorityDemand,
      availableForCandidate: Math.max(0, available - reservedForPriorityDemand),
    };
  });
  const score =
    (demandDriven ? 1_000_000_000 : 0) +
    (
      demandDriven && String(options.priorityRequirementKind || "") === "hull"
        ? 50_000_000
        : 0
    ) +
    ((shortage / Math.max(1, producerCeiling)) * 100) +
    (productionMultiplier * 10) +
    (String(station.hubTier || "") === "regional" ? 12 : 0);
  const outputQuantity = recipe.productQuantityPerRun * runs;
  const durationSeconds = Math.max(
    1,
    Math.round(recipe.timePerRunSeconds * runs * getTimeScale()),
  );
  let inventAhead = shelfSatisfied;
  // A customer or market line builds only from inputs already at the factory: never invent ahead, never ask for inputs.
  if ((customerUnits > 0 || marketUnits > 0) && inputs.some((entry) => entry.availableForCandidate < entry.quantity)) return null;
  if (inventAhead || inputs.some((entry) => entry.availableForCandidate < entry.quantity)) {
    // Everything else about this line is fine and only its inputs are missing at
    // this station. The stock-input planner asks for exactly those inputs.
    // A full shelf is not short of inputs; its research-only line explains
    // nothing, so the workplace keeps "nothing to build" unless work starts.
    if (!shelfSatisfied) options.idleRecorder?.decision(station.stationID, good.typeID, "NO_INPUTS_AT_WORKPLACE", score);
    if (!shelfSatisfied && typeof options.onShortInputs === "function") {
      options.onShortInputs({ station, good, recipe, runs, inputs, shortage, producerCeiling, score });
    }
    // #261 owner decision, 4 Oct 2026: a finite line may invent its copy ahead
    // of its other materials, so it stays a candidate (for invention only)
    // where the attempt's own datacores are already in stock. A missing T1
    // source copy may be prepared before those datacores arrive (#270).
    inventAhead = recipe.finiteRuns === true && exoticIndustry.inventionReady({ good, recipe, station,
      available: (typeID) => toPositiveInt(getStockRow(stockMap, station.stationID, typeID)?.quantity, 0) }) ||
      exoticIndustry.sourceCopyReady({ good, recipe });
    if (!inventAhead) return null;
  }
  return {
    ...(inventAhead ? { inventAhead: true } : {}),
    ...(shelfSatisfied ? { shelfSatisfied: true } : {}),
    station,
    good,
    recipe,
    runs,
    inputs,
    outputQuantity,
    durationSeconds,
    shortage,
    normalShortage,
    priorityDemandUnits,
    demandDriven,
    producerCeiling,
    score,
  };
}

// The products a Manufacturer station would make if only its inputs were here.
//
// One scan over the stations that host a worker (the per-pulse worker index is
// the only station list it walks), through the very same gates buildCandidate
// applies: recipe, ownership, producer ceiling, the normal-shortage rule, the
// production clock, an active line. A line rejected for its inputs alone is
// reported instead of dropped. Each station keeps its `maxProductsPerStation`
// best by the scheduler's own score. Nothing is written; it is the planner's
// read of "what would this station make next, and what does it lack".
async function collectStockInputNeeds(economyState, stockMap, getStockRow, stations, nowMs, options = {}) {
  const workerIndex = options.workerIndex;
  const limit = Math.max(0, toPositiveInt(options.maxProductsPerStation, 0));
  const stats = { stationsScanned: 0, goodsScanned: 0 };
  if (!workerIndex || limit <= 0) return { needs: [], factoryBatches: [], stats };
  // A planning snapshot must not outlive a yield: it is taken again after each one.
  let reader = getStockRow.planningSnapshot?.() || getStockRow;
  const reservations = buildPriorityInputReservations(options.priorityRequirements, {
    economyState, stations: options.allStations || stations,
    readQuantity: (station, typeID) => reader(stockMap, station.stationID, typeID, station.corporationID)?.quantity,
  });
  const workBudget = options.workBudget;
  const goods = catalog.GOODS.filter((good) => !catalog.isMineralGood(good) && toPositiveInt(good.productionBatch, 0) > 0);
  const needs = [], factoryBatches = [];
  for (const station of Array.isArray(stations) ? stations : []) {
    if (!workerIndex.hasWorker(station.stationID)) continue;
    stats.stationsScanned += 1;
    const found = [], next = [];
    for (const good of goods) {
      try {
        stats.goodsScanned += 1;
        const candidate = buildCandidate(economyState, stockMap, reader, station, good, nowMs, {
          priorityInputReserveByTypeID: getPriorityInputReserveByTypeID(reservations, station.stationID, good.typeID),
          onShortInputs: (record) => { found.push(record); next.push(record); },
          residentReserves: options.residentReserves,
        });
        if (candidate && !candidate.inventAhead) next.push(candidate);
      } catch (error) {
        failItem(economyState, "industry", { stationID: station.stationID, typeID: good.typeID }, error, nowMs, options.reportFailure || options.workBudget?.reportFailure);
      }
    }
    found.sort((left, right) => (
      right.score - left.score || Number(left.good.typeID) - Number(right.good.typeID)
    ));
    needs.push(...found.slice(0, limit));
    // Same bounded product proposals and scheduler score, now including a
    // supplied line. Protect one batch per proposal, never the future queue.
    next.sort((left, right) => right.score - left.score || Number(left.good.typeID) - Number(right.good.typeID));
    factoryBatches.push(...next.slice(0, limit));
    if (workBudget && typeof workBudget.checkpoint === "function") {
      await workBudget.checkpoint();
      reader = getStockRow.planningSnapshot?.() || getStockRow;
    }
  }
  return { needs, factoryBatches, stats };
}

async function buildCandidates(economyState, stockMap, getStockRow, nowMs, options = {}) {
  const planning = require(path.join(__dirname, "livingFactionPlanning"));
  if (options.factionScoped && !options.resourceScope) {
    const allStations = options.allStations || options.stations || [];
    const result = [];
    for (const [resourceScope, group] of planning.groups(allStations)) {
      try {
        result.push(...await buildCandidates(economyState, stockMap, getStockRow, nowMs, {
          ...options, resourceScope, allStations: group,
          stations: (options.stations || allStations).filter(s => planning.scope(s.corporationID) === resourceScope),
          priorityRequirements: (options.priorityRequirements || []).filter(r => planning.scope(r.corporationID) === resourceScope),
        }));
      } catch (error) {
        failItem(economyState, "industry", resourceScope, error, nowMs, options.reportFailure || options.workBudget?.reportFailure);
      }
    }
    return result.sort((a, b) => b.score - a.score || a.station.stationID - b.station.stationID || a.good.typeID - b.good.typeID);
  }
  const candidates = [];
  const liveStockRow = getStockRow;
  const refreshStockReader = () => { getStockRow = liveStockRow.planningSnapshot?.() || liveStockRow; };
  refreshStockReader();
  const stations = Array.isArray(options.stations)
    ? options.stations
    : catalog.STATIONS;
  const allStations = options.allStations || catalog.STATIONS;
  const workBudget = options.workBudget;
  // A producer without a worker stationed at it can never start a line, so it is
  // not planned for at all: it neither spends the pulse's install attempts nor
  // is chosen as the emergency producer. Only stations the caller's worker index
  // knows about are scanned; without an index the scan is unchanged.
  const workerIndex = options.workerIndex && typeof options.workerIndex.hasWorker === "function"
    ? options.workerIndex
    : null;
  const stats = options.stats && typeof options.stats === "object" ? options.stats : null;
  const requestedByTypeID = new Map();
  const alreadyNettedByTypeID = new Map();
  const preferredProducerByTypeID = new Map();
  const priorityRequirementKindByTypeID = new Map();
  const priorityInputReservations = buildPriorityInputReservations(
    options.priorityRequirements,
    { economyState, stations: allStations,
      readQuantity: (station, typeID) => getStockRow(stockMap, station.stationID, typeID, station.corporationID)?.quantity },
  );
  for (const requirement of Array.isArray(options.priorityRequirements)
    ? options.priorityRequirements
    : []) {
    const typeID = toPositiveInt(requirement && requirement.typeID, 0);
    const remaining = toPositiveInt(requirement && requirement.remainingQuantity, 0);
    const good = catalog.getGood(typeID);
    if (
      !typeID ||
      !remaining ||
      !good ||
      catalog.isMineralGood(good) ||
      (
        String(requirement && requirement.demandKind || "") === "production_input" &&
        !getRecipe(good)
      )
    ) continue;
    requestedByTypeID.set(typeID, toPositiveInt(requestedByTypeID.get(typeID), 0) + remaining);
    if (requirement.stockAlreadyNetted === true) alreadyNettedByTypeID.set(typeID,
      toPositiveInt(alreadyNettedByTypeID.get(typeID), 0) + remaining);
    const requirementKind = String(
      requirement.requirementKind || requirement.outputRequirementKind || "",
    );
    if (
      requirementKind === "hull" ||
      !priorityRequirementKindByTypeID.has(typeID)
    ) {
      priorityRequirementKindByTypeID.set(typeID, requirementKind);
    }
    const preferredProducerStationID = toPositiveInt(
      requirement && requirement.preferredProducerStationID,
      0,
    );
    if (preferredProducerStationID && !preferredProducerByTypeID.has(typeID)) {
      preferredProducerByTypeID.set(typeID, preferredProducerStationID);
    }
  }
  const priorityDeficitByTypeID = new Map();
  let stockChecks = 0;
  for (const [typeID, requested] of requestedByTypeID.entries()) {
    const activeProductJobs = getActiveProductJobs(economyState, typeID)
      .filter(job => !options.resourceScope || planning.scope(job.corporationID) === options.resourceScope);
    // A science job is already preparing this product's blueprint chain. Do
    // not start the same emergency line at several factories on later pulses.
    if (activeProductJobs.some((job) => String(job.activity) !== ACTIVITY.MANUFACTURING)) {
      continue;
    }
    let available = 0;
    const counted = new Set();
    for (const station of allStations) {
      const key = planning.inventoryKey(station.stationID, station.corporationID, typeID);
      if (counted.has(key)) continue;
      counted.add(key);
      available += toPositiveInt(getStockRow(stockMap, station.stationID, typeID, station.corporationID).quantity, 0);
      if (workBudget && ++stockChecks % 16 === 0) {
        await workBudget.checkpoint();
        refreshStockReader();
      }
    }
    // A grounded miner's bill already excludes shared usable stock. Only the
    // ordinary full-package part may be covered by these existing balances;
    // real running output below still covers either kind of request.
    if (alreadyNettedByTypeID.has(typeID)) {
      available = Math.min(available, requested - alreadyNettedByTypeID.get(typeID));
    }
    for (const job of activeProductJobs) {
      if (Number(job.productTypeID) === typeID && String(job.activity) === ACTIVITY.MANUFACTURING) {
        available += toPositiveInt(job.productQuantity, 0);
      }
    }
    const deficit = Math.max(0, requested - available);
    if (deficit > 0) priorityDeficitByTypeID.set(typeID, deficit);
  }
  let scannedRows = 0;
  for (const station of stations) {
    if (workerIndex && !workerIndex.hasWorker(station.stationID)) {
      if (stats) stats.stationsSkippedNoWorker = toPositiveInt(stats.stationsSkippedNoWorker, 0) + 1;
      continue;
    }
    options.idleRecorder?.evaluated(station.stationID);
    for (const good of catalog.GOODS) {
      try {
        if (catalog.isMineralGood(good) || toPositiveInt(good.productionBatch, 0) <= 0) continue;
        const candidate = buildCandidate(
          economyState,
          stockMap,
          getStockRow,
          station,
          good,
          nowMs,
          {
            idleRecorder: options.idleRecorder,
            residentReserves: options.residentReserves,
            priorityDemandUnits: priorityDeficitByTypeID.get(good.typeID) || 0,
            priorityRequirementKind:
              priorityRequirementKindByTypeID.get(good.typeID) || "",
            priorityInputReserveByTypeID: getPriorityInputReserveByTypeID(
              priorityInputReservations,
              station.stationID,
              good.typeID,
            ),
          },
        );
        if (candidate) {
          candidates.push(candidate);
          options.idleRecorder?.candidate(candidate, "AWAITING_SCHEDULER");
        }
        scannedRows += 1;
        if (
          workBudget &&
          typeof workBudget.checkpoint === "function" &&
          scannedRows % 16 === 0
        ) {
          await workBudget.checkpoint();
          refreshStockReader();
        }
      } catch (error) {
        failItem(economyState, "industry", { stationID: station.stationID, typeID: good.typeID }, error, nowMs, options.reportFailure || options.workBudget?.reportFailure);
      }
    }
  }
  // Producers for the emergency scan below: only stations with a worker.
  const priorityPool = workerIndex
    ? allStations.filter((station) => workerIndex.hasWorker(station.stationID))
    : allStations;
  if (workerIndex && stats && priorityDeficitByTypeID.size > 0) {
    stats.stationsSkippedNoWorker = toPositiveInt(stats.stationsSkippedNoWorker, 0) +
      (allStations.length - priorityPool.length);
  }
  // Normal stock planning is region-sharded, but an explicit military or
  // campaign shortage must not wait for every region to take a turn. Find one
  // viable producer anywhere in the modeled network for each uncovered type;
  // the ordinary bounded install limit still controls how many lines start.
  for (const [typeID, priorityDemandUnits] of priorityDeficitByTypeID.entries()) {
    if (candidates.some((candidate) => (
      candidate.demandDriven && candidate.inventAhead !== true && Number(candidate.good.typeID) === typeID
    ))) continue;
    const good = catalog.getGood(typeID);
    if (!good || !getRecipe(good)) continue;
    let inventAheadFallback = null;
    const priorityStations = [...priorityPool].sort((left, right) => (
      Number(Number(left.stationID) === preferredProducerByTypeID.get(typeID)) * -1 -
        Number(Number(right.stationID) === preferredProducerByTypeID.get(typeID)) * -1 ||
      catalog.getProducerCeiling(right, good) - catalog.getProducerCeiling(left, good) ||
      Number(left.stationID) - Number(right.stationID)
    ));
    for (const station of priorityStations) {
      try {
        scannedRows += 1;
        if (workBudget && scannedRows % 16 === 0) {
          await workBudget.checkpoint();
          refreshStockReader();
        }
        const candidate = buildCandidate(
          economyState,
          stockMap,
          getStockRow,
          station,
          good,
          nowMs,
          {
            idleRecorder: options.idleRecorder,
            priorityDemandUnits,
            priorityRequirementKind:
              priorityRequirementKindByTypeID.get(good.typeID) || "",
            priorityInputReserveByTypeID: getPriorityInputReserveByTypeID(
              priorityInputReservations,
              station.stationID,
              good.typeID,
            ),
          },
        );
        if (!candidate) continue;
        options.idleRecorder?.candidate(candidate, "AWAITING_SCHEDULER");
        // An invent-ahead line (#261) must not displace a producer that has
        // the materials; it is kept only if no such producer turns up.
        if (candidate.inventAhead === true) {
          inventAheadFallback ||= candidate;
          continue;
        }
        inventAheadFallback = null;
        candidates.push(candidate);
        break;
      } catch (error) {
        failItem(economyState, "industry", { stationID: station.stationID, typeID }, error, nowMs, options.reportFailure || options.workBudget?.reportFailure);
      }
    }
    if (inventAheadFallback && !candidates.some((candidate) => (
      Number(candidate.good.typeID) === typeID &&
      Number(candidate.station.stationID) === Number(inventAheadFallback.station.stationID)
    ))) candidates.push(inventAheadFallback);
  }
  return candidates.sort((left, right) => (
    right.score - left.score ||
    Number(left.station.stationID) - Number(right.station.stationID) ||
    Number(left.good.typeID) - Number(right.good.typeID)
  ));
}

// b26 L6a (build to order): the static filter a player bid must pass before it is planned, with no stock read
// (review must-fix 4): a T1 item with a permanent recipe this corporation may build here. Not finite (T2 /
// pirate), advanced, premium, mineral, ore, ice, moon or exotic.
function isCustomerEligible(station, typeID) {
  const good = catalog.getGood(typeID);
  if (!station || !good || catalog.isMineralGood(good) || toPositiveInt(good.productionBatch, 0) <= 0) return false;
  if (good.category === catalog.CATEGORY.ORE || ["exotic", "moon_material", "ice_product"].includes(good.category)) return false;
  if (good.factionRecipe?.kind === "advanced" || exoticIndustry.premiumIDs().has(Number(typeID))) return false;
  let recipe = null;
  try { recipe = getRecipe(good, station.corporationID); } catch (_error) { return false; }
  if (!recipe || recipe.exoticBlocked || recipe.finiteRuns === true) return false;
  return corporationMayManufacture(station, good);
}

// Lane A (markets, owner order 7 Dec 2026, item 2): a market line builds T1 ammo, modules and drones the faction does
// not need itself, to stock markets and feed trade wars. Owner Q4 order: ammo, modules, drones first (gas, ice and
// minerals are item 1's surplus path; ships are a later, owner-gated step). It is the b26 customer-candidate lane
// with `marketUnits` in place of a bid: leftover slots only, own fleet/needs and player orders always first, never
// more than a quarter of a faction's build slots (the #273 copy-quarter shape) and never the last free job slot
// (#595 keeps that for a customer line). Inputs must already be at the factory, so the line asks for nothing and
// cannot starve an own line's materials. Switch: livingEconomyMarketProductionEnabled (default off until proven).
const MARKET_LINE_CATEGORIES = Object.freeze(["ammo", "drone", "combat_module", "freight_module", "mining_module",
  "exploration", "repair"]);
const MARKET_LINE_SLOT_SHARE = 0.25;
const MARKET_LINE_GOODS_PER_STATION = 8;    // built candidates per station per pulse
const MARKET_LINE_RANKED_PER_STATION = 24;  // static goods ranked before the batch-eligibility checks

function isMarketLineGood(goodEntry) {
  return Boolean(goodEntry && MARKET_LINE_CATEGORIES.includes(goodEntry.category) &&
    toPositiveInt(goodEntry.productionBatch, 0) > 0 && !catalog.isMineralGood(goodEntry));
}

// What a market line may build here: the b26 customer filter (T1, permanent recipe, this corporation may make it,
// never exotic/premium/finite) limited to the owner's market-goods categories.
function isMarketLineEligible(station, goodEntry) {
  return Boolean(goodEntry && isMarketLineGood(goodEntry) && isCustomerEligible(station, goodEntry.typeID));
}

// Best goods first: an open war campaign's undercut basket in the faction's region wins, then the region's demand
// for the category (the racial product preference breaks ties), then the lowest type ID so a pulse is deterministic.
// Static per station; no stock read, no recipe lookup.
function rankMarketLineGoods(station, warGoods) {
  const ranked = [];
  for (const good of catalog.GOODS) {
    if (!isMarketLineGood(good)) continue;
    const war = warGoods && warGoods.has(Number(good.typeID)) ? 1 : 0;
    const demand = catalog.getDemandMultiplier(station, good.category) * catalog.getProductDemandFactor(station, good);
    ranked.push({ good, score: war * 1_000_000 + demand });
  }
  ranked.sort((left, right) => right.score - left.score || Number(left.good.typeID) - Number(right.good.typeID));
  return ranked.slice(0, MARKET_LINE_RANKED_PER_STATION).map(row => row.good);
}

// Lane A: one candidate per good the station would make for the market, scored below every own line (>= 0) and
// below a customer line (-1): -2. Only a station that would SELL the good (lane D's frozen
// sellPoints.sellStationFor seam; off/empires answer this station, today's behaviour) and has a worker on duty is
// considered. `planned` holds the station:type pairs this pulse's own and customer candidates already cover, so one
// pulse never plans two lines for the same product. Work is bounded per station and yields like the customer lane.
async function buildMarketCandidates(economyState, stockMap, dependencies, nowMs, workerIndex, planned = new Set()) {
  const line = dependencies.marketLine;
  if (!line) return [];
  const getStockRow = dependencies.getStockRow.planningSnapshot?.() || dependencies.getStockRow;
  const allStations = dependencies.allStations || catalog.STATIONS;
  const stations = (dependencies.stations || allStations).filter(station => workerIndex.hasWorker(station.stationID));
  if (!stations.length) return [];
  const sellPoints = require("../../../_secondary/factionMarkets/sellPoints");
  const reservations = buildPriorityInputReservations(dependencies.priorityRequirements, { economyState,
    stations: allStations,
    readQuantity: (station, typeID) => getStockRow(stockMap, station.stationID, typeID, station.corporationID)?.quantity });
  const result = [];
  let checks = 0;
  for (const station of stations) {
    const employer = require("./factionProductionOwners").getEmployer(station.corporationID);
    if (!employer || !employer.factionID) continue;
    const warGoods = line.warGoods ? line.warGoods(employer.factionID, station.regionID) : null;
    let built = 0;
    for (const good of rankMarketLineGoods(station, warGoods)) {
      if (built >= MARKET_LINE_GOODS_PER_STATION) break;
      if (planned.has(`${station.stationID}:${good.typeID}`)) continue;
      if (++checks % 16 === 0 && dependencies.workBudget && typeof dependencies.workBudget.checkpoint === "function") {
        await dependencies.workBudget.checkpoint();
      }
      try {
        if (!isMarketLineEligible(station, good)) continue;
        // Lane D seam (frozen signature): build only while this faction has somewhere to sell the good. Off (the
        // shipped default) and every empire answer this station; a pirate faction with low-sec sell points answers
        // its point, and the sale happens there after the haul - so the line still builds where the industry is
        // (AD integration, coord ruling 9 Dec: the point usually has no worker, and requiring the answer to BE this
        // station left a pirate with points building no market line at all).
        if (!(Number(sellPoints.sellStationFor(employer.factionID, good, { state: economyState, config,
          stationID: station.stationID, regionID: station.regionID })) > 0)) continue;
        const outputUnits = Math.max(1, Math.round(toPositiveInt(good.productionBatch, 1) *
          catalog.getProductionMultiplier(station, good.category)));
        const candidate = buildCandidate(economyState, stockMap, getStockRow, station, good, nowMs, {
          marketUnits: outputUnits,
          priorityInputReserveByTypeID: getPriorityInputReserveByTypeID(reservations, station.stationID, good.typeID),
        });
        if (!candidate || candidate.inventAhead || candidate.shelfSatisfied) continue;
        candidate.marketLine = true;
        candidate.score = -2;
        result.push(candidate);
        built += 1;
      } catch (error) {
        failItem(economyState, "industry", { stationID: station.stationID, typeID: good.typeID }, error, nowMs,
          dependencies.reportFailure || dependencies.workBudget?.reportFailure);
      }
    }
  }
  return result;
}

// b26 L6a: one candidate per customer requirement, at the bid's own station only, scored below every own line
// (-1) so it gets only the slots and starts left over (D16: own replacements first). Inputs held for priority
// demand stay out of reach (the same reservations buildCandidates uses). A bid that does not qualify is backed
// off by the caller's `refuse`.
async function buildCustomerCandidates(economyState, stockMap, dependencies, nowMs, workerIndex) {
  const orders = dependencies.customerOrders;
  const requirements = orders.requirements() || [];
  if (!requirements.length) return [];
  const getStockRow = dependencies.getStockRow.planningSnapshot?.() || dependencies.getStockRow;
  const allStations = dependencies.allStations || catalog.STATIONS;
  const byID = new Map(allStations.map(station => [Number(station.stationID), station]));
  const reservations = buildPriorityInputReservations(dependencies.priorityRequirements, { economyState,
    stations: allStations,
    readQuantity: (station, typeID) => getStockRow(stockMap, station.stationID, typeID, station.corporationID)?.quantity });
  const result = [];
  for (const requirement of requirements) {
    const station = byID.get(Number(requirement.stationID)), good = catalog.getGood(requirement.typeID);
    let candidate = null;
    // b28 (diag): why a bid is refused, for the one '[BuildToOrder] refused' line.
    let reason = !station || !good ? "NO_STATION_OR_GOOD" : null;
    try {
      if (!reason && !workerIndex.hasWorker(station.stationID)) reason = "NO_WORKER";
      else if (!reason && !isCustomerEligible(station, good.typeID)) reason = "NOT_ELIGIBLE";
      if (!reason) {
        candidate = buildCandidate(economyState, stockMap, getStockRow, station, good, nowMs, {
          customerUnits: requirement.units,
          priorityInputReserveByTypeID: getPriorityInputReserveByTypeID(reservations, station.stationID, good.typeID),
        });
      }
    } catch (error) {
      failItem(economyState, "industry", { stationID: requirement.stationID, typeID: requirement.typeID }, error, nowMs,
        dependencies.reportFailure || dependencies.workBudget?.reportFailure);
    }
    if (!candidate || candidate.inventAhead || candidate.shelfSatisfied ||
        !orders.pays(requirement.price, orders.unitCost(candidate))) {
      const cost = candidate ? orders.unitCost(candidate) : undefined;
      orders.refuse(requirement.orderID, { requirement, unitCost: cost, reason: reason || (!candidate ? "NO_CANDIDATE"
        : candidate.inventAhead ? "INVENT_AHEAD" : candidate.shelfSatisfied ? "SHELF_SATISFIED" : "BELOW_COST") });
      continue;
    }
    candidate.customer = requirement;
    candidate.score = -1;
    result.push(candidate);
  }
  return result;
}

function listBlueprints(economyState, stationID, blueprintTypeID, corporationID = 0) {
  ensureIndustryState(economyState);
  const employer = require(path.join(__dirname, "../../../services/corporation/empireEmployers")).getEmployer(corporationID);
  return Object.values(economyState.industryBlueprints).filter((blueprint) => (
    (employer ? Number(blueprint.factionID) === employer.factionID : Number(blueprint.stationID) === Number(stationID)) &&
    Number(blueprint.blueprintTypeID) === Number(blueprintTypeID)
  ));
}

function createBlueprintAsset(economyState, details, nowMs) {
  ensureIndustryState(economyState);
  const number = economyState.nextIndustryBlueprintNumber++;
  const blueprintAssetID = `LEB-${String(number).padStart(9, "0")}`;
  const blueprint = {
    factionID: require(path.join(__dirname, "../../../services/corporation/empireEmployers")).getEmployer(details.corporationID)?.factionID || 0,
    blueprintAssetID,
    corporationID: toPositiveInt(details.corporationID, 0),
    stationID: toPositiveInt(details.stationID, 0),
    systemID: toPositiveInt(details.systemID, 0),
    blueprintTypeID: toPositiveInt(details.blueprintTypeID, 0),
    blueprintName: String(details.blueprintName || "Blueprint"),
    // Set only on an adopted original: the real, corporation-owned blueprint
    // item this asset is a handle on. Zero means the economy invented it.
    blueprintItemID: toPositiveInt(details.blueprintItemID, 0),
    productTypeID: toPositiveInt(details.productTypeID, 0),
    productTypeName: String(details.productTypeName || "Product"),
    original: details.original === true,
    materialEfficiency: Math.max(0, Math.min(10, Math.trunc(Number(details.materialEfficiency) || 0))),
    timeEfficiency: Math.max(0, Math.min(20, Math.trunc(Number(details.timeEfficiency) || 0))),
    runsRemaining: details.original === true
      ? null
      : Math.max(1, toPositiveInt(details.runsRemaining, 1)),
    inUseByJobID: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  economyState.industryBlueprints[blueprintAssetID] = blueprint;
  return blueprint;
}

// An adopted original is corporation-wide rather than station-local, so the 33
// stations a corporation may build Ventures at all reach the same handle on the
// same real blueprint. One handle is what makes the lock mean anything: two of
// those stations cannot cut a copy from one blueprint at the same time.
function findAdoptedOriginal(economyState, blueprintItemID) {
  ensureIndustryState(economyState);
  const wanted = toPositiveInt(blueprintItemID, 0);
  if (wanted <= 0) return null;
  return Object.values(economyState.industryBlueprints).find((blueprint) => (
    blueprint.original === true &&
    toPositiveInt(blueprint.blueprintItemID, 0) === wanted
  )) || null;
}

// The real blueprint items this economy has adopted, for the boot sweep that
// frees originals still marked installed by jobs that did not survive.
function listAdoptedOriginalItemIDs(economyState) {
  ensureIndustryState(economyState);
  return Object.values(economyState.industryBlueprints)
    .map((blueprint) => toPositiveInt(blueprint.blueprintItemID, 0))
    .filter((itemID) => itemID > 0);
}

// Adopts the corporation's real original when it holds one, and only invents an
// original when it does not. The invented path is still the common one -- the
// authority describes 13 of the 168 corporations that own producing stations --
// but where a real blueprint exists it is now the thing the economy works from.
function adoptCorporationOriginal(economyState, candidate, nowMs) {
  const corporationID = getStationCorporationID(candidate.station);
  const real = blueprintHoldings.findOriginal(
    corporationID,
    candidate.recipe.blueprintTypeID,
    candidate.good.typeID,
  );
  if (!real) return null;
  const serviceable = blueprintHoldings.raiseToServiceableFloor(real);
  const existing = findAdoptedOriginal(economyState, serviceable.itemID);
  if (existing) {
    // The real state is the authority on efficiency: research finished by the
    // industry service, or by a player who owns roles in the corporation,
    // shows up here without the economy being told.
    existing.materialEfficiency = serviceable.materialEfficiency;
    existing.timeEfficiency = serviceable.timeEfficiency;
    existing.updatedAtMs = nowMs;
    return existing;
  }
  const adopted = createBlueprintAsset(economyState, {
    corporationID,
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    blueprintTypeID: candidate.recipe.blueprintTypeID,
    blueprintName: candidate.recipe.blueprintName,
    blueprintItemID: serviceable.itemID,
    productTypeID: candidate.good.typeID,
    productTypeName: candidate.good.name,
    original: true,
    materialEfficiency: serviceable.materialEfficiency,
    timeEfficiency: serviceable.timeEfficiency,
  }, nowMs);
  // A real blueprint the process died holding still reads as installed. Its own
  // economy job is gone, so nothing will ever release it; adoption is the point
  // where that is knowable and cheap to fix.
  if (serviceable.jobID > 0 && blueprintHoldings.isLivingEconomyLockToken(serviceable.jobID)) {
    blueprintHoldings.release(serviceable.itemID, null);
  }
  blueprintHoldings.noteAdoption();
  economyState.metrics.industryBlueprintOriginalsAdopted =
    toFiniteNumber(economyState.metrics.industryBlueprintOriginalsAdopted, 0) + 1;
  return adopted;
}

function ensureBlueprintOriginal(economyState, candidate, nowMs) {
  const adopted = adoptCorporationOriginal(economyState, candidate, nowMs);
  if (adopted) return adopted;
  const existing = listBlueprints(
    economyState,
    candidate.station.stationID,
    candidate.recipe.blueprintTypeID,
    getStationCorporationID(candidate.station),
  ).find((blueprint) => blueprint.original === true);
  if (existing) return existing;
  if (candidate.station.factionResourceAccess && candidate.factionT1Authority !== true &&
      (Number(candidate.inventionFor) > 0 || blueprintAuthority.isClaimedProduct(candidate.good.typeID))) return null;
  const original = createBlueprintAsset(economyState, {
    corporationID: getStationCorporationID(candidate.station),
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    blueprintTypeID: candidate.recipe.blueprintTypeID,
    blueprintName: candidate.recipe.blueprintName,
    productTypeID: candidate.good.typeID,
    productTypeName: candidate.good.name,
    original: true,
    // Established NPC corporations begin with a serviceable library, then their
    // researchers finish the long grind instead of conjuring perfect blueprints.
    materialEfficiency: 6,
    timeEfficiency: 10,
  }, nowMs);
  economyState.metrics.industryBlueprintOriginalsAcquired =
    toFiniteNumber(economyState.metrics.industryBlueprintOriginalsAcquired, 0) + 1;
  return original;
}

function findUsableCopy(economyState, candidate) {
  return listBlueprints(
    economyState,
    candidate.station.stationID,
    candidate.recipe.blueprintTypeID,
    getStationCorporationID(candidate.station),
  ).filter((blueprint) => (
    blueprint.original !== true &&
    !String(blueprint.inUseByJobID || "").trim() &&
    toPositiveInt(blueprint.runsRemaining, 0) >= candidate.runs
  )).sort((left, right) => (
    toPositiveInt(left.runsRemaining, 0) - toPositiveInt(right.runsRemaining, 0) ||
    String(left.blueprintAssetID).localeCompare(String(right.blueprintAssetID))
  ))[0] || null;
}

function hasActiveBlueprintJob(economyState, blueprintAssetID) {
  ensureCompletionSchedule(economyState);
  return activeBlueprintAssetIDs.has(String(blueprintAssetID || "").trim());
}

function materialQuantityForBlueprint(material, runs, materialEfficiency) {
  return Math.max(
    runs,
    Math.ceil(material.quantityPerRun * runs * (1 - (Math.max(0, materialEfficiency) / 100))),
  );
}

function buildManufacturingInputs(candidate, blueprint, stockMap, getStockRow) {
  return candidate.recipe.materials.map((material) => {
    const quantity = materialQuantityForBlueprint(
      material,
      candidate.runs,
      toFiniteNumber(blueprint.materialEfficiency, 0),
    );
    const row = getStockRow(stockMap, candidate.station.stationID, material.typeID);
    const materialGood = catalog.getGood(material.typeID);
    const available = toPositiveInt(row && row.quantity, 0);
    const plannedInput = Array.isArray(candidate.inputs)
      ? candidate.inputs.find(
          (entry) => Number(entry.typeID) === Number(material.typeID),
        )
      : null;
    const reservedForPriorityDemand = Math.min(
      available,
      toPositiveInt(
        plannedInput && plannedInput.reservedForPriorityDemand,
        0,
      ),
    );
    const unitValue = Math.max(
      0.01,
      toFiniteNumber(row && row.price, materialGood && materialGood.priceAnchor || 0.01),
    );
    return {
      typeID: material.typeID,
      typeName: material.typeName,
      quantity,
      unitValue,
      valueISK: roundMoney(quantity * unitValue),
      available,
      reservedForPriorityDemand,
      availableForCandidate: Math.max(0, available - reservedForPriorityDemand),
    };
  });
}

function makeIndustryJobID(economyState) {
  ensureIndustryState(economyState);
  let number = reconcileIndustryJobCounter(economyState);
  let jobID = `LEI-${String(number).padStart(8, "0")}`;
  while (Object.prototype.hasOwnProperty.call(economyState.industryJobs, jobID)) {
    number += 1;
    jobID = `LEI-${String(number).padStart(8, "0")}`;
  }
  economyState.nextIndustryJobNumber = number + 1;
  industryJobCounterFloors.set(economyState, number + 1);
  return jobID;
}

function makeIndustryAdjustmentID(economyState, job, phase, typeID) {
  const sourceEpochMs = toPositiveInt(economyState && economyState.createdAtMs, 0);
  if (
    toPositiveInt(job && job.adjustmentNamespaceVersion, 1) <
      INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION
  ) {
    return makeAdjustmentID(
      "living-industry",
      sourceEpochMs,
      job.jobID,
      job.stationID,
      phase,
      typeID,
    );
  }
  const jobCreatedAtMs = toPositiveInt(
    job && job.createdAtMs,
    Math.max(1, sourceEpochMs),
  );
  return makeAdjustmentID(
    "living-industry-v2",
    sourceEpochMs,
    jobCreatedAtMs,
    job.jobID,
    job.stationID,
    job.productTypeID,
    phase,
    typeID,
  );
}

// IND-S1 root cause: a faction job's collision is the pool's Error("FACTION_TOKEN_COLLISION"), not the daemon sentence.
function isAdjustmentCollision(result) {
  return isIdentityCollision(result) || refineryIdentity.isFactionCollision(result);
}

function promoteLegacyAdjustmentNamespace(economyState, job, result, nowMs) {
  if (!isAdjustmentCollision(result)) return false;
  return promoteLegacyNamespace(job, nowMs, {
    to: INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION,
    metrics: economyState.metrics,
    metric: "industryAdjustmentNamespaceMigrations",
  });
}

function quarantineAdjustmentConflict(economyState, job, result, nowMs) {
  if (!isAdjustmentCollision(result)) return false;
  if (String(job && job.status) === "adjustment_conflict") return true;
  industryHistory.failed(economyState, job, nowMs);
  unindexActiveJob(job);
  reservingJobIDs.delete(job.jobID);
  quarantineConflict(job, nowMs, {
    lastError: identityErrorMessage(result) ||
      "industry-adjustment-identity-conflict",
    metrics: economyState.metrics,
    metric: "industryAdjustmentConflictsQuarantined",
  });
  job.updatedAtMs = nowMs;
  delete job.nextCompletionAttemptAtMs;
  releaseBlueprint(economyState, job, nowMs);
  return true;
}

function handleAdjustmentIdentityCollision(
  economyState,
  job,
  result,
  nowMs,
  attemptedAdjustmentID = "",
) {
  if (!isAdjustmentCollision(result)) return null;
  const attemptedV2 = String(attemptedAdjustmentID).startsWith(
    "living-industry-v2:",
  );
  if (!attemptedV2) {
    promoteLegacyAdjustmentNamespace(economyState, job, result, nowMs);
    return "promoted";
  }
  quarantineAdjustmentConflict(economyState, job, result, nowMs);
  return "quarantined";
}

function createBlueprintJob(economyState, candidate, original, activity, pilot, nowMs) {
  ensureCompletionSchedule(economyState, nowMs);
  const jobID = makeIndustryJobID(economyState);
  const recipe = candidate.recipe;
  let durationSeconds = 1;
  let targetLevel = 0;
  let copyRuns = 0;
  if (activity === ACTIVITY.RESEARCH_MATERIAL) {
    targetLevel = BLUEPRINT_TARGET_ME;
    const levels = Math.max(1, targetLevel - toFiniteNumber(original.materialEfficiency, 0));
    durationSeconds = recipe.materialResearchTimeSeconds * levels;
  } else if (activity === ACTIVITY.RESEARCH_TIME) {
    targetLevel = BLUEPRINT_TARGET_TE;
    const steps = Math.max(1, Math.ceil((targetLevel - toFiniteNumber(original.timeEfficiency, 0)) / 2));
    durationSeconds = recipe.timeResearchTimeSeconds * steps;
  } else {
    copyRuns = Math.max(1, Math.min(recipe.maxProductionLimit, candidate.runs));
    // SDE copying.time is per licensed run; the run limit only caps copy size.
    durationSeconds = recipe.copyingTimeSeconds * copyRuns;
  }
  // War-economy mobilization: science for demand-driven (replacement/campaign)
  // products runs on the war clock — foundation-bridge research/copy times
  // otherwise serialize hull lines for days. Normal blueprint upkeep keeps
  // peacetime pacing.
  const scienceWarScale = candidate.demandDriven === true
    ? mobilization.getWarTimeScale()
    : 1;
  durationSeconds = Math.max(1, Math.round(
    durationSeconds * workforce.scienceTimeMultiplier(pilot, activity) *
    getTimeScale() * scienceWarScale,
  ));
  const job = {
    jobID,
    status: Number(candidate.inventionFor) > 0 ? "reserving" : "running",
    activity,
    activityGroup: "science",
    pilotID: pilot.pilotID,
    pilotName: pilot.name,
    ...(manufacturerIdentity.getIdentityID(pilot)
      ? {
          manufacturerIdentityID: manufacturerIdentity.getIdentityID(pilot),
          authoritativeManufacturerID: manufacturerIdentity.getIdentityID(pilot),
        }
      : {}),
    corporationID: getStationCorporationID(candidate.station),
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    blueprintAssetID: original.blueprintAssetID,
    blueprintTypeID: recipe.blueprintTypeID,
    blueprintName: recipe.blueprintName,
    productTypeID: candidate.good.typeID,
    productTypeName: candidate.good.name,
    targetLevel,
    copyRuns,
    ...(Number(candidate.inventionFor) > 0 ? { inventionFor: candidate.inventionFor, copyInstallationRequired: true } : {}),
    runs: copyRuns,
    durationSeconds,
    adjustmentNamespaceVersion: INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION,
    createdAtMs: nowMs,
    startedAtMs: Number(candidate.inventionFor) > 0 ? 0 : nowMs,
    endsAtMs: Number(candidate.inventionFor) > 0 ? 0 : nowMs + (durationSeconds * 1_000),
    updatedAtMs: nowMs,
  };
  // An adopted original is a real item, and marking it installed is what lets
  // the blueprint be *seen* in use -- the client's own blueprint window reports
  // the same record. The lock can be refused (a player installed a real job
  // against the corporation's blueprint first), and a refusal has to unwind the
  // job rather than run a second job against a blueprint already working.
  const blueprintItemID = toPositiveInt(original.blueprintItemID, 0);
  if (blueprintItemID > 0 && !blueprintHoldings.lock(blueprintItemID, jobID)) {
    economyState.metrics.industryBlueprintOriginalLockRefusals =
      toFiniteNumber(economyState.metrics.industryBlueprintOriginalLockRefusals, 0) + 1;
    return null;
  }
  economyState.industryJobs[jobID] = job;
  industryHistory.allocated(economyState, jobID, nowMs);
  indexActiveJob(job);
  scheduleCompletion(job, nowMs);
  original.inUseByJobID = jobID;
  original.updatedAtMs = nowMs;
  pilot.lastAssignedAtMs = nowMs;
  if (job.status === "running") {
    economyState.metrics.industryJobsInstalled += 1;
    economyState.metrics.industryBlueprintSecondsScheduled += durationSeconds;
  }
  return job;
}

function createManufacturingJob(economyState, candidate, blueprint, pilot, stockMap, getStockRow, nowMs) {
  ensureCompletionSchedule(economyState, nowMs);
  const inputs = buildManufacturingInputs(candidate, blueprint, stockMap, getStockRow);
  if (inputs.some((entry) => entry.availableForCandidate < entry.quantity)) return null;
  const jobID = makeIndustryJobID(economyState);
  const timeEfficiencyMultiplier = 1 - (Math.max(0, toFiniteNumber(blueprint.timeEfficiency, 0)) / 100);
  // War-economy mobilization: demand-driven jobs (replacement/campaign
  // production) run on the war clock; normal stock-driven production keeps
  // peacetime pacing so surging war output cannot flood civilian markets.
  const manufacturingWarScale = candidate.demandDriven === true
    ? mobilization.getWarTimeScale()
    : 1;
  const durationSeconds = Math.max(1, Math.round(
    candidate.recipe.timePerRunSeconds * candidate.runs * timeEfficiencyMultiplier *
    workforce.manufacturingTimeMultiplier(pilot) * getTimeScale() * manufacturingWarScale,
  ));
  const job = {
    jobID,
    status: "reserving",
    activity: ACTIVITY.MANUFACTURING,
    activityGroup: "manufacturing",
    pilotID: pilot.pilotID,
    pilotName: pilot.name,
    ...(manufacturerIdentity.getIdentityID(pilot)
      ? {
          manufacturerIdentityID: manufacturerIdentity.getIdentityID(pilot),
          authoritativeManufacturerID: manufacturerIdentity.getIdentityID(pilot),
        }
      : {}),
    corporationID: getStationCorporationID(candidate.station),
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    blueprintAssetID: blueprint.blueprintAssetID,
    blueprintTypeID: candidate.recipe.blueprintTypeID,
    blueprintName: candidate.recipe.blueprintName,
    blueprintMaterialEfficiency: blueprint.materialEfficiency,
    blueprintTimeEfficiency: blueprint.timeEfficiency,
    productTypeID: candidate.good.typeID,
    productTypeName: candidate.good.name,
    productQuantity: candidate.outputQuantity,
    productQuantityPerRun: candidate.recipe.productQuantityPerRun,
    runs: candidate.runs,
    timePerRunSeconds: candidate.recipe.timePerRunSeconds,
    durationSeconds,
    inputs: inputs.map((entry) => ({
      typeID: entry.typeID,
      typeName: entry.typeName,
      quantity: entry.quantity,
      unitValue: entry.unitValue,
      valueISK: entry.valueISK,
    })),
    reservedInputTypeIDs: [],
    inputValueISK: roundMoney(inputs.reduce((sum, entry) => sum + entry.valueISK, 0)),
    outputValueISK: roundMoney(candidate.outputQuantity * candidate.good.priceAnchor),
    adjustmentNamespaceVersion: INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  economyState.industryJobs[jobID] = job;
  industryHistory.allocated(economyState, jobID, nowMs);
  indexActiveJob(job);
  economyState.productionClocks[stockKey(job.stationID, job.productTypeID)] = nowMs;
  blueprint.inUseByJobID = jobID;
  blueprint.updatedAtMs = nowMs;
  pilot.lastAssignedAtMs = nowMs;
  return job;
}

function bumpMetric(economyState, name, amount = 1) {
  economyState.metrics[name] = toPositiveInt(economyState.metrics[name], 0) + amount;
}

// Owner decision, 4 Oct 2026: a T2 attempt needs an idle T1 copy, and a
// faction without one first copies its T1 original here. This is the economy's
// ordinary copying job with the native station installation fee, so the next
// attempt finds the copy faction-wide. Returns the copying job, or null when
// the original is missing or already working.
async function startInventionSourceCopy(economyState, candidate, recipe, pilot, dependencies, nowMs) {
  const copying = exoticIndustry.sourceCopyCandidate(candidate, recipe,
    catalog.getGood(recipe.sourceProductTypeID)?.name,
    require("./livingExoticMaterials").t1Access.permits(economyState, candidate.station.corporationID, recipe));
  const original = copying && ensureBlueprintOriginal(economyState, copying, nowMs);
  if (!original) {
    bumpMetric(economyState, "industryInventionWaitingForT1Original");
    return null;
  }
  if (String(original.inUseByJobID || "").trim() ||
      hasActiveBlueprintJob(economyState, original.blueprintAssetID)) {
    bumpMetric(economyState, "industryInventionWaitingForT1Copy");
    return null;
  }
  const job = createBlueprintJob(economyState, copying, original, ACTIVITY.COPYING, pilot, nowMs);
  if (!job) return null;
  await reserveInputs(economyState, job, new Map(), dependencies, nowMs);
  // The waiting T2 line rests for one install interval instead of spending an
  // install attempt every pulse while its T1 copy is cut.
  economyState.productionClocks[stockKey(candidate.station.stationID, candidate.good.typeID)] = nowMs;
  bumpMetric(economyState, "industryInventionT1CopyJobsStarted");
  // industry_job_started is announced by reserveInputs, the one place this job goes running (now or on a later
  // pulse once its installation fee is paid).
  return job;
}

// #261 X3/X7: a finite-copy line without a copy invents one at this factory.
// The attempt consumes local datacores (and a chosen decryptor) through the
// ordinary input reservation; nothing is hauled or granted here. Its success
// is decided at completion, from the job's own frozen chance. A T2 attempt
// also spends one run of a faction T1 copy, or installs the copying job that
// makes one (the returned job is then that copying job).
async function startInvention(economyState, candidate, stockMap, dependencies, nowMs, blueprintLookup = null, activity = null) {
  const pilot = workforce.choosePilot(economyState, candidate.station.stationID, "science");
  if (!pilot) return null;
  const available = (typeID) => toPositiveInt(dependencies.getStockRow(
    stockMap, candidate.station.stationID, typeID, candidate.station.corporationID,
  )?.quantity, 0);
  const plan = exoticIndustry.planInvention({ candidate, pilot, available });
  let sourceCopy = null;
  if (plan.recipe?.supported === true && plan.recipe.requiresSourceCopy === true) {
    sourceCopy = exoticIndustry.pickSourceCopy(economyState.industryBlueprints,
      getStationCorporationID(candidate.station), plan.recipe.sourceBlueprintTypeID, blueprintLookup);
    if (!sourceCopy) {
      if (activity === ACTIVITY.INVENTION) return null;
      return startInventionSourceCopy(economyState, candidate, plan.recipe, pilot, dependencies, nowMs);
    }
  }
  if (activity === ACTIVITY.COPYING) return null;
  if (!plan.ok) {
    bumpMetric(economyState, "industryInventionDeferred");
    return null;
  }
  const warScale = candidate.demandDriven === true ? mobilization.getWarTimeScale() : 1;
  const durationSeconds = Math.max(1, Math.round(plan.recipe.seconds *
    workforce.scienceTimeMultiplier(pilot, ACTIVITY.INVENTION) * getTimeScale() * warScale));
  const job = exoticIndustry.buildInventionJob({
    jobID: makeIndustryJobID(economyState), candidate, plan, pilot,
    corporationID: getStationCorporationID(candidate.station), durationSeconds, nowMs,
    valueOf: (typeID) => catalog.getGood(typeID)?.priceAnchor, sourceCopy,
  });
  if (sourceCopy) {
    sourceCopy.inUseByJobID = job.jobID;
    sourceCopy.updatedAtMs = nowMs;
  }
  const identityID = manufacturerIdentity.getIdentityID(pilot);
  if (identityID) {
    job.manufacturerIdentityID = identityID;
    job.authoritativeManufacturerID = identityID;
  }
  job.adjustmentNamespaceVersion = INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION;
  economyState.industryJobs[job.jobID] = job;
  industryHistory.allocated(economyState, job.jobID, nowMs);
  indexActiveJob(job);
  economyState.productionClocks[stockKey(job.stationID, job.productTypeID)] = nowMs;
  pilot.lastAssignedAtMs = nowMs;
  bumpMetric(economyState, "industryInventionJobsStarted");
  await reserveInputs(economyState, job, stockMap, dependencies, nowMs);
  return job;
}

// The outcome is a pure function of the job, so a replayed completion after a
// restart reaches the same answer. A success creates exactly one finite copy.
function completeInventionJob(economyState, job, dependencies, nowMs) {
  if (nowMs < toFiniteNumber(job.endsAtMs, 0)) return false;
  const outcome = exoticIndustry.completeInvention(job);
  if (outcome.succeeded && !job.inventedBlueprintAssetID) {
    const copy = createBlueprintAsset(economyState, {
      corporationID: job.corporationID,
      stationID: job.stationID,
      systemID: job.systemID,
      blueprintTypeID: job.blueprintTypeID,
      blueprintName: job.blueprintName,
      productTypeID: job.productTypeID,
      productTypeName: job.productTypeName,
      original: false,
      materialEfficiency: outcome.copy.materialEfficiency,
      timeEfficiency: outcome.copy.timeEfficiency,
      runsRemaining: outcome.copy.runs,
    }, nowMs);
    job.inventedBlueprintAssetID = copy.blueprintAssetID;
    bumpMetric(economyState, "industryInventionCopyRunsCreated", outcome.copy.runs);
  }
  job.inventionSucceeded = outcome.succeeded;
  // Frees the T1 copy whose run this attempt spent; an exhausted copy is gone.
  releaseBlueprint(economyState, job, nowMs);
  industryHistory.completed(economyState, job, nowMs, dependencies.historyMutations);
  unindexActiveJob(job);
  job.status = "completed";
  job.completedAtMs = nowMs;
  job.updatedAtMs = nowMs;
  job.lastError = null;
  delete job.nextCompletionAttemptAtMs;
  economyState.metrics.industryJobsCompleted += 1;
  bumpMetric(economyState, outcome.succeeded ? "industryInventionSucceeded" : "industryInventionFailed");
  if (typeof dependencies.addEvent === "function") {
    dependencies.addEvent("industry_job_completed", null, {
      industryJobID: job.jobID,
      activity: job.activity,
      pilotID: job.pilotID,
      pilotName: job.pilotName,
      corporationID: job.corporationID,
      stationID: job.stationID,
      productTypeID: job.productTypeID,
      inventionSucceeded: outcome.succeeded,
      blueprintAssetID: job.inventedBlueprintAssetID || null,
      copyRuns: outcome.succeeded ? outcome.copy.runs : 0,
    }, nowMs);
  }
  return true;
}

function createJob(economyState, candidate, nowMs) {
  ensureIndustryState(economyState);
  ensureCompletionSchedule(economyState, nowMs);
  const jobID = makeIndustryJobID(economyState);
  const corporationID = getStationCorporationID(candidate.station);
  const job = {
    jobID,
    status: "reserving",
    corporationID,
    stationID: candidate.station.stationID,
    systemID: candidate.station.systemID,
    blueprintTypeID: candidate.recipe.blueprintTypeID,
    blueprintName: candidate.recipe.blueprintName,
    productTypeID: candidate.good.typeID,
    productTypeName: candidate.good.name,
    productQuantity: candidate.outputQuantity,
    productQuantityPerRun: candidate.recipe.productQuantityPerRun,
    runs: candidate.runs,
    timePerRunSeconds: candidate.recipe.timePerRunSeconds,
    durationSeconds: candidate.durationSeconds,
    inputs: candidate.inputs.map((entry) => ({
      typeID: entry.typeID,
      typeName: entry.typeName,
      quantity: entry.quantity,
      unitValue: entry.unitValue,
      valueISK: entry.valueISK,
    })),
    reservedInputTypeIDs: [],
    inputValueISK: roundMoney(candidate.inputs.reduce((sum, entry) => sum + entry.valueISK, 0)),
    outputValueISK: roundMoney(candidate.outputQuantity * candidate.good.priceAnchor),
    adjustmentNamespaceVersion: INDUSTRY_ADJUSTMENT_NAMESPACE_VERSION,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  economyState.industryJobs[jobID] = job;
  industryHistory.allocated(economyState, jobID, nowMs);
  indexActiveJob(job);
  economyState.productionClocks[stockKey(job.stationID, job.productTypeID)] = nowMs;
  return job;
}

async function reserveInputs(economyState, job, stockMap, dependencies, nowMs) {
  ensureCompletionSchedule(economyState, nowMs);
  reservingJobIDs.add(job.jobID);
  if (job.copyInstallationRequired === true) {
    const payment = require("../../../_secondary/exoticMaterials/copyInstallation").createCopyInstallation({
      quote: dependencies.quoteCopyInstallationCost || (request => require("../../../services/industry/industryRuntimeState")
        .quoteCopyInstallationCost(request)),
      accountFor: dependencies.accountForCopyInstallation || (() => null),
      checkpoint: dependencies.checkpointCopyInstallation || (() => false),
      treasury: require("../../../_secondary/factionMarkets/treasury"),
    });
    if (!await payment.reserve(job, nowMs)) {
      job.status = "reserving";
      dependencies.idleRecorder?.noteJob(job, "JOB_PENDING");
      return false;
    }
    if (job.status === "running") { reservingJobIDs.delete(job.jobID); return true; }
    job.status = "running";
    job.startedAtMs = nowMs;
    job.endsAtMs = nowMs + job.durationSeconds * 1_000;
    job.updatedAtMs = nowMs;
    job.lastError = null;
    reservingJobIDs.delete(job.jobID);
    scheduleCompletion(job, nowMs);
    economyState.metrics.industryJobsInstalled += 1;
    economyState.metrics.industryBlueprintSecondsScheduled += job.durationSeconds;
    // A copy job reaches running here, now or on a later pulse once its fee is paid; announce it like every other
    // kind (it used to be announced only when it happened to start on its first pulse).
    if (typeof dependencies.addEvent === "function") {
      dependencies.addEvent("industry_job_started", null, {
        industryJobID: job.jobID, activity: job.activity, pilotID: job.pilotID, pilotName: job.pilotName,
        corporationID: job.corporationID, stationID: job.stationID, blueprintTypeID: job.blueprintTypeID,
        blueprintAssetID: job.blueprintAssetID, productTypeID: job.productTypeID, copyRuns: job.copyRuns || 0,
        targetLevel: 0, endsAtMs: job.endsAtMs,
      }, nowMs);
    }
    return true;
  }
  const station = catalog.getStation(job.stationID);
  const reserved = new Set(
    (Array.isArray(job.reservedInputTypeIDs) ? job.reservedInputTypeIDs : [])
      .map((value) => toPositiveInt(value, 0))
      .filter(Boolean),
  );
  const pendingInputs = [];
  for (const input of job.inputs) {
    if (reserved.has(input.typeID)) continue;
    const good = catalog.getGood(input.typeID);
    const row = dependencies.getStockRow(stockMap, job.stationID, input.typeID, job.corporationID);
    const committed = dependencies.getCommittedQuantity?.(makeIndustryAdjustmentID(economyState, job, "input", input.typeID),
      job.corporationID, input.typeID) || 0;
    if (!station || !good || Math.max(committed, toPositiveInt(row && row.quantity, 0)) < input.quantity) {
      job.status = "reserving";
      dependencies.idleRecorder?.noteJob(job, "NO_INPUTS_AT_WORKPLACE");
      job.lastError = `waiting-for-${input.typeID}`;
      job.updatedAtMs = nowMs;
      return false;
    }
    pendingInputs.push({
      input,
      adjustment: {
        adjustmentID: makeIndustryAdjustmentID(
          economyState,
          job,
          "input",
          input.typeID,
        ),
        station,
        good,
        deltaQuantity: -input.quantity,
        reason: `NPC industry input reservation ${job.jobID}`,
        corporationID: job.corporationID,
        sourceRecords: [{ collection: "industryJobs", id: job.jobID },
          { collection: "industryBlueprints", id: job.blueprintAssetID }, { collection: "industryPilots", id: job.pilotID }],
        stockMap,
      },
    });
  }
  if (pendingInputs.length > 0) {
    const results = await settleBatch(pendingInputs.map(entry => entry.adjustment),
      adjustStocksOf(dependencies, "livingEconomyIndustry"),
      (_entry, error) => failItem(economyState, "industry", job, error, nowMs, dependencies.reportFailure),
      dependencies.workBudget);
    let firstFailure = null;
    for (let index = 0; index < pendingInputs.length; index += 1) {
      const { input } = pendingInputs[index];
      const result = results[index];
      if (!result || !result.success) {
        handleAdjustmentIdentityCollision(
          economyState,
          job,
          result,
          nowMs,
          pendingInputs[index].adjustment.adjustmentID,
        );
        firstFailure = firstFailure || result || {
          error: new Error("input-adjustment-failed"),
        };
        continue;
      }
      reserved.add(input.typeID);
      economyState.metrics.industryInputUnitsConsumed += input.quantity;
      economyState.metrics.industryInputValueISK = roundMoney(
        economyState.metrics.industryInputValueISK + input.valueISK,
      );
    }
    job.reservedInputTypeIDs = [...reserved];
    if (firstFailure) {
      if (String(job.status) !== "adjustment_conflict") {
        job.status = "reserving";
      }
      dependencies.idleRecorder?.noteJob(job, "JOB_PENDING");
      job.lastError = firstFailure.error && firstFailure.error.message ||
        "input-adjustment-failed";
      job.updatedAtMs = nowMs;
      return false;
    }
  }
  if (job.blueprintAssetID && job.blueprintRunsCommitted !== true) {
    const blueprint = economyState.industryBlueprints[job.blueprintAssetID];
    if (
      !blueprint || blueprint.original === true ||
      toPositiveInt(blueprint.runsRemaining, 0) < toPositiveInt(job.runs, 0)
    ) {
      job.status = "reserving";
      dependencies.idleRecorder?.noteJob(job, "AWAITING_BLUEPRINT");
      job.lastError = "finite-blueprint-copy-runs-unavailable";
      job.updatedAtMs = nowMs;
      return false;
    }
    blueprint.runsRemaining -= job.runs;
    blueprint.updatedAtMs = nowMs;
    job.blueprintRunsCommitted = true;
    economyState.metrics.industryBlueprintCopyRunsConsumed =
      toFiniteNumber(economyState.metrics.industryBlueprintCopyRunsConsumed, 0) + job.runs;
  }
  job.status = "running";
  reservingJobIDs.delete(job.jobID);
  job.startedAtMs = nowMs;
  job.endsAtMs = nowMs + (job.durationSeconds * 1_000);
  job.updatedAtMs = nowMs;
  job.lastError = null;
  delete job.nextCompletionAttemptAtMs;
  scheduleCompletion(job, nowMs);
  economyState.metrics.industryJobsInstalled += 1;
  economyState.metrics.industryBlueprintSecondsScheduled += job.durationSeconds;
  if (typeof dependencies.addEvent === "function") {
    dependencies.addEvent("industry_job_started", null, {
      industryJobID: job.jobID,
      corporationID: job.corporationID,
      stationID: job.stationID,
      blueprintTypeID: job.blueprintTypeID,
      blueprintAssetID: job.blueprintAssetID || null,
      pilotID: job.pilotID || null,
      pilotName: job.pilotName || null,
      activity: job.activity || ACTIVITY.MANUFACTURING,
      productTypeID: job.productTypeID,
      quantity: job.productQuantity,
      runs: job.runs,
      endsAtMs: job.endsAtMs,
      inputValueISK: job.inputValueISK,
      outputValueISK: job.outputValueISK,
    }, nowMs);
  }
  return true;
}

function releaseBlueprint(economyState, job, nowMs) {
  const blueprint = economyState.industryBlueprints &&
    economyState.industryBlueprints[job.blueprintAssetID];
  if (!blueprint) return;
  if (String(blueprint.inUseByJobID || "") === String(job.jobID)) {
    blueprint.inUseByJobID = null;
    blueprint.updatedAtMs = nowMs;
    const blueprintItemID = toPositiveInt(blueprint.blueprintItemID, 0);
    if (blueprintItemID > 0) {
      blueprintHoldings.release(blueprintItemID, job.jobID);
    }
  }
  if (blueprint.original !== true && toPositiveInt(blueprint.runsRemaining, 0) <= 0) {
    delete economyState.industryBlueprints[blueprint.blueprintAssetID];
  }
}

function completeBlueprintJob(economyState, job, dependencies, nowMs) {
  if (nowMs < toFiniteNumber(job.endsAtMs, 0)) return false;
  const original = economyState.industryBlueprints &&
    economyState.industryBlueprints[job.blueprintAssetID];
  if (!original || original.original !== true) {
    industryHistory.failed(economyState, job, nowMs);
    unindexActiveJob(job);
    job.status = "failed";
    job.lastError = "blueprint-original-missing";
    job.completedAtMs = nowMs;
    job.updatedAtMs = nowMs;
    return false;
  }
  if (job.activity === ACTIVITY.RESEARCH_MATERIAL) {
    original.materialEfficiency = Math.max(
      toFiniteNumber(original.materialEfficiency, 0),
      Math.min(10, toPositiveInt(job.targetLevel, BLUEPRINT_TARGET_ME)),
    );
    economyState.metrics.industryMaterialResearchJobsCompleted =
      toFiniteNumber(economyState.metrics.industryMaterialResearchJobsCompleted, 0) + 1;
  } else if (job.activity === ACTIVITY.RESEARCH_TIME) {
    original.timeEfficiency = Math.max(
      toFiniteNumber(original.timeEfficiency, 0),
      Math.min(20, toPositiveInt(job.targetLevel, BLUEPRINT_TARGET_TE)),
    );
    economyState.metrics.industryTimeResearchJobsCompleted =
      toFiniteNumber(economyState.metrics.industryTimeResearchJobsCompleted, 0) + 1;
  }
  // Research an adopted original earns belongs on the item, not just on the
  // economy's handle. This is what makes an NPC corporation's blueprint library
  // improve over the life of the world where the client can read it.
  if (
    toPositiveInt(original.blueprintItemID, 0) > 0 &&
    (job.activity === ACTIVITY.RESEARCH_MATERIAL || job.activity === ACTIVITY.RESEARCH_TIME)
  ) {
    blueprintHoldings.applyResearch(original.blueprintItemID, {
      materialEfficiency: original.materialEfficiency,
      timeEfficiency: original.timeEfficiency,
    });
  }
  if (job.activity === ACTIVITY.COPYING) {
    // The copy belongs where the job ran, not where the original sits. For an
    // invented original the two are the same station; for an adopted one the
    // original is corporation-wide and this is what lets every station the
    // corporation produces at get its own copies to work from.
    const copy = createBlueprintAsset(economyState, {
      corporationID: toPositiveInt(job.corporationID, original.corporationID),
      stationID: toPositiveInt(job.stationID, original.stationID),
      systemID: toPositiveInt(job.systemID, original.systemID),
      blueprintTypeID: original.blueprintTypeID,
      blueprintName: original.blueprintName,
      productTypeID: original.productTypeID,
      productTypeName: original.productTypeName,
      original: false,
      materialEfficiency: original.materialEfficiency,
      timeEfficiency: original.timeEfficiency,
      runsRemaining: Math.max(1, toPositiveInt(job.copyRuns, 1)),
    }, nowMs);
    job.copiedBlueprintAssetID = copy.blueprintAssetID;
    economyState.metrics.industryBlueprintCopiesCreated =
      toFiniteNumber(economyState.metrics.industryBlueprintCopiesCreated, 0) + 1;
    economyState.metrics.industryBlueprintCopyRunsCreated =
      toFiniteNumber(economyState.metrics.industryBlueprintCopyRunsCreated, 0) +
      Math.max(1, toPositiveInt(job.copyRuns, 1));
  }
  releaseBlueprint(economyState, job, nowMs);
  industryHistory.completed(economyState, job, nowMs, dependencies.historyMutations);
  unindexActiveJob(job);
  job.status = "completed";
  job.completedAtMs = nowMs;
  job.updatedAtMs = nowMs;
  job.lastError = null;
  delete job.nextCompletionAttemptAtMs;
  economyState.metrics.industryJobsCompleted += 1;
  if (typeof dependencies.addEvent === "function") {
    dependencies.addEvent("industry_job_completed", null, {
      industryJobID: job.jobID,
      activity: job.activity,
      pilotID: job.pilotID,
      pilotName: job.pilotName,
      corporationID: job.corporationID,
      stationID: job.stationID,
      blueprintTypeID: job.blueprintTypeID,
      blueprintAssetID: job.blueprintAssetID,
      productTypeID: job.productTypeID,
      copyRuns: job.copyRuns || 0,
      targetLevel: job.targetLevel || 0,
    }, nowMs);
  }
  return true;
}

function isBlueprintJob(job) {
  return Boolean(
    job && job.activity &&
    [ACTIVITY.COPYING, ACTIVITY.RESEARCH_MATERIAL, ACTIVITY.RESEARCH_TIME]
      .includes(String(job.activity)),
  );
}

// IND-S2 (1.0.1): a job whose station or product left the catalog can never deliver. It is closed ONCE as
// failed, its slot is freed and the blueprint is released. Its inputs were consumed when it started and stay
// written off, the same as the other failed-job paths (blueprint-original-missing, adjustment conflict):
// no ISK or stock is invented.
function closeJobWithMissingDefinition(economyState, job, nowMs, reportFailure) {
  industryHistory.failed(economyState, job, nowMs);
  unindexActiveJob(job);
  job.status = "failed";
  job.completedAtMs = nowMs;
  job.updatedAtMs = nowMs;
  delete job.nextCompletionAttemptAtMs;
  releaseBlueprint(economyState, job, nowMs);
  failItem(economyState, "industry", job, new Error(
    `INDUSTRY_JOB_CLOSED_DEFINITION_MISSING: job ${job.jobID} closed; station ${job.stationID} or product ` +
    `${job.productTypeID} is no longer in the catalog (inputs stay written off).`), nowMs, reportFailure);
  job.lastError = "industry-output-definition-missing";
}

function prepareManufacturingCompletion(economyState, job, stockMap, nowMs, reportFailure) {
  job.status = "output_pending";
  const station = catalog.getStation(job.stationID);
  const good = catalog.getGood(job.productTypeID);
  if (!station || !good) {
    closeJobWithMissingDefinition(economyState, job, nowMs, reportFailure);
    return null;
  }
  return {
    job,
    adjustment: {
      adjustmentID: makeIndustryAdjustmentID(
        economyState,
        job,
        "output",
        job.productTypeID,
      ),
      station,
      good,
      deltaQuantity: job.productQuantity,
      reason: `NPC industry completion ${job.jobID}`,
      corporationID: job.corporationID,
      sourceRecords: [{ collection: "industryJobs", id: job.jobID },
        { collection: "industryBlueprints", id: job.blueprintAssetID }, { collection: "industryPilots", id: job.pilotID }],
      stockMap,
    },
  };
}

function finishManufacturingCompletion(economyState, job, dependencies, nowMs) {
  releaseBlueprint(economyState, job, nowMs);
  industryHistory.completed(economyState, job, nowMs, dependencies.historyMutations);
  unindexActiveJob(job);
  job.status = "completed";
  job.completedAtMs = nowMs;
  job.updatedAtMs = nowMs;
  job.lastError = null;
  delete job.nextCompletionAttemptAtMs;
  economyState.metrics.industryJobsCompleted += 1;
  economyState.metrics.industryOutputUnitsProduced += job.productQuantity;
  economyState.metrics.industryOutputValueISK = roundMoney(
    economyState.metrics.industryOutputValueISK + job.outputValueISK,
  );
  economyState.metrics.unitsProduced += job.productQuantity;
  economyState.metrics.productionRuns += job.runs;
  if (typeof dependencies.addEvent === "function") {
    dependencies.addEvent("industry_job_completed", null, {
      industryJobID: job.jobID,
      corporationID: job.corporationID,
      stationID: job.stationID,
      productTypeID: job.productTypeID,
      blueprintAssetID: job.blueprintAssetID || null,
      pilotID: job.pilotID || null,
      pilotName: job.pilotName || null,
      activity: job.activity || ACTIVITY.MANUFACTURING,
      quantity: job.productQuantity,
      outputValueISK: job.outputValueISK,
    }, nowMs);
  }
  return true;
}

async function completeJob(economyState, job, stockMap, dependencies, nowMs) {
  if (
    !["running", "output_pending"].includes(String(job.status)) ||
    nowMs < toFiniteNumber(job.endsAtMs, 0)
  ) {
    return false;
  }
  if (job.activity === ACTIVITY.INVENTION) {
    return completeInventionJob(economyState, job, dependencies, nowMs);
  }
  if (isBlueprintJob(job)) {
    return completeBlueprintJob(economyState, job, dependencies, nowMs);
  }
  const prepared = prepareManufacturingCompletion(economyState, job, stockMap, nowMs,
    dependencies.reportFailure || dependencies.workBudget?.reportFailure);
  if (!prepared) return false;
  const result = await dependencies.adjustStock(prepared.adjustment);
  if (!result.success) {
    handleAdjustmentIdentityCollision(
      economyState,
      job,
      result,
      nowMs,
      prepared.adjustment.adjustmentID,
    );
    job.lastError = result.error && result.error.message || "output-adjustment-failed";
    job.updatedAtMs = nowMs;
    return false;
  }
  return finishManufacturingCompletion(economyState, job, dependencies, nowMs);
}

function pruneJobs(economyState, nowMs, mutations, limit = Infinity) {
  return industryHistory.prune(economyState, nowMs, mutations, limit);
}

async function processDueCompletions(
  economyState,
  stockMap,
  dependencies,
  nowMs = simNow(),
) {
  ensureIndustryState(economyState);
  ensureCompletionSchedule(economyState, nowMs);
  const workBudget = dependencies && dependencies.workBudget;
  const dueJobs = [];
  let dueEntryCount = 0;
  let completionEntry = completionDeadlineQueue.popDue(nowMs);
  while (completionEntry) {
    dueEntryCount += 1;
    const job = economyState.industryJobs[completionEntry.key];
    if (job) dueJobs.push(job);
    completionEntry = completionDeadlineQueue.popDue(nowMs);
  }
  completionScheduleMetrics.dueJobsProcessed += dueEntryCount;
  let completed = 0;
  const manufacturing = [];
  for (const job of dueJobs) {
    try {
      if (
        !["running", "output_pending"].includes(String(job.status)) ||
        nowMs < toFiniteNumber(job.endsAtMs, 0)
      ) {
        if (isActiveJob(job)) scheduleCompletion(job, nowMs);
        continue;
      }
      if (!isBlueprintJob(job) && job.activity !== ACTIVITY.INVENTION) {
        const prepared = prepareManufacturingCompletion(economyState, job, stockMap, nowMs,
          dependencies.reportFailure || workBudget?.reportFailure);
        if (prepared) manufacturing.push(prepared);
        continue;
      }
      if (await completeJob(economyState, job, stockMap, dependencies, nowMs)) {
        completed += 1;
      }
      if (workBudget && typeof workBudget.checkpoint === "function") {
        await workBudget.checkpoint();
      }

    } catch (error) {
      failItem(economyState, "industry", job, error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
      if (isActiveJob(job)) { job.nextCompletionAttemptAtMs = nowMs + COMPLETION_RETRY_MS; scheduleCompletion(job, nowMs); }
    }
  }
  if (manufacturing.length > 0) {
    completionScheduleMetrics.completionBatches += 1;
    completionScheduleMetrics.maximumCompletionBatchSize = Math.max(
      completionScheduleMetrics.maximumCompletionBatchSize,
      manufacturing.length,
    );
    const results = await settleBatch(manufacturing.map(entry => entry.adjustment),
      adjustStocksOf(dependencies, "livingEconomyIndustry"),
      (entry, error) => failItem(economyState, "industry", economyState.industryJobs[entry.sourceRecords?.[0]?.id] || entry.adjustmentID,
        error, nowMs, dependencies.reportFailure || workBudget?.reportFailure), workBudget);
    for (let index = 0; index < manufacturing.length; index += 1) {
      try {
        const { job } = manufacturing[index];
        const result = results[index];
        if (result && result.success) {
          finishManufacturingCompletion(economyState, job, dependencies, nowMs);
          completed += 1;
        } else {
          handleAdjustmentIdentityCollision(
            economyState,
            job,
            result,
            nowMs,
            manufacturing[index].adjustment.adjustmentID,
          );
          job.lastError = result && result.error && result.error.message ||
            "output-adjustment-failed";
          job.updatedAtMs = nowMs;
        }
      } catch (error) {
        failItem(economyState, "industry", manufacturing[index].job, error, nowMs, dependencies.reportFailure || dependencies.workBudget?.reportFailure); if (isActiveJob(manufacturing[index].job)) { manufacturing[index].job.nextCompletionAttemptAtMs = nowMs + COMPLETION_RETRY_MS; scheduleCompletion(manufacturing[index].job, nowMs); }
      }
    }
  }
  for (const job of dueJobs) {
    if (String(job.status || "") === "output_pending") {
      job.nextCompletionAttemptAtMs = nowMs + COMPLETION_RETRY_MS;
      scheduleCompletion(job, nowMs);
      completionScheduleMetrics.completionFailuresRetried += 1;
    } else if (isActiveJob(job) && getCompletionDueAtMs(job, nowMs) > nowMs) {
      scheduleCompletion(job, nowMs);
    }
  }
  if (workBudget && typeof workBudget.checkpoint === "function") {
    await workBudget.checkpoint();
  }
  return completed;
}

async function process(economyState, stockMap, dependencies, nowMs = simNow()) {
  ensureIndustryState(economyState);
  const workBudget = dependencies && dependencies.workBudget;
  const candidateStations = dependencies && dependencies.stations;
  const workforceSeed = workforce.seed(
    economyState,
    nowMs,
    dependencies.allStations,
    {
      authoritativeManufacturerActors: dependencies.authoritativeManufacturerActors,
      authorizeWorkplace: dependencies.authorizeWorkplace,
    },
  );
  const idleRecorder = manufacturerIdleState.createRecorder(nowMs, {
    getPilot: row => economyState.industryPilots[String(row.pilotID)],
  });
  dependencies = { ...dependencies, idleRecorder };
  const completed = await processDueCompletions(
    economyState,
    stockMap,
    dependencies,
    nowMs,
  );
  for (const jobID of [...reservingJobIDs]) {
    try {
      const job = economyState.industryJobs[jobID];
      if (!job || String(job.status) !== "reserving") {
        reservingJobIDs.delete(jobID);
        continue;
      }
      await reserveInputs(economyState, job, stockMap, dependencies, nowMs);
      if (workBudget && typeof workBudget.checkpoint === "function") await workBudget.checkpoint();

    } catch (error) {
      failItem(economyState, "industry", economyState.industryJobs[jobID], error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
    }
  }
  let installed = 0;
  let skippedNoWorker = 0;
  let availableSlots = Math.max(0, getMaxActiveJobs() - activeJobIDs.size);
  const candidateStats = { stationsSkippedNoWorker: 0 };
  // Share display evidence with the existing workforce/job walks. Even a
  // globally full scheduler must report its cap and jobs to idle workers.
  const workerIndex = workforce.createWorkerIndex(economyState, idleRecorder);
  if (availableSlots > 0) {
    const candidates = await buildCandidates(
      economyState,
      stockMap,
      dependencies.getStockRow,
      nowMs,
      {
        stations: candidateStations,
        allStations: dependencies.allStations,
        factionScoped: dependencies.factionScoped,
        reportFailure: dependencies.reportFailure,
        workBudget,
        priorityRequirements: dependencies && dependencies.priorityRequirements,
        residentReserves: dependencies.residentReserves,
        workerIndex,
        stats: candidateStats,
        idleRecorder,
      },
    );
    // b26 L6a: customer lines last (score -1), only while build to order is on.
    if (dependencies.customerOrders) {
      candidates.push(...await buildCustomerCandidates(economyState, stockMap, dependencies, nowMs, workerIndex));
    }
    // Lane A: market lines after customer lines (score -2), only while livingEconomyMarketProductionEnabled is on.
    // The planned set is the station:type pairs this pulse's own and customer candidates already cover.
    if (dependencies.marketLine) {
      const planned = new Set(candidates.map(candidate => `${candidate.station.stationID}:${candidate.good.typeID}`));
      candidates.push(...await buildMarketCandidates(economyState, stockMap, dependencies, nowMs, workerIndex, planned));
    }
    // #595 (b29, owner Q-G3; one droppable commit): while a customer line waits, the LAST free job slot is kept for it.
    // A busy world sits at the global job cap (run8: 316-320 / 320), so a customer line, scored last, never got one.
    const customerReserve = dependencies.customerOrders && candidates.some(candidate => candidate.customer) ? 1 : 0;
    const customersInstalled = new Set();
    const priorityOutputScheduledByTypeID = new Map();
    // Invent-ahead prepares up to three usable copies per faction/product.
    // Only one attempt or T1 copying step runs for that product at a time,
    // and their T1 copying steps that have not completed yet. Build once from
    // the active jobs; several factories must not queue future spare copies.
    const pendingInventionOutputs = new Set(listActiveJobs(economyState)
      .filter(job => job.activity === exoticIndustry.ACTIVITY || Number(job.inventionFor) > 0)
      .map(job => require(path.join(__dirname, "livingFactionPlanning")).scope(job.corporationID) + ":" +
        (Number(job.inventionFor) || job.productTypeID)));
    // #262: each faction's premium spares, counted once per pulse and only for
    // a faction that has a speculative premium hull candidate.
    const premiumSparesByFactionID = new Map();
    // Share blueprint selection across skipped candidates. Rebuild after an
    // await, when completions, transfers or newly created assets may be visible.
    let blueprintLookup = null;
    const blueprintsForSlice = () => blueprintLookup ||= exoticIndustry.createBlueprintLookup(economyState.industryBlueprints);
    const premiumSparesOf = (factionID) => {
      if (!premiumSparesByFactionID.has(factionID)) {
        premiumSparesByFactionID.set(factionID, exoticIndustry.premiumSpares({
          factionID,
          stations: dependencies.allStations || candidateStations || [],
          read: (station, typeID) => toPositiveInt(dependencies.getStockRow(stockMap, station.stationID,
            typeID, station.corporationID)?.quantity, 0),
          inventoryKey: (station) => require(path.join(__dirname, "livingFactionPlanning"))
            .inventoryKey(station.stationID, station.corporationID, 0),
          jobs: listActiveJobs(economyState),
        }));
      }
      return premiumSparesByFactionID.get(factionID);
    };
    // #273, owner decision of 6 Oct 2026: "1/4 of the production slots per
    // faction should be allocated to copying" -- a cap and a ceiling. A
    // faction's running copy jobs may hold at most a quarter of its build-slot
    // count, out of its research slots. Counted once here from the active jobs
    // (at most the running-job ceiling) and kept current as this pulse starts
    // more. Nothing is reserved: invention may use every research slot that
    // copying does not, and a copy that is already running is never stopped.
    const runningCopiesByFactionID = new Map();
    for (const job of listActiveJobs(economyState)) {
      if (job.activity !== ACTIVITY.COPYING) continue;
      const factionID = exoticIndustry.factionOf(job.corporationID);
      runningCopiesByFactionID.set(factionID, (runningCopiesByFactionID.get(factionID) || 0) + 1);
    }
    const copyFactionOf = (candidate) =>
      exoticIndustry.factionOf(getStationCorporationID(candidate.station));
    // A station whose corporation belongs to no faction has no faction build
    // slots to take a quarter of; it copies as it always did.
    const copyCapReached = (candidate) => {
      const factionID = copyFactionOf(candidate);
      if (!factionID || typeof workerIndex.factionCopySlotCap !== "function") return false;
      const cap = workerIndex.factionCopySlotCap(factionID);
      if (cap <= 0 || (runningCopiesByFactionID.get(factionID) || 0) < cap) return false;
      bumpMetric(economyState, "industryCopyStartsHeldByFactionCap");
      idleRecorder.candidate(candidate, "NO_FREE_SLOT");
      return true;
    };
    const noteCopyStarted = (candidate) => {
      const factionID = copyFactionOf(candidate);
      runningCopiesByFactionID.set(factionID, (runningCopiesByFactionID.get(factionID) || 0) + 1);
    };
    // Lane A: a market line holds at most a quarter of the faction's build slots (the #273 copy-quarter shape). Count
    // the running market jobs once here, then keep the count current as this pulse starts more. No faction or no
    // build slots means no market line at all.
    const marketFactionOf = (candidate) =>
      exoticIndustry.factionOf(getStationCorporationID(candidate.station));
    const runningMarketByFactionID = new Map();
    for (const job of listActiveJobs(economyState)) {
      if (job.marketLine !== true) continue;
      const factionID = exoticIndustry.factionOf(job.corporationID);
      runningMarketByFactionID.set(factionID, (runningMarketByFactionID.get(factionID) || 0) + 1);
    }
    const marketLineCapReached = (candidate) => {
      const factionID = marketFactionOf(candidate);
      if (!factionID || typeof workerIndex.factionBuildSlots !== "function") return true;
      const slots = workerIndex.factionBuildSlots(factionID);
      const cap = slots > 0 ? Math.max(1, Math.floor(slots * MARKET_LINE_SLOT_SHARE)) : 0;
      if (cap > 0 && (runningMarketByFactionID.get(factionID) || 0) < cap) return false;
      bumpMetric(economyState, "industryMarketLineHeldByFactionCap");
      idleRecorder.candidate(candidate, "NO_FREE_SLOT");
      return true;
    };
    const noteMarketStarted = (candidate) => {
      const factionID = marketFactionOf(candidate);
      runningMarketByFactionID.set(factionID, (runningMarketByFactionID.get(factionID) || 0) + 1);
      bumpMetric(economyState, "industryMarketLineStarts");
    };
    // Three finite passes over this pulse's regional/priority candidates. No
    // refusal spends a start; no candidate is retried within an activity pass.
    // Yield every 16 visits, including refusals, and discard lookup snapshots.
    // Production gets every available start and job place before science.
    let candidateVisits = 0;
    const productionCandidates = new Set();
    function* orderedCandidates() {
      for (const activity of [ACTIVITY.MANUFACTURING, ACTIVITY.INVENTION, ACTIVITY.COPYING]) {
        // Owner, 23 Oct 2026: each item gets its first ready copy before
        // seconds and thirds. Use this slice's shared blueprint index;
        // preserve replacement priority and candidate order within a round.
        const ordered = activity === ACTIVITY.MANUFACTURING ? candidates : candidates
          .map(candidate => ({ candidate, copies: candidate.recipe.finiteRuns === true
            ? exoticIndustry.factionCopies(economyState.industryBlueprints,
              candidate.station.corporationID, candidate.good.typeID, blueprintsForSlice())
              .filter(copy => toPositiveInt(copy.runsRemaining, 0) > 0).length : 0 }))
          .sort((a, b) => Number(b.candidate.demandDriven) - Number(a.candidate.demandDriven) || a.copies - b.copies)
          .map(row => row.candidate);
        for (const candidate of ordered) yield { activity, candidate };
      }
    }
    for (const { activity: startActivity, candidate } of orderedCandidates()) {
      try {
        if (installed >= getMaxInstallsPerPulse() || availableSlots <= 0) break;
        if (!candidate.customer && availableSlots <= customerReserve) continue;
        candidateVisits += 1;
        if (candidateVisits % 16 === 0 && workBudget && typeof workBudget.checkpoint === "function") {
          blueprintLookup = null;
          await workBudget.checkpoint();
        }
        if (productionCandidates.has(candidate)) continue;
        // b26 L6a (review must-fix 3): a customer line is manufacturing only, from a blueprint the faction already
        // has; it never starts science and leaves no idle reason behind.
        if (candidate.customer) {
          if (startActivity !== ACTIVITY.MANUFACTURING) continue;
          const customerCopy = candidate.recipe.permanentAccess
            ? { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 }
            : findUsableCopy(economyState, candidate);
          if (!customerCopy || workerIndex.freeSlots(candidate.station.stationID, "manufacturing") <= 0) continue;
          if (workBudget && typeof workBudget.checkpoint === "function") {
            blueprintLookup = null;
            await workBudget.checkpoint();
          }
          const pilot = workforce.choosePilot(economyState, candidate.station.stationID, "manufacturing");
          if (!pilot) continue;
          const job = createManufacturingJob(economyState, candidate, customerCopy, pilot, stockMap,
            dependencies.getStockRow, nowMs);
          if (!job) continue;
          job.customerOrderID = candidate.customer.orderID;
          idleRecorder.started(candidate, job);
          productionCandidates.add(candidate);
          customersInstalled.add(candidate);
          workerIndex.noteInstalled(candidate.station.stationID, "manufacturing");
          availableSlots -= 1;
          blueprintLookup = null;
          dependencies.customerOrders.accept(candidate.customer, candidate, job);
          if (await reserveInputs(economyState, job, stockMap, dependencies, nowMs)) installed += 1;
          continue;
        }
        // Lane A: a market line is manufacturing only, from a blueprint the faction already has, inside its quarter
        // share of build slots and after every own and customer line has taken its slots.
        if (candidate.marketLine) {
          if (startActivity !== ACTIVITY.MANUFACTURING) continue;
          if (marketLineCapReached(candidate)) continue;
          const marketCopy = candidate.recipe.permanentAccess
            ? { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 }
            : findUsableCopy(economyState, candidate);
          if (!marketCopy || workerIndex.freeSlots(candidate.station.stationID, "manufacturing") <= 0) continue;
          if (workBudget && typeof workBudget.checkpoint === "function") {
            blueprintLookup = null;
            await workBudget.checkpoint();
          }
          const pilot = workforce.choosePilot(economyState, candidate.station.stationID, "manufacturing");
          if (!pilot) continue;
          const job = createManufacturingJob(economyState, candidate, marketCopy, pilot, stockMap,
            dependencies.getStockRow, nowMs);
          if (!job) continue;
          job.marketLine = true;
          idleRecorder.started(candidate, job);
          productionCandidates.add(candidate);
          workerIndex.noteInstalled(candidate.station.stationID, "manufacturing");
          availableSlots -= 1;
          blueprintLookup = null;
          noteMarketStarted(candidate);
          if (await reserveInputs(economyState, job, stockMap, dependencies, nowMs)) installed += 1;
          continue;
        }
        const outputKey = require(path.join(__dirname, "livingFactionPlanning")).scope(candidate.station.corporationID) + ":" + candidate.good.typeID;
        if (candidate.demandDriven) {
          const alreadyScheduled = toPositiveInt(
            priorityOutputScheduledByTypeID.get(outputKey),
            0,
          );
          if (alreadyScheduled >= candidate.priorityDemandUnits) continue;
        }
        // #261 X7: T2 and pirate lines draw runs from a finite copy, or invent one.
        const finite = candidate.recipe.finiteRuns === true;
        // Removing the premium build gate from science does not grant research
        // for unknown pilot demand. Replacements remain explicit authority.
        if (finite && startActivity !== ACTIVITY.MANUFACTURING && !candidate.demandDriven &&
            exoticIndustry.premiumIDs().has(Number(candidate.good.typeID)) &&
            candidate.station.pilotProductionUsage?.state !== "available") {
          idleRecorder.candidate(candidate, "NOTHING_TO_BUILD");
          continue;
        }
        if (candidate.inventAhead === true && pendingInventionOutputs.has(outputKey)) {
          idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
          continue;
        }
        let premiumSpare = false;
        // b19 Fix 4: the premium cap keys on the product, not on finiteness;
        // the 17 pirate hulls are permanent recipes and still premium hulls.
        if (startActivity === ACTIVITY.MANUFACTURING &&
            (finite || exoticIndustry.premiumIDs().has(Number(candidate.good.typeID)))) {
          const gate = exoticIndustry.premiumGate(candidate,
            () => premiumSparesOf(exoticIndustry.factionOf(candidate.station.corporationID)));
          if (!gate.allowed) {
            idleRecorder.candidate(candidate, "NOTHING_TO_BUILD");
            bumpMetric(economyState, "industryPremiumHullDeferred");
            continue;
          }
          premiumSpare = gate.spare === true;
        }
        const heldCopies = finite ? exoticIndustry.factionCopies(economyState.industryBlueprints,
          candidate.station.corporationID, candidate.good.typeID, blueprintsForSlice()) : [];
        // Premium limits gate building only. Science may replenish the ready
        // copies even when a build is blocked or another usable copy exists.
        const copy = candidate.inventAhead === true || (finite && startActivity !== ACTIVITY.MANUFACTURING)
          ? null : candidate.recipe.permanentAccess
          ? { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 }
          : finite
            ? exoticIndustry.pickCopy(heldCopies, candidate.runs)
            : findUsableCopy(economyState, candidate);
        // Copies with runs left count even while busy elsewhere. Counting them
        // conservatively prevents parallel factories from exceeding the stock.
        if (finite && !copy &&
            heldCopies.filter(blueprint => toPositiveInt(blueprint.runsRemaining, 0) > 0).length >= 3) {
          idleRecorder.candidate(candidate, candidate.shelfSatisfied ? "NOTHING_TO_BUILD" : "NO_INPUTS_AT_WORKPLACE");
          continue;
        }
        if (startActivity === ACTIVITY.MANUFACTURING ? !copy : copy) continue;
        if (finite && !copy) {
          if (pendingInventionOutputs.has(outputKey)) {
            idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
            continue;
          }
          // Preflight synchronously: unfunded candidates share this slice's
          // blueprint index instead of awaiting and rebuilding it per refusal.
          const plan = exoticIndustry.planInvention({ candidate,
            available: typeID => toPositiveInt(dependencies.getStockRow(stockMap,
              candidate.station.stationID, typeID, candidate.station.corporationID)?.quantity, 0) });
          if (plan.recipe?.supported !== true) {
            idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
            if (startActivity === ACTIVITY.INVENTION) bumpMetric(economyState, "industryInventionDeferred");
            continue;
          }
          const needsSourceCopy = plan.recipe.requiresSourceCopy === true &&
            !exoticIndustry.pickSourceCopy(economyState.industryBlueprints,
              getStationCorporationID(candidate.station), plan.recipe.sourceBlueprintTypeID, blueprintsForSlice());
          if (startActivity === ACTIVITY.INVENTION && (needsSourceCopy || !plan.ok)) {
            idleRecorder.candidate(candidate, needsSourceCopy ? "AWAITING_BLUEPRINT" :
              plan.reason === "WAITING_FOR_DATACORES" ? "AWAITING_DATACORES" : "AWAITING_BLUEPRINT");
            if (!needsSourceCopy && !plan.ok) bumpMetric(economyState, "industryInventionDeferred");
            continue;
          }
          if (startActivity === ACTIVITY.COPYING && !needsSourceCopy) continue;
          if (startActivity === ACTIVITY.COPYING && copyCapReached(candidate)) continue;
        } else if (!copy && startActivity !== ACTIVITY.COPYING) continue;
        // Refused workers and reservations leave the start budget to later lines.
        if (workerIndex.freeSlots(
          candidate.station.stationID,
          copy ? "manufacturing" : "science",
        ) <= 0) {
          idleRecorder.candidate(candidate, "NO_FREE_SLOT");
          skippedNoWorker += 1;
          continue;
        }
        if (workBudget && typeof workBudget.checkpoint === "function") {
          blueprintLookup = null;
          await workBudget.checkpoint();
        }
        if (finite && !copy) {
          const installing = startInvention(economyState, candidate, stockMap, dependencies, nowMs, blueprintsForSlice(), startActivity);
          blueprintLookup = null;
          const job = await installing;
          if (!job) {
            idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
            continue;
          }
          idleRecorder.started(candidate, job);
          if (job.activity === ACTIVITY.COPYING) noteCopyStarted(candidate);
          pendingInventionOutputs.add(outputKey);
          workerIndex.noteInstalled(candidate.station.stationID, "science");
          availableSlots -= 1;
          if (job.status === "running") installed += 1;
          continue;
        }
        if (copy) {
          const pilot = workforce.choosePilot(
            economyState,
            candidate.station.stationID,
            "manufacturing",
          );
          if (!pilot) {
            idleRecorder.candidate(candidate, "NO_FREE_SLOT");
            continue;
          }
          const job = createManufacturingJob(
            economyState,
            finite ? exoticIndustry.fitToCopy(candidate, copy) : candidate,
            copy,
            pilot,
            stockMap,
            dependencies.getStockRow,
            nowMs,
          );
          if (!job) {
            idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
            continue;
          }
          idleRecorder.started(candidate, job);
          // Preserve one admission per candidate: its production line or input
          // hold must not also queue science in a later pass of this pulse.
          productionCandidates.add(candidate);
          if (premiumSpare) {
            // The faction's one fitted spare premium ship is now in production.
            job.premiumSpare = true;
            const factionID = exoticIndustry.factionOf(candidate.station.corporationID);
            premiumSparesByFactionID.set(factionID, premiumSparesOf(factionID) + toPositiveInt(job.productQuantity, 0));
          }
          workerIndex.noteInstalled(candidate.station.stationID, "manufacturing");
          if (candidate.demandDriven) {
            priorityOutputScheduledByTypeID.set(
              outputKey,
              toPositiveInt(priorityOutputScheduledByTypeID.get(outputKey), 0) +
                toPositiveInt(job.productQuantity, 0),
            );
          }
          availableSlots -= 1;
          blueprintLookup = null;
          if (await reserveInputs(economyState, job, stockMap, dependencies, nowMs)) {
            installed += 1;
          }
          continue;
        }
        const original = ensureBlueprintOriginal(economyState, candidate, nowMs);
        if (!original || String(original.inUseByJobID || "").trim() ||
            hasActiveBlueprintJob(economyState, original.blueprintAssetID)) {
          idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
          continue;
        }
        const pilot = workforce.choosePilot(
          economyState,
          candidate.station.stationID,
          "science",
        );
        if (!pilot) {
          idleRecorder.candidate(candidate, "NO_FREE_SLOT");
          continue;
        }
        const activity = toFiniteNumber(original.materialEfficiency, 0) < BLUEPRINT_TARGET_ME
          ? ACTIVITY.RESEARCH_MATERIAL
          : toFiniteNumber(original.timeEfficiency, 0) < BLUEPRINT_TARGET_TE
            ? ACTIVITY.RESEARCH_TIME
            : ACTIVITY.COPYING;
        if (activity === ACTIVITY.COPYING && copyCapReached(candidate)) continue;
        const job = createBlueprintJob(
          economyState,
          candidate,
          original,
          activity,
          pilot,
          nowMs,
        );
        // Refused: the corporation's real blueprint is already working. Leave the
        // slot for another candidate rather than burning the pulse on this one.
        if (!job) {
          idleRecorder.candidate(candidate, "AWAITING_BLUEPRINT");
          continue;
        }
        idleRecorder.started(candidate, job);
        if (activity === ACTIVITY.COPYING) noteCopyStarted(candidate);
        workerIndex.noteInstalled(candidate.station.stationID, "science");
        if (candidate.demandDriven) {
          priorityOutputScheduledByTypeID.set(
            outputKey,
            toPositiveInt(priorityOutputScheduledByTypeID.get(outputKey), 0) +
              toPositiveInt(candidate.outputQuantity, 0),
          );
        }
        availableSlots -= 1;
        installed += 1;
        if (typeof dependencies.addEvent === "function") {
          dependencies.addEvent("industry_job_started", null, {
            industryJobID: job.jobID,
            activity: job.activity,
            pilotID: job.pilotID,
            pilotName: job.pilotName,
            corporationID: job.corporationID,
            stationID: job.stationID,
            blueprintTypeID: job.blueprintTypeID,
            blueprintAssetID: job.blueprintAssetID,
            productTypeID: job.productTypeID,
            copyRuns: job.copyRuns || 0,
            targetLevel: job.targetLevel || 0,
            endsAtMs: job.endsAtMs,
          }, nowMs);
        }

      } catch (error) {
        failItem(economyState, "industry", candidate, error, nowMs, dependencies.reportFailure || workBudget?.reportFailure);
      }
    }
    // b26 L6a: a customer line that did not start this pulse backs off, so it does not hold the scan's places.
    // b29 tidy: the diag reason says only that no job started for it THIS pulse (no free slot, a missing input, a failed
    // install: the candidate may never have been tried); it is not a verdict on the order. Log wording only.
    for (const candidate of candidates) {
      if (candidate.customer && !customersInstalled.has(candidate)) dependencies.customerOrders.refuse(candidate.customer.orderID,
        { requirement: candidate.customer, reason: "NOT_STARTED_THIS_PULSE" });
    }
  }
  idleRecorder.finish({ full: availableSlots <= 0 });
  // Skipped-for-want-of-a-worker is a bounded pair of counters, never a list:
  // stations left out of the scan, and candidates left out of the attempts.
  if (economyState.metrics && (skippedNoWorker > 0 || candidateStats.stationsSkippedNoWorker > 0)) {
    economyState.metrics.industryCandidatesSkippedNoWorker =
      toPositiveInt(economyState.metrics.industryCandidatesSkippedNoWorker, 0) + skippedNoWorker;
    economyState.metrics.industryStationsSkippedNoWorker =
      toPositiveInt(economyState.metrics.industryStationsSkippedNoWorker, 0) +
      candidateStats.stationsSkippedNoWorker;
  }
  // Cap-saturation observability (W1): only actual starts spend this budget.
  // Retained reservation/payment holds still occupy their existing job slots.
  if (installed >= getMaxInstallsPerPulse() && economyState.metrics) {
    economyState.metrics.industryInstallBudgetSaturatedPulses =
      Math.max(0, Math.trunc(Number(
        economyState.metrics.industryInstallBudgetSaturatedPulses,
      ) || 0)) + 1;
  }
  if (nowMs >= nextCompletedJobPruneAtMs) {
    pruneJobs(economyState, nowMs, dependencies.historyMutations);
    nextCompletedJobPruneAtMs = nowMs + COMPLETED_JOB_PRUNE_INTERVAL_MS;
    completionScheduleMetrics.pruneRuns += 1;
  }
  return {
    installed,
    completed,
    activeJobs: activeJobIDs.size,
    workforceCreated: workforceSeed.created,
  };
}

function getNextWakeAtMs(economyState, nowMs = simNow()) {
  const queue = ensureCompletionSchedule(economyState, nowMs);
  const next = queue.peek();
  return next ? Math.max(nowMs, next.dueAtMs) : Number.POSITIVE_INFINITY;
}

function getStatus(economyState, nowMs = simNow()) {
  ensureCompletionSchedule(economyState, nowMs);
  const statuses = {};
  const activities = {};
  let nextCompletionAtMs = 0;
  for (const jobID in ensureIndustryState(economyState)) {
    const job = economyState.industryJobs[jobID];
    const key = String(job && job.status || "unknown");
    statuses[key] = (statuses[key] || 0) + 1;
    if (isActiveJob(job)) {
      const activity = String(job.activity || ACTIVITY.MANUFACTURING);
      activities[activity] = (activities[activity] || 0) + 1;
    }
    if (key === "running") {
      const endsAtMs = toFiniteNumber(job.endsAtMs, 0);
      if (!nextCompletionAtMs || endsAtMs < nextCompletionAtMs) {
        nextCompletionAtMs = endsAtMs;
      }
    }
  }
  return {
    activeJobs: activeJobIDs.size,
    activeIndex: {
      products: activeJobIDsByProductTypeID.size,
      blueprintAssets: activeBlueprintAssetIDs.size,
      reserving: reservingJobIDs.size,
    },
    completionSchedule: {
      queued: completionDeadlineQueue.size,
      nextDueInMs: (() => {
        const next = completionDeadlineQueue.peek();
        return next ? Math.max(0, next.dueAtMs - nowMs) : null;
      })(),
      ...completionScheduleMetrics,
    },
    statuses,
    activities,
    nextCompletionAtMs,
    workforce: workforce.getStatus(economyState),
    // Both rollups are pure reads over the state, and both are what LU
    // Monitor's Industry tab needs from a stopped server, so they live in
    // livingEconomyInspector.js and the persisted-rows reader calls the same
    // two functions this does.
    blueprints: inspector.summarizeIndustryBlueprints(economyState),
    jobsInstalled: toFiniteNumber(economyState.metrics.industryJobsInstalled, 0),
    jobsCompleted: toFiniteNumber(economyState.metrics.industryJobsCompleted, 0),
    inputUnitsConsumed: toFiniteNumber(economyState.metrics.industryInputUnitsConsumed, 0),
    inputValueISK: roundMoney(economyState.metrics.industryInputValueISK),
    outputUnitsProduced: toFiniteNumber(economyState.metrics.industryOutputUnitsProduced, 0),
    outputValueISK: roundMoney(economyState.metrics.industryOutputValueISK),
    adjustmentNamespaceMigrations: toFiniteNumber(
      economyState.metrics.industryAdjustmentNamespaceMigrations,
      0,
    ),
    adjustmentConflictsQuarantined: toFiniteNumber(
      economyState.metrics.industryAdjustmentConflictsQuarantined,
      0,
    ),
    blueprintCopiesCreated: toFiniteNumber(
      economyState.metrics.industryBlueprintCopiesCreated,
      0,
    ),
    blueprintCopyRunsConsumed: toFiniteNumber(
      economyState.metrics.industryBlueprintCopyRunsConsumed,
      0,
    ),
    materialResearchCompleted: toFiniteNumber(
      economyState.metrics.industryMaterialResearchJobsCompleted,
      0,
    ),
    timeResearchCompleted: toFiniteNumber(
      economyState.metrics.industryTimeResearchJobsCompleted,
      0,
    ),
  };
}

function format(economyState, limit = 12, nowMs = simNow()) {
  const status = getStatus(economyState);
  const jobs = Object.values(ensureIndustryState(economyState))
    .filter(isActiveJob)
    .sort((left, right) => toFiniteNumber(left.endsAtMs, Number.MAX_SAFE_INTEGER) - toFiniteNumber(right.endsAtMs, Number.MAX_SAFE_INTEGER))
    .slice(0, Math.max(1, toPositiveInt(limit, 12)));
  const summary =
    `NPC industry has ${status.workforce.total} persistent industrialist(s) ` +
    `(${status.workforce.highsec} high-sec, ${status.workforce.lowsec} low-sec, ` +
    `${status.workforce.nullsec} null-sec; ` +
    `${status.workforce.busy} busy), ${status.activeJobs} active job(s), ` +
    `${status.jobsCompleted} completed, ${status.blueprints.originals} BPO(s) and ` +
    `${status.blueprints.copies} finite BPC(s): ` +
    `${Number(status.inputUnitsConsumed).toLocaleString("en-US")} mineral units consumed ` +
    `(${Number(status.inputValueISK).toLocaleString("en-US")} ISK), ` +
    `${Number(status.outputUnitsProduced).toLocaleString("en-US")} finished units produced.`;
  if (jobs.length <= 0) return summary;
  return `${summary} ` + jobs.map((job) => {
    const minutes = Math.max(0, Math.ceil((toFiniteNumber(job.endsAtMs, nowMs) - nowMs) / 60_000));
    const activity = String(job.activity || ACTIVITY.MANUFACTURING).replaceAll("_", " ");
    return `${job.jobID} ${job.status} ${activity}: ${job.runs || job.targetLevel || 1}x ` +
      `${job.productTypeName} by ${job.pilotName || "legacy corporation installer"} ` +
      `at ${catalog.getStation(job.stationID)?.name || job.stationID}, ~${minutes} min`;
  }).join("; ");
}

module.exports = {
  ACTIVITY,
  // Where the research lane is grinding every original to. Public so the
  // operator projection can draw efficiency as progress toward the target the
  // economy is actually aiming at, rather than as a fraction of ten.
  BLUEPRINT_TARGET_ME,
  BLUEPRINT_TARGET_TE,
  process,
  pruneHistory: pruneJobs,
  getRecipe,
  isCustomerEligible,
  getNextWakeAtMs,
  getStatus,
  format,
  listActiveJobs,
  // Public because the operator projection groups stock and jobs by owner, and
  // both halves have to agree with what stamps `corporationID` onto a job.
  getStationCorporationID,
  getMaxParallelHullLines,
  getBlueprintAuthorityMetrics,
  listAdoptedOriginalItemIDs,
  createBlueprintAsset,
  collectStockInputNeeds,
  _testing: {
    factionRequirements,
    buildCandidate,
    corporationMayManufacture,
    buildCandidates,
    buildCustomerCandidates,
    buildMarketCandidates,
    isMarketLineEligible,
    rankMarketLineGoods,
    collectStockInputNeeds,
    buildPriorityInputReservations,
    buildManufacturingInputs,
    completeJob,
    createBlueprintAsset,
    createBlueprintJob,
    createJob,
    createManufacturingJob,
    ensureIndustryState,
    adoptCorporationOriginal,
    ensureBlueprintOriginal,
    findAdoptedOriginal,
    findUsableCopy,
    getMaximumJobSeconds,
    getPriorityInputReserveByTypeID,
    getProductionCandidateRuns,
    getTimeScale,
    handleAdjustmentIdentityCollision,
    makeIndustryAdjustmentID,
    makeIndustryJobID,
    processDueCompletions,
    promoteLegacyAdjustmentNamespace,
    pruneJobs,
    quarantineAdjustmentConflict,
    reconcileIndustryJobCounter,
    reserveInputs,
    startInvention,
    completeInventionJob,
  },
};
