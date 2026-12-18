"use strict";

const manufacturerIdentity = require("./manufacturerIndustryIdentityBridge");
const { simNow } = require("./livingSimClock");
const factionIndustry = require("./livingFactionIndustryProjection");
const roleWorkContracts = require("./livingRoleWorkContracts");

// The living economy's read model: pure projections over an economy state
// object, and the small vocabulary they are written in.
//
// WHY THIS IS ITS OWN FILE
//
// The operator read model was built three times over the same population --
// once in each runtime, once in the LU Monitor service, and once again in
// tools/lu-monitor against the persisted rows, because the panel is a different
// process with no access to memory. Nothing asserted the copies agreed, and the
// drift has cost a live duel: a role the panel filtered out silently was
// missing from the fleet that flew.
//
// Everything here takes its inputs explicitly -- `(state, nowMs)` for the
// collection summaries, an explicit `deps` bag for `getIndustryProjection`,
// which needs the catalog and a stock snapshot as well -- and returns a plain
// object. No module state, no store, no config, no `initialize()`. That is the
// operator surface becomes testable from a state literal with no database, so a
// projection changing shape is a failing assertion rather than a panel tab
// quietly reading zeros. livingEconomyRuntime.js keeps the ticking and the
// persistence and delegates its read half here.
//
// `state` is livingEconomyRuntime's `runtimeState`. These functions read
// `state.jobs`, `state.metrics`, `state.replacementDemands`,
// `state.miningDeposits` and `state.campaignDemands`, and every one of them
// tolerates the key being absent -- a caller holding a half-built state gets
// zeros rather than a throw.

// ---------------------------------------------------------------------------
// Numbers. Defined here rather than in the runtime because every projection
// below needs them and nothing about them is about ticking.

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundPrice(value) {
  return Math.max(0.01, Math.round(toFiniteNumber(value, 0.01) * 100) / 100);
}

function roundMoney(value) {
  return Math.round(toFiniteNumber(value, 0) * 100) / 100;
}

// ---------------------------------------------------------------------------
// The job vocabulary. A freight job is "active" while it holds a reservation
// somebody is waiting on; it is "replacement priority" when the demand behind
// it is a hull replacement rather than ordinary trade. Both are read by the
// tick as well as by the projections, so they live beside the projections and
// the runtime imports them back.

const ACTIVE_JOB_STATES = new Set([
  "planet_trip", // #260: a hauler on a timed trip to a planet in its own system
  "reserving",
  "in_transit",
  "delivery_pending",
  "return_pending",
  "returned_held",
  "return_release_pending",
]);

function isActiveJob(job) {
  return Boolean(job && ACTIVE_JOB_STATES.has(String(job.status || "")));
}

function getPriorityDemandClasses(value) {
  const classes = new Set(
    (Array.isArray(value && value.priorityDemandClasses)
      ? value.priorityDemandClasses
      : [])
      .map((entry) => String(entry || "").trim())
      .filter(Boolean),
  );
  const rootDemandKind = String(value && value.rootDemandKind || "").trim();
  if (rootDemandKind === "replacement") classes.add("replacement");
  if (rootDemandKind === "campaign_supply") classes.add("campaign");
  if (
    classes.size <= 0 &&
    Array.isArray(value && value.priorityDemandKinds) &&
    value.priorityDemandKinds.map(String).includes("replacement")
  ) {
    classes.add("replacement");
  }
  return [...classes].sort();
}

function getReplacementPriorityUnits(value) {
  const explicit = toPositiveInt(value && value.replacementPriorityUnits, 0);
  if (explicit > 0) return explicit;
  if (!getPriorityDemandClasses(value).includes("replacement")) return 0;
  const byClass = value && value.priorityDemandUnitsByClass;
  const replacementDemandUnits = byClass && typeof byClass === "object"
    ? toPositiveInt(byClass.replacement, 0)
    : toPositiveInt(value && value.priorityDemandUnits, 0);
  const quantityLimit =
    value &&
    Object.prototype.hasOwnProperty.call(value, "quantity")
      ? toPositiveInt(value.quantity, 0)
      : replacementDemandUnits;
  return Math.min(
    quantityLimit,
    replacementDemandUnits,
    toPositiveInt(value && value.priorityDemandUnits, 0),
  );
}

function isReplacementPriority(value) {
  return getReplacementPriorityUnits(value) > 0;
}

// ---------------------------------------------------------------------------
// The industry job vocabulary. A *freight* job is active while it holds a
// reservation (ACTIVE_JOB_STATES above); an *industry* job is active while a
// factory line is committed to it, which is a different three states.
//
// This list existed three times -- livingEconomyIndustry.js's `ACTIVE_STATES`,
// an inline array in livingEconomyIndustrialWorkforce.getStatus, and a second
// inline array in the industry projection. All three now read it from here,
// because a status added to two of the three is a job counted as busy by the
// workforce and idle by the panel with nothing said.

const ACTIVE_INDUSTRY_JOB_STATES = new Set([
  "reserving",
  "running",
  "output_pending",
]);
const MANUFACTURER_SKILL_TIERS = Object.freeze([
  "entry",
  "competent",
  "experienced",
  "specialist",
]);
const MANUFACTURER_RESEARCH_SKILL_POLICY_ID =
  "living-economy-manufacturer-research-skills";

function isActiveIndustryJob(job) {
  return Boolean(job && ACTIVE_INDUSTRY_JOB_STATES.has(String(job.status || "")));
}

// ---------------------------------------------------------------------------
// The projections.

/**
 * The blueprint library: originals held, copies held, and how many runs are
 * left across the copies.
 *
 * A copy with no runs left is still a copy -- it is on the books until the
 * pulse retires it, and an operator wondering why nothing is building wants to
 * see the difference between "no blueprints" and "no runs".
 */
function summarizeIndustryBlueprints(state) {
  const blueprints = (state && state.industryBlueprints) || {};
  let originals = 0;
  let copies = 0;
  let copyRunsAvailable = 0;
  for (const blueprintID in blueprints) {
    const blueprint = blueprints[blueprintID];
    if (blueprint && blueprint.original === true) {
      originals += 1;
    } else {
      copies += 1;
      copyRunsAvailable += toPositiveInt(blueprint && blueprint.runsRemaining, 0);
    }
  }
  return { originals, copies, copyRunsAvailable };
}

/**
 * The industrial workforce as a roster, one row per worker.
 *
 * The counterpart to `summarizeIndustryWorkforce`, which answers "how many" and
 * is what the monitor's header line has always printed. The header said 1,457
 * industrialists and the Pilots page listed none of them, because they are not
 * in `state.actors` at all -- their own ID base, their own names, no
 * `shipTypeID`, no flight, no route and no presence (#55).
 *
 * WHAT A WORKER IS ACTUALLY DOING
 *
 * Not busy-or-idle. A job carries `activity` -- one of manufacturing, copying,
 * research_material, research_time -- along with the product it is making, the
 * runs and the time it ends, and it carries the `pilotID` of whoever is on it.
 * So the activity column is the job's own word rather than an inference, and
 * the jobs are joined here rather than at the caller because more than one job
 * can name the same worker: mass-production skills buy slots, and a worker on
 * three lines is one row with three jobs, not three rows.
 *
 * The jobs on a row are the live ones only. A finished job is a job the
 * operator cannot act on and would make an idle worker read as busy.
 *
 * `text` matches on the worker's name, their station and system IDs and their
 * pilot ID, which are the four things somebody arrives holding. `corporationID`
 * and `stationID` narrow; `activity` narrows to one kind of work and treats
 * "idle" as a value, because "who is doing nothing" is the question that gets
 * asked about a workforce.
 *
 * `facets` come off the set `text` matched and before the narrowing filters,
 * for the same reason `listPilots`'s do: computed after, choosing one
 * corporation would leave it as the only one on offer and there would be no way
 * back.
 */
function listIndustrialists(state, options = {}) {
  const {
    text = "", corporationID = 0, stationID = 0, activity = "",
    offset = 0, limit = 100,
  } = options;
  const needle = String(text || "").trim().toLowerCase();
  const wantedCorporationID = toPositiveInt(corporationID, 0);
  const wantedStationID = toPositiveInt(stationID, 0);
  const wantedActivity = String(activity || "").trim();

  // One pass over the jobs first, because the alternative is a scan of every
  // job per worker and the workforce is thousands of rows.
  const jobsByPilotID = new Map();
  const jobsByIdentity = new Map();
  const jobs = (state && state.industryJobs) || {};
  for (const jobID in jobs) {
    const job = jobs[jobID];
    if (!isActiveIndustryJob(job)) continue;
    const pilotID = toPositiveInt(job.pilotID, 0);
    const identity = manufacturerIdentity.getIdentityID(job);
    if (!pilotID && !identity) continue;
    const detail = {
      jobID: String(job.jobID || jobID),
      status: String(job.status || ""),
      activity: String(job.activity || ""),
      activityGroup: String(job.activityGroup || ""),
      productTypeID: toPositiveInt(job.productTypeID, 0),
      productTypeName: job.productTypeName ? String(job.productTypeName) : null,
      runs: toPositiveInt(job.runs, 0),
      endsAtMs: toFiniteNumber(job.endsAtMs, 0),
    };
    if (identity) {
      detail.manufacturerIdentityID = identity;
      const identityBucket = jobsByIdentity.get(identity) || [];
      identityBucket.push(detail);
      jobsByIdentity.set(identity, identityBucket);
    }
    if (pilotID) {
      const pilotBucket = jobsByPilotID.get(pilotID) || [];
      pilotBucket.push(detail);
      jobsByPilotID.set(pilotID, pilotBucket);
    }
  }

  const corporationFacet = new Set();
  const activityFacet = new Set();
  const matches = [];
  const pilots = (state && state.industryPilots) || {};
  const allPilots = Object.values(pilots).filter(Boolean);
  const uniquePilots = manufacturerIdentity.uniqueRows(allPilots).rows;
  let scanned = 0;

  for (const key in pilots) scanned += 1;
  for (const pilot of uniquePilots) {
    if (!pilot) continue;
    const pilotID = toPositiveInt(pilot.pilotID, 0);
    const identity = manufacturerIdentity.getIdentityID(pilot);
    const workerJobsByID = [
      ...(identity ? jobsByIdentity.get(identity) || [] : []),
      ...(pilotID ? jobsByPilotID.get(pilotID) || [] : []),
    ];
    const workerJobs = [...new Map(
      workerJobsByID.map((job) => [job.jobID, job]),
    ).values()];
    // The row's one activity word. A worker on several lines is described by
    // the first job's activity rather than a joined list, because the column is
    // "what are they doing" and "manufacturing, manufacturing, copying" answers
    // a question nobody asked; the job list beside it carries the detail.
    const rowActivity = workerJobs.length > 0 ? workerJobs[0].activity : "idle";

    if (needle) {
      const haystack = [
        pilot.name, pilotID, pilot.stationID, pilot.systemID, pilot.career,
      ].filter(Boolean).join(" ").toLowerCase();
      if (!haystack.includes(needle)) continue;
    }

    const pilotCorporationID = toPositiveInt(pilot.corporationID, 0);
    if (pilotCorporationID) corporationFacet.add(pilotCorporationID);
    activityFacet.add(rowActivity);

    if (wantedCorporationID && pilotCorporationID !== wantedCorporationID) continue;
    if (wantedStationID && toPositiveInt(pilot.stationID, 0) !== wantedStationID) continue;
    if (wantedActivity && rowActivity !== wantedActivity) continue;

    matches.push({
      pilotID,
      characterID: toPositiveInt(pilot.characterID, pilotID),
      name: pilot.name ? String(pilot.name) : null,
      career: pilot.career ? String(pilot.career) : null,
      corporationID: pilotCorporationID,
      stationID: toPositiveInt(pilot.stationID, 0),
      systemID: toPositiveInt(pilot.systemID, 0),
      regionID: toPositiveInt(pilot.regionID, 0),
      securityBand: pilot.securityBand ? String(pilot.securityBand) : null,
      security: toFiniteNumber(pilot.security, 0),
      skillTier: MANUFACTURER_SKILL_TIERS.includes(String(pilot.skillTier || ""))
        ? String(pilot.skillTier)
        : null,
      // Slots are the reason one worker holds several lines, so they belong
      // beside the job count rather than in the skills blob.
      manufacturingSlots: toPositiveInt(pilot.manufacturingSlots, 0),
      scienceSlots: toPositiveInt(pilot.scienceSlots, 0),
      researchProjectSlots: toPositiveInt(pilot.researchProjectSlots, 0),
      manufacturerIdentityID: identity || null,
      identityStatus: pilot.identityStatus ? String(pilot.identityStatus) : null,
      countsAsPopulation: pilot.countsAsPopulation !== false,
      researchSpecialization: pilot.researchSpecialization === true,
      productionCapabilityBlocker: pilot.productionCapabilityBlocker || null,
      researchProfile: pilot.manufacturerResearchSkillProfile &&
        typeof pilot.manufacturerResearchSkillProfile === "object"
        ? {
            policyRevision: toPositiveInt(
              pilot.manufacturerResearchSkillProfile.policyRevision,
              0,
            ),
            scope: String(pilot.manufacturerResearchSkillProfile.scope || "") || null,
            heritage: String(pilot.manufacturerResearchSkillProfile.heritage || "") || null,
            activitySkillLevel: toPositiveInt(
              pilot.manufacturerResearchSkillProfile.activitySkillLevel,
              0,
            ),
          }
        : null,
      skills: pilot.skills || {},
      activity: rowActivity,
      busy: workerJobs.length > 0,
      jobs: workerJobs,
    });
  }

  // By worker ID, which is the order they were minted in and is stable across
  // reads. There is no materialized-first rank to apply here: none of these
  // people is ever on grid.
  matches.sort((left, right) => left.pilotID - right.pilotID);

  const start = Math.max(0, toPositiveInt(offset, 0));
  const cap = Math.max(1, Math.min(1_000, toPositiveInt(limit, 100)));
  return {
    workers: matches.slice(start, start + cap),
    matched: matches.length,
    offset: start,
    scanned,
    facets: {
      corporations: [...corporationFacet].sort((left, right) => left - right),
      activities: [...activityFacet].sort((left, right) => left.localeCompare(right)),
    },
  };
}

/**
 * The industrial workforce: how many pilots, in which security bands, and how
 * many of them a committed factory line is holding.
 *
 * `busy` counts distinct pilots rather than jobs, because one pilot can hold
 * several lines and counting jobs would report more workers than exist.
 */
function summarizeIndustryWorkforce(state) {
  const pilots = (state && state.industryPilots) || {};
  const allPilots = Object.values(pilots).filter(Boolean);
  const uniquePilots = manufacturerIdentity.uniqueRows(allPilots).rows;
  const receipt = state && state.manufacturerResearchSkillPolicy &&
    typeof state.manufacturerResearchSkillPolicy === "object"
    ? state.manufacturerResearchSkillPolicy
    : {};
  const receiptPilotCount = toPositiveInt(receipt.pilotCount, 0);
  const policyID = String(receipt.policyID || "");
  const policyRevision = toPositiveInt(receipt.policyRevision, 0);
  let total = 0;
  let highsec = 0;
  let lowsec = 0;
  let nullsec = 0;
  let researchProfiled = 0;
  let researchRevisionMatched = 0;
  const researchTiers = Object.fromEntries(
    MANUFACTURER_SKILL_TIERS.map((tier) => [tier, 0]),
  );
  for (const pilot of uniquePilots) {
    total += 1;
    const band = String(pilot && pilot.securityBand || "");
    if (band === "highsec") highsec += 1;
    else if (band === "lowsec") lowsec += 1;
    else if (band === "nullsec") nullsec += 1;
    const tier = String(pilot && pilot.skillTier || "");
    if (Object.prototype.hasOwnProperty.call(researchTiers, tier)) {
      researchTiers[tier] += 1;
    }
    const profile = pilot && pilot.manufacturerResearchSkillProfile;
    if (
      profile &&
      typeof profile === "object" &&
      toPositiveInt(profile.policyRevision, 0) > 0 &&
      toPositiveInt(pilot.researchProjectSlots, 0) > 0 &&
      toPositiveInt(pilot.scienceSlots, 0) > 0
    ) {
      researchProfiled += 1;
      if (toPositiveInt(profile.policyRevision, 0) === policyRevision) {
        researchRevisionMatched += 1;
      }
    }
  }
  const accountedPilotIDs = new Set(
    uniquePilots
      .map((pilot) => toPositiveInt(pilot && pilot.pilotID, 0))
      .filter(Boolean),
  );
  const accountedManufacturerIDs = new Set(
    uniquePilots
      .map((pilot) => manufacturerIdentity.getIdentityID(pilot))
      .filter(Boolean),
  );
  const activePilotIDs = new Set();
  const activeManufacturerIDs = new Set();
  const unmatchedActivePeople = new Set();
  const jobs = (state && state.industryJobs) || {};
  for (const jobID in jobs) {
    const job = jobs[jobID];
    if (!isActiveIndustryJob(job)) continue;
    const identity = manufacturerIdentity.getIdentityID(job);
    if (identity) activeManufacturerIDs.add(identity);
    const pilotID = Number(job.pilotID);
    if (pilotID) activePilotIDs.add(pilotID);
    if ((!identity || !accountedManufacturerIDs.has(identity)) &&
        (!pilotID || !accountedPilotIDs.has(pilotID)) && (identity || pilotID)) {
      unmatchedActivePeople.add(identity ? `identity:${identity}` : `pilot:${pilotID}`);
    }
  }
  const activeManufacturingJobs = roleWorkContracts.indexActiveManufacturingJobs(state);
  const busyMatched = uniquePilots.filter((pilot) => {
    const identity = manufacturerIdentity.getIdentityID(pilot);
    const pilotID = toPositiveInt(pilot && pilot.pilotID, 0);
    return (identity && activeManufacturerIDs.has(identity)) ||
      (pilotID > 0 && activePilotIDs.has(pilotID));
  }).length;
  const busy = busyMatched + unmatchedActivePeople.size;
  const researchTiered = Object.values(researchTiers)
    .reduce((sum, count) => sum + count, 0);
  // This is the one operation-scoped worker index the population census needs.
  // It is deliberately one compact row per unique industry identity rather
  // than the full job/skill record, so live status and offline status can join
  // Manufacturer projections without rebuilding a table per faction or role.
  const compactIdentityRow = (pilot) => {
    const pilotID = toPositiveInt(pilot && pilot.pilotID, 0);
    const identity = manufacturerIdentity.getIdentityID(pilot) ||
      (pilotID > 0 ? `legacy-pilot:${pilotID}` : null);
    const capability = pilot && pilot.productionCapability &&
      typeof pilot.productionCapability === "object"
      ? { ...pilot.productionCapability }
      : null;
    const manufacturingSlotCount = toPositiveInt(
      pilot && pilot.manufacturingSlots,
      toPositiveInt(capability && capability.slots, 0),
    );
    const researchSlotCount = toPositiveInt(
      pilot && pilot.researchSlots,
      toPositiveInt(pilot && pilot.researchCapability && pilot.researchCapability.slots, 1),
    );
    const intrinsic = pilot && pilot.intrinsicCapability &&
      typeof pilot.intrinsicCapability === "object"
      ? pilot.intrinsicCapability
      : manufacturerIdentity.buildIntrinsicCapability({
        ...pilot,
        manufacturingSlots: manufacturingSlotCount,
        researchSlots: researchSlotCount,
      });
    const storedAvailability = pilot && pilot.industryWorkAvailability &&
      typeof pilot.industryWorkAvailability === "object"
      ? { ...pilot.industryWorkAvailability }
      : pilot && pilot.workAvailability && typeof pilot.workAvailability === "object"
        ? { ...pilot.workAvailability }
        : manufacturerIdentity.buildIndustryWorkAvailability(pilot);
    // The stored stamp says where work is allowed; a running line says it is
    // happening. Only that evidence turns "unknown" into operational.
    const workAvailability = roleWorkContracts.withRunningManufacturingWork(
      storedAvailability, pilot, activeManufacturingJobs);
    const matchedJobs = (identity && activeManufacturerIDs.has(identity)) ||
      (pilotID > 0 && activePilotIDs.has(pilotID));
    return {
      manufacturerIdentityID: identity,
      authoritativeManufacturerID: manufacturerIdentity.getIdentityID(pilot) || null,
      authoritativeActorID: pilot && pilot.authoritativeActorID || null,
      pilotID: pilotID || null,
      characterID: toPositiveInt(pilot && pilot.characterID, 0) || null,
      factionID: toPositiveInt(pilot && (pilot.operatingFactionID || pilot.factionID), 0),
      corporationID: toPositiveInt(pilot && pilot.corporationID, 0),
      manufacturingSlots: manufacturingSlotCount,
      researchSlots: researchSlotCount,
      intrinsicCapability: intrinsic,
      productionCapability: capability,
      productionCapabilityBlocker: pilot && pilot.productionCapabilityBlocker || null,
      productionCapable: Boolean(intrinsic.manufacturing && intrinsic.manufacturing.capable),
      intrinsicManufacturingCapable: Boolean(
        intrinsic.manufacturing && intrinsic.manufacturing.capable,
      ),
      researchCapable: Boolean(intrinsic.research && intrinsic.research.capable),
      intrinsicallyCapable: intrinsic.capable === true,
      industryWorkAvailability: workAvailability,
      usableIndustryWork: workAvailability.available === true ||
        workAvailability.usable === true,
      workOperational: manufacturerIdentity.isWorkOperational(workAvailability),
      workAvailabilityBlocker: workAvailability.blocker || null,
      identityStatus: pilot && pilot.identityStatus || null,
      countsAsPopulation: pilot && pilot.countsAsPopulation !== false,
      busy: matchedJobs,
    };
  };
  const identityRows = uniquePilots.map(compactIdentityRow);
  // The public rollup remains one row per identity, but the census needs to
  // see preserved pending projections as well. They are joined back to the
  // authoritative row there and never become a second person.
  const uniquePilotObjects = new Set(uniquePilots);
  const pendingIdentityRows = allPilots
    .filter((pilot) => manufacturerIdentity.isMigrationPending(pilot) &&
      !uniquePilotObjects.has(pilot))
    .map(compactIdentityRow);
  const allocatedRows = identityRows.filter((row) => row.countsAsPopulation !== false);
  const intrinsicallyCapableRows = allocatedRows.filter((row) => row.intrinsicallyCapable);
  const intrinsicManufacturingRows = allocatedRows.filter((row) =>
    row.intrinsicManufacturingCapable);
  const intrinsicResearchRows = allocatedRows.filter((row) => row.researchCapable);
  const usableIndustryWorkRows = allocatedRows.filter((row) => row.usableIndustryWork);
  const workOperationalRows = allocatedRows.filter((row) => row.workOperational);
  const summary = {
    total,
    highsec,
    lowsec,
    nullsec,
    busy,
    idle: Math.max(0, total - busy),
    allocatedManufacturerIdentities: allocatedRows.length,
    intrinsicallyCapableManufacturers: intrinsicallyCapableRows.length,
    intrinsicManufacturingCapableManufacturers: intrinsicManufacturingRows.length,
    intrinsicResearchCapableManufacturers: intrinsicResearchRows.length,
    manufacturersWithUsableIndustryWork: usableIndustryWorkRows.length,
    workOperationalManufacturers: workOperationalRows.length,
    workAvailabilityBlockers: [...new Set(allocatedRows
      .map((row) => row.workAvailabilityBlocker)
      .filter(Boolean))],
    researchSkills: {
      current: total > 0 && policyID === MANUFACTURER_RESEARCH_SKILL_POLICY_ID &&
        researchProfiled === total && researchRevisionMatched === total &&
        researchTiered === total && receiptPilotCount === total && policyRevision > 0,
      policyID: policyID || null,
      policyRevision,
      appliedAtMs: toPositiveInt(receipt.appliedAtMs, 0),
      profiled: researchProfiled,
      unprofiled: Math.max(0, total - researchProfiled),
      tiers: researchTiers,
    },
  };
  // The compact rows are an internal join seam for the population census. Keep
  // them readable by that consumer without changing the public workforce
  // summary's enumerable shape for existing Monitor/API callers.
  Object.defineProperty(summary, "identityRows", {
    value: [...identityRows, ...pendingIdentityRows],
    enumerable: false,
    configurable: true,
  });
  const identityBridge = state && state.manufacturerIdentityBridge;
  if (identityBridge && typeof identityBridge === "object") {
    summary.identityBridge = {
      authoritative: identityBridge.authoritative === true,
      authoritativeCount: toPositiveInt(identityBridge.authoritativeCount, 0),
      preservedMigrationPending: toPositiveInt(identityBridge.preservedMigrationPending, 0),
      duplicateCount: toPositiveInt(identityBridge.duplicateCount, 0),
    };
  }
  return summary;
}

/**
 * What the replacement pipeline owes, and to which hulls.
 *
 * `pending` counts demand packages still open; `pendingUnits` and
 * `pendingValueISK` are what is left to deliver across them, net of whatever
 * has already arrived. A package that has received some of its items but not
 * all is `partiallyFulfilledPackages` -- worth telling apart from
 * `untouchedPackages`, because the first means freight is working and the
 * second means nothing has picked it up.
 */
function summarizeReplacementPipeline(state, nowMs = simNow()) {
  const replacements = {
    pending: 0,
    fulfilled: 0,
    pendingUnits: 0,
    pendingValueISK: 0,
    partiallyFulfilledPackages: 0,
    untouchedPackages: 0,
    pendingWithErrors: 0,
    oldestPendingAgeMs: 0,
    oldestPendingDemandID: null,
    byHull: [],
  };
  const pendingByHull = new Map();
  const demands = (state && state.replacementDemands) || {};
  for (const demandID in demands) {
    const demand = demands[demandID];
    const status = String(demand && demand.status || "");
    if (status === "fulfilled") {
      replacements.fulfilled += 1;
      continue;
    }
    if (status !== "pending") continue;
    replacements.pending += 1;
    if (String(demand.lastError || "").trim()) {
      replacements.pendingWithErrors += 1;
    }
    let fulfilledUnits = 0;
    let pendingUnits = 0;
    let pendingValueISK = 0;
    for (const item of Array.isArray(demand.requirements)
      ? demand.requirements
      : []) {
      const requested = toPositiveInt(item && item.quantity, 0);
      const fulfilled = Math.min(
        requested,
        toPositiveInt(
          demand.fulfilledQuantities &&
            demand.fulfilledQuantities[item.typeID],
          0,
        ),
      );
      const remaining = Math.max(0, requested - fulfilled);
      fulfilledUnits += fulfilled;
      pendingUnits += remaining;
      pendingValueISK += remaining * Math.max(
        0,
        toFiniteNumber(item && item.unitValueISK, 0),
      );
    }
    const ageMs = Math.max(
      0,
      nowMs - toFiniteNumber(demand.createdAtMs, nowMs),
    );
    replacements.pendingUnits += pendingUnits;
    replacements.pendingValueISK += pendingValueISK;
    if (fulfilledUnits > 0) {
      replacements.partiallyFulfilledPackages += 1;
    } else {
      replacements.untouchedPackages += 1;
    }
    if (ageMs > replacements.oldestPendingAgeMs) {
      replacements.oldestPendingAgeMs = ageMs;
      replacements.oldestPendingDemandID = demand.demandID || demandID;
    }
    const hullKey = String(toPositiveInt(demand.shipTypeID, 0) || "unknown");
    const hull = pendingByHull.get(hullKey) || {
      shipTypeID: toPositiveInt(demand.shipTypeID, 0),
      shipName: String(
        demand.shipName || `type ${demand.shipTypeID || "unknown"}`,
      ),
      pendingPackages: 0,
      pendingUnits: 0,
      pendingValueISK: 0,
      oldestPendingAgeMs: 0,
    };
    hull.pendingPackages += 1;
    hull.pendingUnits += pendingUnits;
    hull.pendingValueISK += pendingValueISK;
    hull.oldestPendingAgeMs = Math.max(hull.oldestPendingAgeMs, ageMs);
    pendingByHull.set(hullKey, hull);
  }
  replacements.pendingValueISK = roundMoney(replacements.pendingValueISK);
  replacements.byHull = [...pendingByHull.values()]
    .map((hull) => ({
      ...hull,
      pendingValueISK: roundMoney(hull.pendingValueISK),
    }))
    .sort((left, right) => (
      right.pendingPackages - left.pendingPackages ||
      right.pendingValueISK - left.pendingValueISK ||
      left.shipTypeID - right.shipTypeID
    ))
    .slice(0, 12);
  return replacements;
}

/**
 * What freight is carrying, split by whether a hull replacement is waiting on
 * it. The counters come off `state.metrics`, which is cumulative for the life
 * of the world; the `active*` numbers are counted from the jobs themselves, so
 * the two halves answer "how much has ever happened" and "how much is in
 * flight" separately.
 */
function summarizeFreightPipeline(state, nowMs = simNow()) {
  const metrics = (state && state.metrics) || {};
  const summary = {
    activeJobs: 0,
    activeUnits: 0,
    oldestActiveAgeMs: 0,
    statuses: {},
    replacementPriority: {
      activeJobs: 0,
      activeUnits: 0,
      oldestActiveAgeMs: 0,
      jobsAssigned: toPositiveInt(metrics.replacementFreightJobsAssigned, 0),
      jobsDelivered: toPositiveInt(metrics.replacementFreightJobsDelivered, 0),
      unitsAssigned: toPositiveInt(metrics.replacementFreightUnitsAssigned, 0),
      unitsDelivered: toPositiveInt(metrics.replacementFreightUnitsDelivered, 0),
      unitsDeliveredDirect:
        toPositiveInt(metrics.replacementDirectFreightUnitsDelivered, 0),
      unitsDeliveredProductionInput:
        toPositiveInt(metrics.replacementInputFreightUnitsDelivered, 0),
      activeRepositions: Math.max(
        0,
        toPositiveInt(metrics.replacementFreightRepositionsAssigned, 0) -
          toPositiveInt(metrics.replacementFreightRepositionsCompleted, 0) -
          toPositiveInt(metrics.replacementFreightRepositionsAbandoned, 0),
      ),
    },
    general: {
      activeJobs: 0,
      activeUnits: 0,
      oldestActiveAgeMs: 0,
      jobsAssigned: toPositiveInt(metrics.generalFreightJobsAssigned, 0),
      jobsDelivered: toPositiveInt(metrics.generalFreightJobsDelivered, 0),
    },
    recovery: {
      activeIssues: 0,
      detected: toPositiveInt(metrics.staleFreightJobsDetected, 0),
      routeMismatches: toPositiveInt(metrics.freightRouteMismatchesDetected, 0),
      routesRecovered: toPositiveInt(metrics.freightRoutesRecovered, 0),
      routesReplanned: toPositiveInt(metrics.freightRoutesReplanned, 0),
      schedulerWakeups: toPositiveInt(metrics.freightProgressWakeups, 0),
      deferred: toPositiveInt(metrics.freightRecoveryDeferred, 0),
      unloads: toPositiveInt(metrics.freightRecoveryUnloads, 0),
      unitsUnloaded: toPositiveInt(metrics.freightRecoveryUnitsUnloaded, 0),
      failures: toPositiveInt(metrics.freightRecoveryFailures, 0),
    },
  };
  for (const job of Object.values((state && state.jobs) || {})) {
    if (!isActiveJob(job)) continue;
    const quantity = toPositiveInt(job.quantity, 0);
    const ageMs = Math.max(
      0,
      nowMs - toFiniteNumber(job.reservedAtMs || job.createdAtMs, nowMs),
    );
    const status = String(job.status || "unknown");
    summary.activeJobs += 1;
    summary.activeUnits += quantity;
    summary.oldestActiveAgeMs = Math.max(summary.oldestActiveAgeMs, ageMs);
    summary.statuses[status] = toPositiveInt(summary.statuses[status], 0) + 1;
    const bucket = isReplacementPriority(job)
      ? summary.replacementPriority
      : summary.general;
    bucket.activeJobs += 1;
    bucket.activeUnits += quantity;
    bucket.oldestActiveAgeMs = Math.max(bucket.oldestActiveAgeMs, ageMs);
    if (
      String(job.routeRecoveryError || "").trim() ||
      String(job.freightRecoveryIssueSignature || "").trim()
    ) {
      summary.recovery.activeIssues += 1;
    }
  }
  return summary;
}

/**
 * The whole collection-level read in one walk: jobs by status, mining deposits
 * still waiting to settle, and the two demand pipelines.
 */
function summarizeRuntimeCollections(state, nowMs = simNow()) {
  const jobs = (state && state.jobs) || {};
  const jobStatuses = {};
  let activeJobs = 0;
  for (const jobID in jobs) {
    const job = jobs[jobID];
    const status = String(job && job.status || "unknown");
    jobStatuses[status] = (jobStatuses[status] || 0) + 1;
    if (isActiveJob(job)) activeJobs += 1;
  }
  const deposits = (state && state.miningDeposits) || {};
  let pendingMiningDeposits = 0;
  let heldMiningDeposits = 0;
  for (const depositID in deposits) {
    const depositStatus = String(deposits[depositID] && deposits[depositID].status || "");
    if (depositStatus === "pending") pendingMiningDeposits += 1;
    else if (depositStatus === "held") heldMiningDeposits += 1;
  }
  const replacements = summarizeReplacementPipeline(state, nowMs);
  const freight = summarizeFreightPipeline(state, nowMs);
  const campaignDemands = (state && state.campaignDemands) || {};
  const campaignSupply = { pending: 0, fulfilled: 0 };
  for (const demandID in campaignDemands) {
    const status = String(
      campaignDemands[demandID] && campaignDemands[demandID].status || "",
    );
    if (status === "pending" || status === "fulfilled") campaignSupply[status] += 1;
  }
  return {
    activeJobs,
    jobStatuses,
    pendingMiningDeposits,
    heldMiningDeposits,
    replacements,
    freight,
    campaignSupply,
  };
}

// ---------------------------------------------------------------------------
// The gather-to-build chain: LU Monitor's Industry tab.
//
// This projection needs more than `(state, nowMs)` -- it reads the catalog, the
// stock snapshot and the industry planner's station-ownership rule -- so it
// takes a `deps` bag instead. Every one of those is an explicit argument rather
// than a module-level binding, which is what makes the whole tab drivable from
// a literal. The bag rather than six positional parameters is deliberate: a
// caller passing `stockSnapshot` and `industry` the wrong way round would type
// -check fine and project silence.
//
// `stockCacheStatus` is passed in already built. It is the one input that is
// *not* a read over economy state: it describes how far the runtime's own stock
// cache has got, lives in a separate module-level bag, and means nothing to a
// caller reading persisted rows -- such a caller passes `null` and the panel
// draws the offline bar it already has.

function stockKey(stationID, typeID) {
  return `${Number(stationID)}:${Number(typeID)}`;
}

/**
 * One row out of a stock snapshot, or a zero row. The snapshot is keyed
 * `"<stationID>:<typeID>"`, and this is the only place that format is spelled
 * out -- livingEconomyRuntime imports it back rather than keeping a second copy,
 * because a stock key that disagrees by a character reads every warehouse as
 * empty.
 */
function getStockRow(stockMap, stationID, typeID) {
  return stockMap.get(stockKey(stationID, typeID)) || {
    station_id: Number(stationID),
    type_id: Number(typeID),
    quantity: 0,
    price: 0,
    initial_quantity: 0,
  };
}

// Which side of the chain a good sits on. Everything a corporation *spends*
// counts as material; everything its factories *finish* counts as product.
// Ore and ice are materials even though a miner brings them in, because
// procurement bids for them and industry consumes them.
//
// Built per call from the catalog handed in rather than frozen at module load,
// so requiring this file does not require the catalog.
function buildIndustryMaterialCategories(catalog) {
  const category = (catalog && catalog.CATEGORY) || {};
  return new Set([
    category.LOW_MINERAL,
    category.HIGH_MINERAL,
    category.ICE_PRODUCT,
    category.ORE,
    category.SALVAGE,
    category.SCRAP,
  ].map((entry) => String(entry || "")).filter(Boolean));
}

function isIndustryMaterialGood(good, materialCategories) {
  return materialCategories.has(String(good && good.category || ""));
}

function projectIndustryJob(job, nowMs) {
  return {
    jobID: String(job.jobID || ""),
    status: String(job.status || "unknown"),
    activity: String(job.activity || "manufacturing"),
    activityGroup: String(job.activityGroup || "manufacturing"),
    corporationID: toPositiveInt(job.corporationID, 0),
    stationID: toPositiveInt(job.stationID, 0),
    systemID: toPositiveInt(job.systemID, 0),
    pilotID: String(job.pilotID || ""),
    pilotName: job.pilotName ? String(job.pilotName) : null,
    productTypeID: toPositiveInt(job.productTypeID, 0),
    productTypeName: String(job.productTypeName || ""),
    blueprintName: job.blueprintName ? String(job.blueprintName) : null,
    runs: toPositiveInt(job.runs, 0),
    // A science job makes no units, so quantity is honestly zero rather than
    // borrowed from `runs`.
    quantity: toPositiveInt(job.productQuantity, 0),
    inputUnits: (Array.isArray(job.inputs) ? job.inputs : [])
      .reduce((sum, entry) => sum + toPositiveInt(entry && entry.quantity, 0), 0),
    inputValueISK: roundMoney(job.inputValueISK),
    outputValueISK: roundMoney(job.outputValueISK),
    installationQuote: job.installationQuote ? structuredClone(job.installationQuote) : null,
    installationReceipt: job.installationReceipt ? structuredClone(job.installationReceipt) : null,
    startedAtMs: toPositiveInt(job.startedAtMs, toPositiveInt(job.createdAtMs, 0)),
    endsAtMs: toPositiveInt(job.endsAtMs, 0),
    completedAtMs: toPositiveInt(job.completedAtMs, 0),
    // Negative once a job is overdue, which is the interesting case: it means a
    // completion the pulse has not managed to settle.
    remainingMs: toPositiveInt(job.endsAtMs, 0) > 0
      ? toPositiveInt(job.endsAtMs, 0) - nowMs
      : null,
    lastError: job.lastError ? String(job.lastError) : null,
  };
}

// The economy's blueprint ledger, per owner, drawn the way the client's own
// blueprint window draws yours: one row per asset, original or copy, with its
// efficiency, its runs and whether a job has it right now.
//
// Two facts the client never has to state and this one must. An asset with no
// `blueprintItemID` is one the economy *invented* at ME6/TE10 because the
// corporation holds no real original of the design -- the common case, since
// the blueprint authority describes 13 of 168 producing corporations -- and a
// reader has to be able to tell that from a researched figure. And `activity`
// says which job holds the asset, which is what the client lights up in amber.
//
// Bounded, because a corporation building at 33 stations can hold a copy per
// station per design. `total` is the count before the cut.
function projectIndustryBlueprints(state, corporationID, activeJobs, limit) {
  const blueprints = (state && state.industryBlueprints) || {};
  const activityByJobID = new Map();
  for (const job of activeJobs) {
    activityByJobID.set(String(job.jobID || ""), String(job.activity || "manufacturing"));
  }
  const rows = [];
  for (const blueprintAssetID in blueprints) {
    const blueprint = blueprints[blueprintAssetID];
    if (!blueprint || toPositiveInt(blueprint.corporationID, 0) !== corporationID) continue;
    const inUseByJobID = String(blueprint.inUseByJobID || "").trim() || null;
    rows.push({
      blueprintAssetID: String(blueprint.blueprintAssetID || blueprintAssetID),
      blueprintTypeID: toPositiveInt(blueprint.blueprintTypeID, 0),
      blueprintName: String(blueprint.blueprintName || "Blueprint"),
      productTypeID: toPositiveInt(blueprint.productTypeID, 0),
      productTypeName: String(blueprint.productTypeName || "Product"),
      original: blueprint.original === true,
      // A real, corporation-owned blueprint item behind this handle. Zero means
      // the economy invented the original, and its efficiency is an assumption.
      blueprintItemID: toPositiveInt(blueprint.blueprintItemID, 0),
      materialEfficiency: Math.max(0, Math.trunc(toFiniteNumber(blueprint.materialEfficiency, 0))),
      timeEfficiency: Math.max(0, Math.trunc(toFiniteNumber(blueprint.timeEfficiency, 0))),
      // Null on an original: it has no run count to run out of.
      runsRemaining: blueprint.original === true
        ? null
        : toPositiveInt(blueprint.runsRemaining, 0),
      stationID: toPositiveInt(blueprint.stationID, 0),
      systemID: toPositiveInt(blueprint.systemID, 0),
      inUseByJobID,
      activity: inUseByJobID ? (activityByJobID.get(inUseByJobID) || null) : null,
      updatedAtMs: toPositiveInt(blueprint.updatedAtMs, toPositiveInt(blueprint.createdAtMs, 0)),
    });
  }
  // Name, then originals before their copies, then the fullest copy first --
  // which is the order the eye wants when the question is "do we still have
  // runs of this".
  rows.sort((left, right) => (
    left.blueprintName.localeCompare(right.blueprintName) ||
    Number(right.original) - Number(left.original) ||
    toPositiveInt(right.runsRemaining, 0) - toPositiveInt(left.runsRemaining, 0) ||
    left.stationID - right.stationID
  ));
  return { rows: rows.slice(0, limit), total: rows.length };
}

function projectMiningDeposit(deposit, catalog) {
  const getGood = (typeID) => (catalog && catalog.getGood(typeID)) || {};
  return {
    depositID: String(deposit.depositID || ""),
    status: String(deposit.status || "unknown"),
    // "custody" for a hireling crew's sealed hold, otherwise the miner-flight
    // source. Which of the two paths brought the ore in is the first thing you
    // want to know when a corporation's ore total looks wrong.
    source: String(deposit.source || "unknown"),
    assignedFlightID: String(deposit.assignedFlightID || ""),
    // A custody delivery has no flight: its miners are a managed NPC fleet in a
    // real scene rather than a living-universe flight row, so this is the only
    // handle on who brought it in. The two paths must be told apart, or a
    // hireling crew's ore reads as a flight that has gone missing.
    sourceFleetID: toPositiveInt(deposit.sourceFleetID, 0),
    sourceSystemID: toPositiveInt(deposit.sourceSystemID, 0),
    arrivalStationID: toPositiveInt(deposit.arrivalStationID, 0),
    destinationStationID: toPositiveInt(deposit.destinationStationID, 0),
    ore: (Array.isArray(deposit.ore) ? deposit.ore : []).map((entry) => ({
      typeID: toPositiveInt(entry && entry.typeID, 0),
      typeName: String(getGood(entry && entry.typeID).name || `Type ${entry && entry.typeID}`),
      quantity: toPositiveInt(entry && entry.quantity, 0),
    })),
    oreUnits: toPositiveInt(deposit.oreUnits, 0),
    oreVolumeM3: toFiniteNumber(deposit.oreVolumeM3, 0),
    refineryEfficiency: toFiniteNumber(deposit.refineryEfficiency, 0),
    createdAtMs: toPositiveInt(deposit.createdAtMs, 0),
    lastUpdatedAtMs: toPositiveInt(deposit.lastUpdatedAtMs, 0),
  };
}

/**
 * Every economy station grouped by the corporation that owns it.
 *
 * Ownership comes from `industry.getStationCorporationID` -- the same function
 * that stamps `corporationID` onto every job -- so a station's stock and the
 * jobs run at it can never be attributed to two different owners.
 */
function listCorporationStations(catalog, industry) {
  const byCorporation = new Map();
  for (const station of catalog.STATIONS) {
    const corporationID = toPositiveInt(industry.getStationCorporationID(station), 0);
    if (corporationID <= 0) continue;
    if (!byCorporation.has(corporationID)) byCorporation.set(corporationID, []);
    byCorporation.get(corporationID).push({
      stationID: toPositiveInt(station.stationID, 0),
      systemID: toPositiveInt(station.systemID, 0),
      name: String(station.name || `Station ${station.stationID}`),
      hubTier: String(station.hubTier || "local"),
      archetype: station.archetype ? String(station.archetype) : null,
    });
  }
  // The headquarters, as far as the economy can tell: the highest-tier station
  // the corporation owns, ties broken by station ID so the choice is stable
  // across polls. The corporation table's own `stationID` is the real answer and
  // the operator tool prefers it when it has one.
  const hubRank = { regional: 4, border: 3, satellite: 2, resource: 1, frontier: 1, local: 0 };
  for (const stations of byCorporation.values()) {
    stations.sort((left, right) => (
      (hubRank[right.hubTier] || 0) - (hubRank[left.hubTier] || 0) ||
      left.stationID - right.stationID
    ));
  }
  return byCorporation;
}

// One corporation's stock, split into what it spends and what it has finished.
// Rows with no stock and no target are dropped: a station that was never asked
// to hold Megacyte holding none of it is not a finding.
function collectCorporationStock(stations, catalog, stockSnapshot, materialCategories) {
  const materials = new Map();
  const products = new Map();
  for (const stationEntry of stations) {
    const station = catalog.getStation(stationEntry.stationID);
    if (!station) continue;
    for (const good of catalog.GOODS) {
      const target = toPositiveInt(catalog.getTargetQuantity(station, good), 0);
      const quantity = toPositiveInt(
        getStockRow(stockSnapshot, station.stationID, good.typeID).quantity, 0,
      );
      if (target <= 0 && quantity <= 0) continue;
      const bucket = isIndustryMaterialGood(good, materialCategories) ? materials : products;
      const row = bucket.get(good.typeID) || {
        typeID: good.typeID,
        typeName: String(good.name || `Type ${good.typeID}`),
        category: String(good.category || "unknown"),
        quantity: 0,
        target: 0,
        valueISK: 0,
        stations: 0,
      };
      row.quantity += quantity;
      row.target += target;
      row.valueISK = roundMoney(row.valueISK + (quantity * toFiniteNumber(good.priceAnchor, 0)));
      if (quantity > 0) row.stations += 1;
      bucket.set(good.typeID, row);
    }
  }
  const sortRows = (rows) => [...rows.values()].sort((left, right) => (
    right.valueISK - left.valueISK || left.typeName.localeCompare(right.typeName)
  ));
  return { materials: sortRows(materials), products: sortRows(products) };
}

function summarizeStockRows(rows) {
  let units = 0;
  let valueISK = 0;
  let target = 0;
  let stocked = 0;
  for (const row of rows) {
    units += row.quantity;
    valueISK += row.valueISK;
    target += row.target;
    if (row.quantity > 0) stocked += 1;
  }
  return {
    types: rows.length,
    typesStocked: stocked,
    units,
    valueISK: roundMoney(valueISK),
    targetUnits: target,
    // Capped per type before it is summed, so one overstocked mineral cannot
    // report a corporation as fully supplied while six others sit empty.
    fillPercent: target > 0
      ? Math.round(rows.reduce(
        (sum, row) => sum + Math.min(row.target, row.quantity), 0,
      ) * 100 / target)
      : 100,
  };
}

/**
 * The gather-to-build chain, one row per corporation that owns an economy
 * station, plus the full detail for one corporation when asked for it.
 *
 * `deps` carries the four reads this needs and nothing else:
 *
 * - `state` -- livingEconomyRuntime's `runtimeState`, for `industryJobs`,
 *   `miningDeposits`, `replacementDemands` and `metrics`.
 * - `catalog` -- `STATIONS`, `GOODS`, `CATEGORY`, `getStation`, `getGood` and
 *   `getTargetQuantity`.
 * - `industry` -- `getStationCorporationID` and `getStatus(state, nowMs)`.
 * - `stockSnapshot` -- a `Map` in `getStockRow`'s key format.
 *
 * plus two optional ones: `stockCacheStatus`, reported verbatim, and `enabled`,
 * which is the config gate rather than anything about the state.
 *
 * `options.corporationID` selects the detail. `options.buildLogLimit`,
 * `options.activeLimit` and `options.depositLimit` bound the three lists; the
 * defaults are a screenful each.
 */
function getCorporationIndustryProjectionLegacy(deps = {}, options = {}) {
  const {
    state = {},
    catalog,
    industry,
    stockSnapshot = new Map(),
    stockCacheStatus = null,
    enabled = true,
  } = deps;
  const nowMs = toPositiveInt(options.nowMs, simNow());
  if (enabled !== true) {
    return {
      running: false,
      reason: "the living economy is off -- set xeve.livingEconomyEnabled",
      serverTime: nowMs,
      corporations: [],
      detail: null,
    };
  }
  const wantedCorporationID = toPositiveInt(options.corporationID, 0);
  const buildLogLimit = Math.max(1, Math.min(500, toPositiveInt(options.buildLogLimit, 50)));
  const activeLimit = Math.max(1, Math.min(500, toPositiveInt(options.activeLimit, 50)));
  const depositLimit = Math.max(1, Math.min(500, toPositiveInt(options.depositLimit, 50)));
  const blueprintLimit = Math.max(1, Math.min(2_000, toPositiveInt(options.blueprintLimit, 500)));
  const materialCategories = buildIndustryMaterialCategories(catalog);

  const stationsByCorporation = listCorporationStations(catalog, industry);
  const stationOwnerByStationID = new Map();
  for (const [corporationID, stations] of stationsByCorporation) {
    for (const station of stations) stationOwnerByStationID.set(station.stationID, corporationID);
  }

  // One walk of the job table for every corporation's counters, rather than a
  // filter per corporation: on a played world this is 500 completed jobs plus
  // the active ones, and there are over a hundred station-owning corporations.
  const jobRollup = new Map();
  const dayAgoMs = nowMs - (24 * 60 * 60 * 1_000);
  const activeJobs = [];
  const completedJobs = [];
  for (const jobID in state.industryJobs || {}) {
    const job = state.industryJobs[jobID];
    if (!job) continue;
    const corporationID = toPositiveInt(job.corporationID, 0);
    const rollup = jobRollup.get(corporationID) || {
      activeJobs: 0, unitsBuiltLastDay: 0, jobsBuiltLastDay: 0, jobsCompleted: 0, stalledJobs: 0,
    };
    const status = String(job.status || "");
    if (isActiveIndustryJob(job)) {
      rollup.activeJobs += 1;
      if (job.lastError) rollup.stalledJobs += 1;
      if (corporationID === wantedCorporationID) activeJobs.push(job);
    } else if (status === "completed") {
      rollup.jobsCompleted += 1;
      if (toPositiveInt(job.completedAtMs, 0) >= dayAgoMs) {
        rollup.jobsBuiltLastDay += 1;
        rollup.unitsBuiltLastDay += toPositiveInt(job.productQuantity, 0);
      }
      if (corporationID === wantedCorporationID) completedJobs.push(job);
    }
    jobRollup.set(corporationID, rollup);
  }

  // Deposits are attributed by the station the ore landed at, which is the only
  // corporation link the deposit itself carries. Who mined it is a flight, and
  // the operator tool joins that on from the living universe.
  const depositRollup = new Map();
  const deposits = [];
  for (const depositID in state.miningDeposits || {}) {
    const deposit = state.miningDeposits[depositID];
    if (!deposit || deposit.tombstone === true) continue; // a root-guard tombstone is an ID marker, not a deposit
    const corporationID = toPositiveInt(
      stationOwnerByStationID.get(toPositiveInt(deposit.destinationStationID, 0)), 0,
    );
    const rollup = depositRollup.get(corporationID) || {
      deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0,
    };
    rollup.deposits += 1;
    if (String(deposit.status || "") === "pending") rollup.pendingDeposits += 1;
    rollup.oreUnits += toPositiveInt(deposit.oreUnits, 0);
    rollup.oreVolumeM3 += toFiniteNumber(deposit.oreVolumeM3, 0);
    depositRollup.set(corporationID, rollup);
    if (corporationID === wantedCorporationID) deposits.push(deposit);
  }

  const emptyJobRollup = {
    activeJobs: 0, unitsBuiltLastDay: 0, jobsBuiltLastDay: 0, jobsCompleted: 0, stalledJobs: 0,
  };
  const emptyDepositRollup = { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 };
  const corporations = [...stationsByCorporation.entries()].map(([corporationID, stations]) => {
    const stock = collectCorporationStock(
      stations, catalog, stockSnapshot, materialCategories,
    );
    return {
      corporationID,
      stations,
      stationCount: stations.length,
      // The economy's own guess at the headquarters. See listCorporationStations.
      hqStationID: stations.length > 0 ? stations[0].stationID : 0,
      materials: summarizeStockRows(stock.materials),
      products: summarizeStockRows(stock.products),
      ...(jobRollup.get(corporationID) || emptyJobRollup),
      gathering: depositRollup.get(corporationID) || emptyDepositRollup,
    };
  }).sort((left, right) => (
    right.products.valueISK - left.products.valueISK || left.corporationID - right.corporationID
  ));

  let detail = null;
  if (wantedCorporationID > 0) {
    const stations = stationsByCorporation.get(wantedCorporationID) || [];
    const stock = collectCorporationStock(
      stations, catalog, stockSnapshot, materialCategories,
    );
    detail = {
      corporationID: wantedCorporationID,
      // A corporation with no economy station is not an error: most of the
      // cluster's corporations own none, and saying so beats an empty page.
      known: stations.length > 0,
      stations,
      materials: stock.materials,
      products: stock.products,
      building: activeJobs
        .sort((left, right) => (
          toFiniteNumber(left.endsAtMs, Number.MAX_SAFE_INTEGER) -
          toFiniteNumber(right.endsAtMs, Number.MAX_SAFE_INTEGER)
        ))
        .slice(0, activeLimit)
        .map((job) => projectIndustryJob(job, nowMs)),
      built: completedJobs
        .sort((left, right) => (
          toFiniteNumber(right.completedAtMs, 0) - toFiniteNumber(left.completedAtMs, 0)
        ))
        .slice(0, buildLogLimit)
        .map((job) => projectIndustryJob(job, nowMs)),
      gathered: deposits
        .sort((left, right) => (
          toFiniteNumber(right.createdAtMs, 0) - toFiniteNumber(left.createdAtMs, 0)
        ))
        .slice(0, depositLimit)
        .map((deposit) => projectMiningDeposit(deposit, catalog)),
      gatheredByOre: (() => {
        const byType = new Map();
        for (const deposit of deposits) {
          for (const entry of Array.isArray(deposit.ore) ? deposit.ore : []) {
            const typeID = toPositiveInt(entry && entry.typeID, 0);
            if (typeID <= 0) continue;
            const row = byType.get(typeID) || {
              typeID,
              typeName: String((catalog.getGood(typeID) || {}).name || `Type ${typeID}`),
              units: 0,
              deposits: 0,
              pendingUnits: 0,
            };
            row.units += toPositiveInt(entry.quantity, 0);
            row.deposits += 1;
            if (String(deposit.status || "") === "pending") {
              row.pendingUnits += toPositiveInt(entry.quantity, 0);
            }
            byType.set(typeID, row);
          }
        }
        return [...byType.values()].sort((left, right) => right.units - left.units);
      })(),
      demands: Object.values(state.replacementDemands || {})
        .filter((demand) => (
          toPositiveInt(
            stationOwnerByStationID.get(toPositiveInt(demand && demand.stationID, 0)), 0,
          ) === wantedCorporationID
        ))
        .sort((left, right) => (
          toFiniteNumber(right.createdAtMs, 0) - toFiniteNumber(left.createdAtMs, 0)
        ))
        .slice(0, buildLogLimit)
        .map((demand) => ({
          demandID: String(demand.demandID || ""),
          status: String(demand.status || "unknown"),
          shipName: String(demand.shipName || ""),
          shipTypeID: toPositiveInt(demand.shipTypeID, 0),
          stationID: toPositiveInt(demand.stationID, 0),
          requestedUnits: toPositiveInt(demand.requestedUnits, 0),
          fulfilledUnits: Object.values(demand.fulfilledQuantities || {})
            .reduce((sum, quantity) => sum + toPositiveInt(quantity, 0), 0),
          createdAtMs: toPositiveInt(demand.createdAtMs, 0),
          encounterID: demand.encounterID ? String(demand.encounterID) : null,
          // The pair a demand is de-duplicated by, and so the pair a loss-log
          // row joins to it on; and what replacing the hull and its fitting
          // costs, which is the economy's own number and not a market guess.
          actorID: demand.actorID ? String(demand.actorID) : null,
          valueISK: roundMoney(demand.valueISK),
        })),
    };
    const blueprints = projectIndustryBlueprints(
      state, wantedCorporationID, activeJobs, blueprintLimit,
    );
    detail.blueprints = blueprints.rows;
    detail.blueprintCount = blueprints.total;
  }

  const industryStatus = industry.getStatus(state, nowMs) || {};
  const metrics = state.metrics || {};
  return {
    running: true,
    serverTime: nowMs,
    // A warming stock cache reports zero for stock it has not read yet, so the
    // panel has to be able to say "not all of this is in yet" rather than
    // drawing an empty warehouse.
    stockCache: stockCacheStatus,
    totals: {
      corporations: corporations.length,
      stations: stationOwnerByStationID.size,
      activeJobs: toPositiveInt(industryStatus.activeJobs, 0),
      jobsCompleted: toPositiveInt(industryStatus.jobsCompleted, 0),
      outputUnitsProduced: toFiniteNumber(industryStatus.outputUnitsProduced, 0),
      inputUnitsConsumed: toFiniteNumber(industryStatus.inputUnitsConsumed, 0),
      workforce: industryStatus.workforce || null,
      blueprints: industryStatus.blueprints || null,
      // Where research is grinding every original to. The panel draws
      // efficiency as progress toward this rather than as a fraction of ten,
      // and it must not have to know the planner's constants to do it.
      blueprintTargets: {
        materialEfficiency: toPositiveInt(industry.BLUEPRINT_TARGET_ME, 8),
        timeEfficiency: toPositiveInt(industry.BLUEPRINT_TARGET_TE, 16),
      },
      oreUnitsMined: toFiniteNumber(metrics.oreUnitsMined, 0),
      miningRuns: toFiniteNumber(metrics.miningRuns, 0),
      mineralUnitsRefined: toFiniteNumber(metrics.mineralUnitsRefined, 0),
      pendingMiningDeposits: Object.values(state.miningDeposits || {})
        .filter((deposit) => String(deposit && deposit.status || "") === "pending").length,
    },
    corporations,
    detail,
  };
}

/**
 * What replacing each lost hull costs, for every corporation in one pass over
 * `state.replacementDemands`. Keyed `<encounterID>:<actorID>` -- the pair a
 * demand is de-duplicated by, and so the pair a loss-log row joins on. A demand
 * recorded without an actor is keyed `<encounterID>:`, and a caller joining a
 * loss tries its actor first and that second, as the per-corporation join in
 * LU Monitor does. Unlike getIndustryProjection's `detail.demands`, this is not
 * capped at `buildLogLimit`, so an older loss still finds its cost.
 */
function listReplacementCostsByLoss(state, replacementNeedsByDemandID) {
  const byLoss = new Map();
  for (const demandID in (state && state.replacementDemands) || {}) {
    const demand = state.replacementDemands[demandID];
    if (!demand || !demand.encounterID) continue;
    const key = `${demand.encounterID}:${demand.actorID ? String(demand.actorID) : ""}`;
    const previous = byLoss.get(key);
    // Two demands for one loss is a data fault, not a case to average: the
    // newer one is what the economy is working on.
    if (previous && previous.createdAtMs >= toPositiveInt(demand.createdAtMs, 0)) continue;
    byLoss.set(key, {
      demandID: String(demand.demandID || demandID),
      status: String(demand.status || "unknown"),
      valueISK: roundMoney(demand.valueISK),
      requestedUnits: toPositiveInt(demand.requestedUnits, 0),
      fulfilledUnits: Object.values(demand.fulfilledQuantities || {})
        .reduce((sum, quantity) => sum + toPositiveInt(quantity, 0), 0),
      createdAtMs: toPositiveInt(demand.createdAtMs, 0),
      ...(replacementNeedsByDemandID?.has(demand.demandID) ? (() => {
        const current = replacementNeedsByDemandID.get(demand.demandID);
        return { pilotIssued: current.pilotIssued, currentNeed: current.currentNeed,
          stage: current.stage, stockCreditedAtMs: current.stockCreditedAtMs || 0 };
      })() : {}),
    });
  }
  return byLoss;
}

function factionIndustryHelpers() {
  return {
    buildIndustryMaterialCategories,
    isActiveIndustryJob,
    isIndustryMaterialGood,
    projectIndustryJob,
    projectMiningDeposit,
  };
}

function buildFactionIndustryIndex(deps = {}, options = {}) {
  return factionIndustry.buildFactionIndustryIndex(deps, options, factionIndustryHelpers());
}

// #578: the same build as a generator (pauses between slices) and the driver that runs it in time slices.
function buildFactionIndustryIndexSteps(deps = {}, options = {}) {
  return factionIndustry.buildFactionIndustryIndexSteps(deps, options, factionIndustryHelpers());
}

function selectFactionIndustry(index, options = {}) {
  return factionIndustry.selectFactionIndustry(index, options, factionIndustryHelpers());
}

function getIndustryProjection(deps = {}, options = {}) {
  return factionIndustry.getIndustryProjection(deps, options, factionIndustryHelpers());
}

module.exports = {
  ACTIVE_INDUSTRY_JOB_STATES,
  ACTIVE_JOB_STATES,
  buildIndustryMaterialCategories,
  buildFactionIndustryIndex,
  buildFactionIndustryIndexSteps,
  runIndexBuildSliced: factionIndustry.runIndexBuildSliced,
  canonicalIndustryFactions: factionIndustry.canonicalFactionRows,
  factionIndustryContractRevision: factionIndustry.PROJECTION_CONTRACT_REVISION,
  collectCorporationStock,
  getIndustryProjection,
  listReplacementCostsByLoss,
  getCorporationIndustryProjectionLegacy,
  getStockRow,
  getPriorityDemandClasses,
  getReplacementPriorityUnits,
  isActiveIndustryJob,
  isActiveJob,
  isIndustryMaterialGood,
  isReplacementPriority,
  listCorporationStations,
  projectIndustryBlueprints,
  projectIndustryJob,
  projectMiningDeposit,
  roundMoney,
  roundPrice,
  selectFactionIndustry,
  stockKey,
  summarizeFreightPipeline,
  summarizeIndustryBlueprints,
  listIndustrialists,
  summarizeIndustryWorkforce,
  summarizeReplacementPipeline,
  summarizeRuntimeCollections,
  summarizeStockRows,
  toFiniteNumber,
  toPositiveInt,
};
