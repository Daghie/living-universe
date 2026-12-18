"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const worldData = require(path.join(__dirname, "../../worldData"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const livingCoverage = require(path.join(__dirname, "./livingUniverseCoverage"));
const livingAffiliations = require(path.join(__dirname, "./livingUniverseAffiliations"));
const factionPlacement = require(path.join(__dirname, "./livingFactionPlacementPolicy"));
const empireEmployers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const { stableHash32 } = require(path.join(__dirname, "./livingDeterminism"));
const inspector = require(path.join(__dirname, "./livingEconomyInspector"));
const roleWorkContracts = require(path.join(__dirname, "./livingRoleWorkContracts"));
const manufacturerResearchSkillPolicy = require(path.join(
  __dirname,
  "./manufacturerResearchSkillPolicy",
));
const manufacturerIdentity = require(path.join(
  __dirname,
  "./manufacturerIndustryIdentityBridge",
));
const log = require(path.join(__dirname, "../../../utils/logger"));

const PILOT_ID_BASE = 2_126_000_000;
const EMPLOYER_POLICY_REVISION = 3;
const ACTIVE_INDUSTRY_JOB_STATES = new Set(["reserving", "running", "output_pending"]);
const SKILL = Object.freeze({
  INDUSTRY: 3380,
  MASS_PRODUCTION: 3387,
  ADVANCED_INDUSTRY: 3388,
  SCIENCE: 3402,
  RESEARCH: 3403,
  LABORATORY_OPERATION: 3406,
  METALLURGY: 3409,
  ADVANCED_LABORATORY_OPERATION: 24624,
  ADVANCED_MASS_PRODUCTION: 24625,
  // The refining pair. Every station in the economy reprocesses ore now, and
  // an NPC refinery's yield used to be one number in a config file precisely
  // because nobody on the payroll had a refining skill to read.
  REPROCESSING: 3385,
  REPROCESSING_EFFICIENCY: 3389,
});

const GIVEN_NAMES = Object.freeze([
  "Alden", "Anika", "Bren", "Cerys", "Daichi", "Elara", "Farid", "Greta",
  "Harlan", "Inez", "Joon", "Kaori", "Leif", "Mara", "Nadia", "Orin",
  "Priya", "Quinn", "Ravi", "Sable", "Tarin", "Uma", "Viktor", "Wren",
  "Xia", "Yara", "Zane", "Cassian", "Mei", "Oskar", "Rina", "Tomas",
]);
const FAMILY_NAMES = Object.freeze([
  "Aalto", "Bashir", "Chen", "Dall", "Escher", "Fujita", "Galen", "Havel",
  "Ishikawa", "Jensen", "Kade", "Laghari", "Mori", "Novak", "Ortega", "Pahl",
  "Qureshi", "Renn", "Sato", "Tal", "Ueda", "Voss", "Wei", "Yarrow",
  "Zoric", "Kest", "Malkov", "Nayar", "Okafor", "Petrov", "Rhee", "Solari",
]);
const MIDDLE_INITIALS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

let lastResearchSkillPolicyError = null;
let stationByIDCache = null;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getSecurity(station) {
  const authored = Number(station && station.security);
  if (Number.isFinite(authored)) return authored;
  const row = worldData.getStationByID(station && station.stationID) || {};
  return toFiniteNumber(row.security, 0);
}

function getSecurityBand(station) {
  return securityBands.classifySecurityStatus(getSecurity(station));
}

function getCorporationID(station) {
  const authored = toPositiveInt(station && station.corporationID, 0);
  if (authored > 0) return authored;
  const row = worldData.getStationByID(station && station.stationID) || {};
  return toPositiveInt(row.corporationID || row.ownerID, 0);
}

function getStationFactionID(station) {
  return toPositiveInt(livingAffiliations.getStationFactionID(station) || station?.factionID, 0);
}

function canonicalEmployerForCorporation(corporationID, fallbackFactionID = 0, fallbackRaceID = 0) {
  const corporation = livingCoverage.getCoveredCorporation(corporationID) ||
    livingAffiliations.CORPORATIONS[toPositiveInt(corporationID, 0)] || null;
  return {
    corporationID: toPositiveInt(corporation?.corporationID, toPositiveInt(corporationID, 0)),
    factionID: toPositiveInt(corporation?.factionID, fallbackFactionID),
    raceID: toPositiveInt(corporation?.raceID, fallbackRaceID),
  };
}

function getStationRaceID(station) {
  const faction = livingAffiliations.getRegionalFaction(
    station,
    worldData.getSolarSystemByID(station && (station.systemID || station.solarSystemID)),
  );
  return toPositiveInt(faction?.raceID || station?.raceID || station?.stationRaceID, 0);
}

function industryEmployerForFaction(factionID, fallbackCorporationID = 0) {
  return factionPlacement.rolePolicy(factionID, "manufacturer")?.corporationID ||
    (empireEmployers.forSpecialty(factionID, "industry")?.corporationID || fallbackCorporationID);
}

function buildSkills(seed, securityBand) {
  const seasonedChance = securityBand === "nullsec" ? 76 : securityBand === "lowsec" ? 62 : 38;
  const seasoned = (stableHash32(seed, "seasoned") % 100) < seasonedChance;
  const specialist = (stableHash32(seed, "specialist") % 100) < 28;
  const industry = seasoned ? 5 : 3 + (stableHash32(seed, "industry") % 2);
  const science = seasoned ? 5 : 3 + (stableHash32(seed, "science") % 2);
  return {
    [SKILL.INDUSTRY]: industry,
    [SKILL.ADVANCED_INDUSTRY]: seasoned ? 4 : 2,
    [SKILL.MASS_PRODUCTION]: seasoned ? 5 : 3,
    [SKILL.ADVANCED_MASS_PRODUCTION]: seasoned ? 3 + (specialist ? 1 : 0) : 0,
    [SKILL.SCIENCE]: science,
    [SKILL.RESEARCH]: seasoned ? 4 : 3,
    [SKILL.METALLURGY]: seasoned ? 4 : 3,
    [SKILL.LABORATORY_OPERATION]: seasoned ? 5 : 3,
    [SKILL.ADVANCED_LABORATORY_OPERATION]: seasoned ? 3 + (specialist ? 1 : 0) : 0,
    [SKILL.REPROCESSING]: seasoned ? 5 : 3 + (stableHash32(seed, "reprocessing") % 2),
    [SKILL.REPROCESSING_EFFICIENCY]: seasoned ? 4 + (specialist ? 1 : 0) : 2,
  };
}

function skillLevel(pilot, skillTypeID) {
  return Math.max(0, Math.min(5, Math.trunc(Number(
    pilot && pilot.skills && pilot.skills[String(skillTypeID)],
  ) || 0)));
}

function manufacturingSlots(pilot) {
  return 1 + skillLevel(pilot, SKILL.MASS_PRODUCTION) +
    skillLevel(pilot, SKILL.ADVANCED_MASS_PRODUCTION);
}

function scienceSlots(pilot) {
  return 1 + skillLevel(pilot, SKILL.LABORATORY_OPERATION) +
    skillLevel(pilot, SKILL.ADVANCED_LABORATORY_OPERATION);
}

function ensureState(economyState) {
  if (!economyState.industryPilots || typeof economyState.industryPilots !== "object") {
    economyState.industryPilots = {};
  }
  economyState.nextIndustryPilotNumber = Math.max(
    1,
    toPositiveInt(economyState.nextIndustryPilotNumber, 1),
  );
  if (!economyState.metrics || typeof economyState.metrics !== "object") {
    economyState.metrics = {};
  }
  return economyState.industryPilots;
}

function getStationByIDMap() {
  if (!stationByIDCache) {
    stationByIDCache = new Map(
      catalog.STATIONS.map((station) => [Number(station.stationID), station]),
    );
  }
  return stationByIDCache;
}

function isEligibleStationEmployer(station) {
  const factionID = getStationFactionID(station);
  return Boolean(
    station &&
    getCorporationID(station) > 0 &&
    livingCoverage.isCoveredFactionID(factionID),
  );
}

function isEligiblePilotEmployer(pilot) {
  if (pilot && pilot.employerPolicyGrandfathered === true) return Number(pilot.stationID) > 0;
  const station = getStationByIDMap().get(Number(pilot && pilot.stationID));
  const corporationID = toPositiveInt(pilot && pilot.corporationID, 0);
  const factionID = toPositiveInt(pilot && (pilot.operatingFactionID || pilot.factionID), 0);
  const specialized = empireEmployers.getEmployer(corporationID);
  if (specialized) return specialized.specialty === "industry" && specialized.factionID === factionID &&
    (!station || getStationFactionID(station) === factionID);
  if (!station || !getCorporationID(station) || !getStationFactionID(station)) {
    return corporationID > 0 && livingCoverage.isCoveredFactionID(factionID);
  }
  return Boolean(
    isEligibleStationEmployer(station) &&
    (corporationID === getCorporationID(station) ||
      corporationID === toPositiveInt(pilot && pilot.canonicalEmployerCorporationID, 0)),
  );
}

function collectReferencedPilotIDs(economyState) {
  const referenced = new Set();
  for (const job of Object.values(economyState.industryJobs || {})) {
    if (!ACTIVE_INDUSTRY_JOB_STATES.has(String(job && job.status || ""))) continue;
    const pilotID = toPositiveInt(job && job.pilotID, 0);
    if (pilotID) referenced.add(pilotID);
  }
  for (const workflow of Object.values(economyState.manufacturerResearchWorkflows || {})) {
    for (const leg of Object.values(workflow && workflow.legs || {})) {
      const pilotID = toPositiveInt(leg && leg.pilotID, 0);
      if (pilotID) referenced.add(pilotID);
    }
  }
  return referenced;
}

// Employer policy is metadata migration. The operating station, corporation and
// faction on an existing worker are custody and geography, so they remain
// unchanged when the current policy chooses a different specialist employer.
// Active jobs, reservations, standing receipts and research legs keep resolving
// against that grandfathered row.
function reconcileEmployerPolicy(economyState) {
  const pilots = ensureState(economyState);
  economyState.empireEmployerRevision = empireEmployers.REVISION;
  const referenced = collectReferencedPilotIDs(economyState);
  let deferred = 0;
  let metadataChanged = false;
  let grandfathered = 0;
  for (const pilot of Object.values(pilots)) {
    const pilotID = toPositiveInt(pilot && pilot.pilotID, 0);
    // A saved workplace need not be a current regional production hub. Resolve
    // its real station before repairing affiliation metadata for its worker.
    const stationID = Number(pilot && pilot.stationID);
    const station = getStationByIDMap().get(stationID) || worldData.getStationByID(stationID);
    const operatingFactionID = getStationFactionID(station) ||
      toPositiveInt(pilot && (pilot.operatingFactionID || pilot.factionID), 0);
    const operatingRaceID = getStationRaceID(station) || toPositiveInt(pilot && pilot.raceID, 0);
    const existingEmployerID = toPositiveInt(
      pilot && (pilot.canonicalEmployerCorporationID || pilot.corporationID), 0,
    );
    const canonicalEmployer = canonicalEmployerForCorporation(
      existingEmployerID,
      operatingFactionID || toPositiveInt(pilot && pilot.factionID, 0),
      operatingRaceID || toPositiveInt(pilot && pilot.raceID, 0),
    );
    const canonicalFactionID = toPositiveInt(
      pilot && pilot.canonicalEmployerFactionID,
      canonicalEmployer.factionID,
    );
    const canonicalCorporationID = canonicalEmployer.corporationID ||
      industryEmployerForFaction(canonicalFactionID, existingEmployerID);
    const before = JSON.stringify([
      pilot.operatingFactionID, pilot.operatingRaceID,
      pilot.canonicalEmployerRaceID,
      pilot.canonicalEmployerFactionID, pilot.canonicalEmployerCorporationID,
      pilot.employerPolicyRevision, pilot.employerPolicyGrandfathered,
    ]);
    pilot.operatingFactionID = operatingFactionID;
    pilot.operatingRaceID = operatingRaceID;
    pilot.canonicalEmployerRaceID = canonicalEmployer.raceID;
    pilot.canonicalEmployerFactionID = canonicalFactionID;
    pilot.canonicalEmployerCorporationID = canonicalCorporationID;
    pilot.employerPolicyRevision = EMPLOYER_POLICY_REVISION;
    const stationEligible = Boolean(station && isEligibleStationEmployer(station));
    const preservesExistingEmployer = stationEligible &&
      (toPositiveInt(pilot.corporationID, 0) === getCorporationID(station) ||
        toPositiveInt(pilot.corporationID, 0) === canonicalCorporationID ||
        toPositiveInt(pilot.corporationID, 0) === industryEmployerForFaction(operatingFactionID, 0));
    if (!preservesExistingEmployer) {
      pilot.employerPolicyGrandfathered = true;
      grandfathered += 1;
      if (referenced.has(pilotID) || pilot.researchReservation || pilot.researchPresence) deferred += 1;
    } else {
      delete pilot.employerPolicyRetirementPending;
    }
    const after = JSON.stringify([
      pilot.operatingFactionID, pilot.operatingRaceID,
      pilot.canonicalEmployerRaceID,
      pilot.canonicalEmployerFactionID, pilot.canonicalEmployerCorporationID,
      pilot.employerPolicyRevision, pilot.employerPolicyGrandfathered,
    ]);
    metadataChanged ||= before !== after;
  }
  if (metadataChanged) {
    economyState.manufacturerResearchProjectionRevision =
      Math.max(0, Math.trunc(Number(economyState.manufacturerResearchProjectionRevision) || 0)) + 1;
  }
  economyState.industryWorkforceEmployerPolicyRevision = EMPLOYER_POLICY_REVISION;
  return {
    applied: metadataChanged,
    removed: 0,
    removedPilotIDs: [],
    deferred,
    grandfathered,
    total: Object.keys(pilots).length,
  };
}

function makePilot(economyState, station, index, nowMs, career = "manufacturer") {
  const number = economyState.nextIndustryPilotNumber++;
  const seed = stableHash32("industry-pilot", station.stationID, index + 1);
  const securityBand = getSecurityBand(station);
  const pilotID = PILOT_ID_BASE + number;
  // Walk a 32x26x32 name space so a universe-scale workforce receives unique
  // combinations without the conspicuous repeated-name clusters
  // that made the original ambient population feel generated.
  const nameSpace = GIVEN_NAMES.length * MIDDLE_INITIALS.length * FAMILY_NAMES.length;
  const nameIndex = (((number - 1) * 641) + 173) % nameSpace;
  const given = GIVEN_NAMES[nameIndex % GIVEN_NAMES.length];
  const middle = MIDDLE_INITIALS[
    Math.floor(nameIndex / GIVEN_NAMES.length) % MIDDLE_INITIALS.length
  ];
  const family = FAMILY_NAMES[
    Math.floor(nameIndex / (GIVEN_NAMES.length * MIDDLE_INITIALS.length)) % FAMILY_NAMES.length
  ];
  const skills = buildSkills(seed, securityBand);
  const factionID = getStationFactionID(station);
  const raceID = getStationRaceID(station);
  const corporationID = industryEmployerForFaction(factionID, getCorporationID(station));
  const canonicalEmployer = canonicalEmployerForCorporation(corporationID, factionID, raceID);
  return {
    pilotID,
    characterID: pilotID,
    name: `${given} ${middle}. ${family}`,
    corporationID,
    stationID: Number(station.stationID),
    systemID: Number(station.systemID),
    regionID: Number(station.regionID) || 0,
    raceID,
    factionID,
    operatingRaceID: raceID,
    operatingFactionID: factionID,
    canonicalEmployerRaceID: canonicalEmployer.raceID,
    canonicalEmployerFactionID: canonicalEmployer.factionID,
    canonicalEmployerCorporationID: canonicalEmployer.corporationID,
    employerPolicyRevision: EMPLOYER_POLICY_REVISION,
    security: getSecurity(station),
    securityBand,
    // Researcher is no longer a second person. The legacy seed path keeps a
    // deterministic specialization marker for compatibility, while every row
    // remains a Manufacturer identity and satisfies the same production floor.
    career: "manufacturer",
    researchSpecialization: String(career).toLowerCase() === "researcher" || index > 0,
    skills,
    manufacturingSlots: 1 + skillLevel({ skills }, SKILL.MASS_PRODUCTION) +
      skillLevel({ skills }, SKILL.ADVANCED_MASS_PRODUCTION),
    scienceSlots: 1 + skillLevel({ skills }, SKILL.LABORATORY_OPERATION) +
      skillLevel({ skills }, SKILL.ADVANCED_LABORATORY_OPERATION),
    createdAtMs: nowMs,
    lastAssignedAtMs: 0,
  };
}

function syncAuthoritativeManufacturers(economyState, actors = [], nowMs = simNow(), options = {}) {
  ensureState(economyState);
  for (const station of Array.isArray(options.stations) ? options.stations : []) {
    getStationByIDMap().set(Number(station.stationID), station);
  }
  const result = manufacturerIdentity.syncAuthoritativeManufacturers(
    economyState,
    actors,
    {
      nowMs,
      // An explicit planning view is authoritative, including stations removed
      // by permission revocation. Do not resurrect a cached old facility.
      stationByID: Array.isArray(options.stations)
        ? new Map(options.stations.map(station => [Number(station.stationID), station])) : getStationByIDMap(),
    },
  );
  const workplaces = require("./livingPirateManufacturerWorkplaces").assignWorkplaces(
    economyState, actors, Array.isArray(options.stations) ? options.stations : [], nowMs,
    options.authorizeWorkplace, options.workplaceProjectionMatches,
  );
  result.changed ||= workplaces.changed;
  result.workplaceActorUpdates = workplaces.actorUpdates;
  result.workplaceWork = workplaces.work;
  result.workplaceWaiting = workplaces.waiting;
  return result;
}

function hasAuthoritativeManufacturerPopulation(economyState) {
  return Boolean(
    economyState &&
    economyState.manufacturerIdentityBridge &&
    economyState.manufacturerIdentityBridge.authoritative === true,
  );
}

function rowIsManufacturer(row) {
  const career = String(row && row.career || "").toLowerCase();
  return !career || career === "manufacturer" || career === "researcher" ||
    row && row.role === "manufacturer";
}

function intrinsicCapabilityFor(row) {
  if (row && row.intrinsicCapability && typeof row.intrinsicCapability === "object") {
    return row.intrinsicCapability;
  }
  const manufacturingSlotCount = toPositiveInt(
    row && row.manufacturingSlots,
    manufacturingSlots(row),
  );
  const researchSlotCount = toPositiveInt(
    row && (row.researchSlots || row.researchCapability && row.researchCapability.slots),
    scienceSlots(row),
  );
  const manufacturingCapable = row && row.productionCapable === true ||
    manufacturingSlotCount > 0;
  const researchCapable = row && row.researchCapable === true || researchSlotCount > 0;
  const identityID = manufacturerIdentity.getIdentityID(row) || null;
  return {
    allocated: true,
    intrinsic: true,
    capable: manufacturingCapable && researchCapable,
    identityID,
    manufacturing: {
      allocated: true,
      intrinsic: true,
      capable: manufacturingCapable,
      skillsValid: manufacturingCapable,
      slots: manufacturingSlotCount,
      identityID,
      blocker: manufacturingCapable ? null : "NO_MANUFACTURING_SLOTS_OR_SKILLS",
    },
    research: {
      allocated: true,
      intrinsic: true,
      capable: researchCapable,
      skillsValid: researchCapable,
      slots: researchSlotCount,
      identityID,
      blocker: researchCapable ? null : "NO_RESEARCH_SLOTS_OR_SKILLS",
    },
    manufacturingSlots: manufacturingSlotCount,
    researchSlots: researchSlotCount,
  };
}

function industryWorkAvailabilityFor(row) {
  if (row && row.industryWorkAvailability &&
      typeof row.industryWorkAvailability === "object") {
    return row.industryWorkAvailability;
  }
  if (row && row.workAvailability && typeof row.workAvailability === "object") {
    return row.workAvailability;
  }
  return manufacturerIdentity.buildIndustryWorkAvailability(row, getStationByIDMap());
}

function listCareerCoverageStations(stations = catalog.STATIONS) {
  return factionPlacement.ACTIVE_FACTION_IDS.map(factionID => {
    const candidates = stations.filter(station => getStationFactionID(station) === factionID &&
      isEligibleStationEmployer(station) && Object.keys(station.production || {}).length > 0)
      .sort((left, right) => Number(right.hubTier === "regional") - Number(left.hubTier === "regional") ||
        Number(left.stationID) - Number(right.stationID));
    return candidates[0] || null;
  });
}

// `runningWork` is the optional Map from indexActiveManufacturingJobs. The
// pulse's own audits leave it out and stay a pure read of stored stamps; the
// status read passes it so a running line is reported as work, not as unknown.
function auditCareerCoverage(economyState, runningWork = null) {
  const pilots = Object.values(economyState && economyState.industryPilots || {});
  const cells = factionPlacement.listCareerPolicies().map(policy => {
    const byIdentity = manufacturerIdentity.uniqueRows(
      pilots.filter(pilot => rowIsManufacturer(pilot) &&
        isEligiblePilotEmployer(pilot) &&
        Number(pilot.operatingFactionID || pilot.factionID) === policy.factionID &&
        manufacturerIdentity.isAuthoritativeRow(pilot)),
    );
    const allocated = byIdentity.rows;
    const intrinsicManufacturing = allocated.filter((pilot) =>
      intrinsicCapabilityFor(pilot).manufacturing?.capable === true);
    const intrinsicResearch = allocated.filter((pilot) =>
      intrinsicCapabilityFor(pilot).research?.capable === true);
    const intrinsicallyCapable = allocated.filter((pilot) =>
      intrinsicCapabilityFor(pilot).capable === true);
    const workAvailable = allocated.filter((pilot) =>
      industryWorkAvailabilityFor(pilot).available === true ||
      industryWorkAvailabilityFor(pilot).usable === true);
    const workOperational = allocated.filter((pilot) =>
      manufacturerIdentity.isWorkOperational(roleWorkContracts.withRunningManufacturingWork(
        industryWorkAvailabilityFor(pilot), pilot, runningWork)));
    const capabilityBlockers = allocated
      .flatMap((pilot) => {
        const capability = intrinsicCapabilityFor(pilot);
        return [capability.manufacturing?.blocker, capability.research?.blocker];
      })
      .filter(Boolean);
    const workBlockers = allocated
      .map(pilot => industryWorkAvailabilityFor(pilot).blocker)
      .filter(Boolean);
    const productionSlots = intrinsicManufacturing.reduce(
      (sum, pilot) => sum + toPositiveInt(
        intrinsicCapabilityFor(pilot).manufacturing?.slots,
        manufacturingSlots(pilot),
      ),
      0,
    );
    const researchSlots = intrinsicResearch.reduce(
      (sum, pilot) => sum + toPositiveInt(
        intrinsicCapabilityFor(pilot).research?.slots,
        scienceSlots(pilot),
      ),
      0,
    );
    const workStatus = workOperational.length >= policy.targetPilots
      ? "operational"
      : workAvailable.length > 0
        ? "unknown"
        : "unavailable";
    return {
      ...policy,
      // `pilots` remains the legacy floor alias, but now means intrinsic
      // manufacturing capability rather than a currently staffed facility.
      pilots: intrinsicManufacturing.length,
      allocatedPilots: allocated.length,
      allocatedManufacturerIdentities: allocated.length,
      intrinsicallyCapablePilots: intrinsicallyCapable.length,
      intrinsicallyCapableManufacturerIdentities: intrinsicallyCapable.length,
      intrinsicManufacturingPilots: intrinsicManufacturing.length,
      intrinsicResearchPilots: intrinsicResearch.length,
      manufacturersWithUsableIndustryWork: workAvailable.length,
      usableIndustryWorkPilots: workAvailable.length,
      workOperationalPilots: workOperational.length,
      productionSlots,
      researchSlots,
      pilotIDs: intrinsicManufacturing.map(pilot => pilot.pilotID),
      allocatedPilotIDs: allocated.map(pilot => pilot.pilotID),
      intrinsicallyCapablePilotIDs: intrinsicallyCapable.map(pilot => pilot.pilotID),
      intrinsicManufacturingPilotIDs: intrinsicManufacturing.map(pilot => pilot.pilotID),
      intrinsicResearchPilotIDs: intrinsicResearch.map(pilot => pilot.pilotID),
      usableIndustryWorkPilotIDs: workAvailable.map(pilot => pilot.pilotID),
      workOperationalPilotIDs: workOperational.map(pilot => pilot.pilotID),
      operational: workOperational.length,
      productionCapable: intrinsicManufacturing.length,
      researchCapable: intrinsicResearch.length,
      capabilityBlockers: [...new Set(capabilityBlockers)],
      workAvailabilityBlockers: [...new Set(workBlockers)],
      workStatus,
      workOperationalStatus: workStatus,
      workOperationalReason: workStatus === "operational"
        ? null
        : workStatus === "unknown"
          ? manufacturerIdentity.UNKNOWN_OPERATIONAL_REASON
          : [...new Set(workBlockers)][0] || null,
      countingRule: "unique authoritative Manufacturer identity; intrinsic manufacturing and research capacity are separate from facility-backed work availability",
      filled: intrinsicallyCapable.length >= policy.targetPilots,
    };
  });
  const totals = cells.reduce((summary, cell) => {
    summary.allocated += Number(cell.allocatedManufacturerIdentities || 0);
    summary.intrinsicManufacturing += Number(cell.intrinsicManufacturingPilots || 0);
    summary.intrinsicResearch += Number(cell.intrinsicResearchPilots || 0);
    summary.intrinsicallyCapable += Number(cell.intrinsicallyCapablePilots || 0);
    summary.usableIndustryWork += Number(cell.usableIndustryWorkPilots || 0);
    summary.workOperational += Number(cell.workOperationalPilots || 0);
    summary.productionSlots += Number(cell.productionSlots || 0);
    summary.researchSlots += Number(cell.researchSlots || 0);
    return summary;
  }, {
    allocated: 0,
    intrinsicManufacturing: 0,
    intrinsicResearch: 0,
    intrinsicallyCapable: 0,
    usableIndustryWork: 0,
    workOperational: 0,
    productionSlots: 0,
    researchSlots: 0,
  });
  return {
    required: cells.length,
    filled: cells.filter(cell => cell.filled).length,
    missing: cells.filter(cell => !cell.filled),
    cells,
    complete: cells.every(cell => cell.filled),
    allocatedManufacturerIdentities: totals.allocated,
    intrinsicallyCapableManufacturers: totals.intrinsicallyCapable,
    intrinsicManufacturingCapableManufacturers: totals.intrinsicManufacturing,
    intrinsicResearchCapableManufacturers: totals.intrinsicResearch,
    manufacturersWithUsableIndustryWork: totals.usableIndustryWork,
    workOperationalManufacturers: totals.workOperational,
    productionSlots: totals.productionSlots,
    researchSlots: totals.researchSlots,
    workOperational: totals.workOperational,
    workStatus: totals.workOperational > 0 ? "operational" : "unknown",
    workAvailabilityBlockers: [...new Set(cells.flatMap(cell =>
      cell.workAvailabilityBlockers || []))],
  };
}

function seed(economyState, nowMs = simNow(), stations = catalog.STATIONS) {
  for (const station of stations) getStationByIDMap().set(Number(station.stationID), station);
  const pilots = ensureState(economyState);
  const employerPolicy = reconcileEmployerPolicy(economyState);
  const hasActorInput = arguments.length >= 4 && arguments[3] &&
    Object.prototype.hasOwnProperty.call(arguments[3], "authoritativeManufacturerActors") &&
    arguments[3].authoritativeManufacturerActors !== undefined;
  const options = hasActorInput ? arguments[3] : {};
  const actorSync = hasActorInput
    ? syncAuthoritativeManufacturers(
      economyState,
      options.authoritativeManufacturerActors,
      nowMs,
      { stations, authorizeWorkplace: options.authorizeWorkplace },
    )
    : null;
  const authoritativePopulation = hasActorInput ||
    hasAuthoritativeManufacturerPopulation(economyState);
  if (authoritativePopulation) {
    // The actor projection is the only fresh-world seed. Existing rows that
    // have no explicit actor link remain in the table, marked migration-pending
    // by the bridge, so jobs and reservations are not destroyed.
    for (const pilot of Object.values(pilots)) {
      if (String(pilot && pilot.career || "").toLowerCase() === "researcher") {
        pilot.career = "manufacturer";
        pilot.researchSpecialization = true;
      }
    }
    economyState.industryWorkforceSeededAtMs ||= nowMs;
    economyState.industryCareerCoverage = auditCareerCoverage(economyState);
    const researchSkills = manufacturerResearchSkillPolicy.applyToWorkforce(
      economyState,
      { nowMs },
    );
    // The R&D migration changes the intrinsic research-slot projection. Keep
    // the cached coverage in the same post-migration shape that a restart
    // computes, so the receipt makes the next seed a true no-op.
    economyState.industryCareerCoverage = auditCareerCoverage(economyState);
    return {
      created: actorSync ? actorSync.created : 0,
      total: actorSync ? actorSync.authoritative : economyState.industryCareerCoverage.cells
        .reduce((sum, cell) => sum + Number(cell.pilots || 0), 0),
      employerPolicy,
      identityBridge: actorSync || economyState.manufacturerIdentityBridge,
      researchSkills,
    };
  }
  const staffed = new Set(Object.values(pilots).map(p=>Number(p.stationID)));
  // A pirate facility is a place to work, never a reason to conjure a worker: pirate
  // Manufacturers come only from the authoritative actor population.
  const newFactionBases = stations.some(s=>s.factionResourceAccess && !s.pirateFacility && !staffed.has(Number(s.stationID)));
  const careerStations = listCareerCoverageStations(stations);
  const currentCareerCoverage = auditCareerCoverage(economyState);
  const seededAtMs = toFiniteNumber(economyState.industryWorkforceSeededAtMs, 0);
  if (
    !newFactionBases && seededAtMs > 0 &&
    toPositiveInt(economyState.nextIndustryPilotNumber, 1) > 1 &&
    toPositiveInt(economyState.industryWorkforceEmployerPolicyRevision, 0) >=
      EMPLOYER_POLICY_REVISION &&
    currentCareerCoverage.complete &&
    manufacturerResearchSkillPolicy.isWorkforceCurrent(economyState)
  ) {
    economyState.industryCareerCoverage = currentCareerCoverage;
    const pilotCount = toPositiveInt(
      economyState.manufacturerResearchSkillPolicy.pilotCount,
      0,
    );
    return {
      created: 0,
      total: pilotCount,
      employerPolicy,
      researchSkills: {
        success: true,
        applied: false,
        migrated: 0,
        pilotCount,
      },
    };
  }
  let created = 0;
  const alreadySeeded = (
    Object.keys(pilots).length > 0 &&
    seededAtMs > 0
  );
  if (!alreadySeeded || newFactionBases) {
    for (const station of stations) {
      if (station.pirateFacility) continue;
      if (alreadySeeded && (!station.factionResourceAccess || staffed.has(Number(station.stationID)))) continue;
      if (Object.keys(station.production || {}).length <= 0) continue;
      if (!isEligibleStationEmployer(station)) continue;
      const count = String(station.hubTier || "") === "regional" ? 3 : 2;
      for (let index = 0; index < count; index += 1) {
        if (Object.values(pilots).some((pilot) => (
          Number(pilot.stationID) === Number(station.stationID) &&
          Number(pilot.seedIndex) === index
        ))) continue;
        const pilot = makePilot(economyState, station, index, nowMs);
        pilot.seedIndex = index;
        pilots[String(pilot.pilotID)] = pilot;
        created += 1;
      }
    }
    economyState.industryWorkforceSeededAtMs = nowMs;
  }

  // Manufacturer and researcher are one role. Existing researchers remain
  // available as a specialization, but only intrinsically capable identities
  // count toward the ten-person faction floor.
  for (const policy of factionPlacement.listCareerPolicies()) {
    const cell = auditCareerCoverage(economyState).cells.find(row => row.factionID === policy.factionID);
    let deficit = Math.max(0, policy.targetPilots - Number(cell && cell.pilots || 0));
    const station = careerStations.find(row => row && getStationFactionID(row) === policy.factionID);
    if (deficit > 0 && !station) continue;
    let seedIndex = 10_000;
    while (deficit > 0) {
      while (Object.values(pilots).some(pilot => Number(pilot.stationID) === Number(station.stationID) &&
          Number(pilot.seedIndex) === seedIndex)) seedIndex += 1;
      const pilot = makePilot(economyState, station, seedIndex, nowMs, "manufacturer");
      pilot.seedIndex = seedIndex;
      pilots[String(pilot.pilotID)] = pilot;
      created += 1;
      deficit -= 1;
      seedIndex += 1;
    }
  }
  if (created > 0) {
    economyState.metrics.industryPilotsCreated =
      toFiniteNumber(economyState.metrics.industryPilotsCreated, 0) + created;
  }

  // Existing workforce rows predate race/faction fields. Recover those from
  // the same station catalog that authored new rows before choosing a real
  // empire or pirate invention specialisation.
  const stationByID = getStationByIDMap();
  for (const pilot of Object.values(pilots)) {
    const station = stationByID.get(Number(pilot && pilot.stationID));
    if (!station) continue;
    if (!toPositiveInt(pilot.raceID, 0)) {
      pilot.raceID = getStationRaceID(station);
    }
    if (!toPositiveInt(pilot.factionID, 0)) {
      pilot.factionID = getStationFactionID(station);
    }
    pilot.operatingRaceID ||= pilot.raceID;
    pilot.operatingFactionID ||= pilot.factionID;
  }
  economyState.industryCareerCoverage = auditCareerCoverage(economyState);

  // This is the fresh-generation path and the played-world migration path.
  // A state-level revision receipt makes every later pulse an O(1) decision;
  // the policy does not continually reapply or heal skills after the one-off.
  const researchSkills = manufacturerResearchSkillPolicy.applyToWorkforce(
    economyState,
    { nowMs },
  );
  // Apply the one-off skill migration before publishing the cached coverage;
  // otherwise the next idempotent seed observes a different research-slot
  // projection and looks like a state mutation after the receipt was written.
  economyState.industryCareerCoverage = auditCareerCoverage(economyState);
  if (!researchSkills.success) {
    if (lastResearchSkillPolicyError !== researchSkills.errorMsg) {
      log.warn(
        `[LivingEconomy] Manufacturer R&D skill migration deferred: ` +
          `${researchSkills.errorMsg || "UNKNOWN_ERROR"}.`,
      );
      lastResearchSkillPolicyError = researchSkills.errorMsg || "UNKNOWN_ERROR";
    }
  } else {
    lastResearchSkillPolicyError = null;
    if (researchSkills.applied && researchSkills.migrated > 0) {
      log.info(
        `[LivingEconomy] Applied Manufacturer R&D skill policy r` +
          `${manufacturerResearchSkillPolicy.POLICY_REVISION} to ` +
          `${researchSkills.migrated}/${researchSkills.pilotCount} industrialist(s).`,
      );
    }
  }
  return {
    created,
    total: Object.keys(pilots).length,
    employerPolicy,
    researchSkills,
  };
}

// The one definition of "this row may be handed manufacturing or science work".
// choosePilot and the per-pulse worker index both filter through it, so what the
// planner believes about a station's workers cannot drift from what the scheduler
// will actually accept when it asks for one.
function isSchedulablePilotRow(pilot, activityGroup) {
  if (!manufacturerIdentity.isAuthoritativeRow(pilot) || !rowIsManufacturer(pilot)) return false;
  if (!isEligiblePilotEmployer(pilot)) return false;
  if (pilot.researchReservation) return false;
  if ((activityGroup === "manufacturing" || activityGroup === "science") &&
      industryWorkAvailabilityFor(pilot).schedulerEligible !== true) return false;
  return true;
}

// Every schedulable worker of one activity group with the slots it has left,
// optionally restricted to a single station. One pass over the pilot rows and
// one pass over the jobs, whichever way it is asked.
function collectPilotCapacity(economyState, activityGroup, stationID, idleRecorder = null) {
  const candidatesByPilotID = new Map();
  const candidatesByIdentity = new Map();
  const unique = manufacturerIdentity.uniqueRows(
    Object.values(ensureState(economyState)),
  ).rows;
  const wantStation = stationID === undefined ? null : Number(stationID);
  for (const pilot of unique) {
    if (wantStation !== null && Number(pilot.stationID) !== wantStation) continue;
    const schedulable = isSchedulablePilotRow(pilot, activityGroup);
    if (idleRecorder && manufacturerIdentity.isAuthoritativeRow(pilot) && rowIsManufacturer(pilot)) {
      idleRecorder.notePilot(pilot, schedulable, manufacturerIdentity.getIdentityID(pilot));
    }
    if (!schedulable) continue;
    const candidate = {
      pilot,
      used: 0,
      limit: activityGroup === "science" ? scienceSlots(pilot) : manufacturingSlots(pilot),
    };
    candidatesByPilotID.set(Number(pilot.pilotID), candidate);
    const identity = manufacturerIdentity.getIdentityID(pilot);
    if (identity) candidatesByIdentity.set(identity, candidate);
  }
  if (candidatesByPilotID.size <= 0 && !idleRecorder) return { candidates: [], jobsScanned: 0 };
  let jobsScanned = 0;
  for (const jobID in economyState.industryJobs || {}) {
    const job = economyState.industryJobs[jobID];
    jobsScanned += 1;
    if (idleRecorder) idleRecorder.noteJob(job);
    if (
      !["reserving", "running", "output_pending"].includes(String(job && job.status || "")) ||
      String(job && job.activityGroup || "manufacturing") !== activityGroup
    ) continue;
    const identity = manufacturerIdentity.getIdentityID(job);
    const candidate = (identity && candidatesByIdentity.get(identity)) ||
      candidatesByPilotID.get(Number(job.pilotID));
    if (candidate) candidate.used += 1;
  }
  return { candidates: [...candidatesByPilotID.values()], jobsScanned };
}

function choosePilot(economyState, stationID, activityGroup) {
  let selected = null;
  for (const candidate of collectPilotCapacity(economyState, activityGroup, stationID).candidates) {
    if (candidate.used >= candidate.limit) continue;
    if (!selected ||
      (candidate.used / candidate.limit) < (selected.used / selected.limit) ||
      ((candidate.used / candidate.limit) === (selected.used / selected.limit) &&
        toFiniteNumber(candidate.pilot.lastAssignedAtMs, 0) <
          toFiniteNumber(selected.pilot.lastAssignedAtMs, 0)) ||
      ((candidate.used / candidate.limit) === (selected.used / selected.limit) &&
        toFiniteNumber(candidate.pilot.lastAssignedAtMs, 0) ===
          toFiniteNumber(selected.pilot.lastAssignedAtMs, 0) &&
        Number(candidate.pilot.pilotID) < Number(selected.pilot.pilotID))) {
      selected = candidate;
    }
  }
  return selected ? selected.pilot : null;
}

// Which stations have a worker the scheduler could hand work to, built once per
// pulse. Two passes in total (pilot rows, then jobs) per activity group, however
// many candidates the pulse considers: the planner asks it in O(1).
//
// `hasWorker` is structural (a schedulable row is stationed there, slots or not)
// so producer selection is stable across a pulse. `freeSlots` is the capacity the
// scheduler still has; `noteInstalled` keeps it honest as jobs start within the
// pulse. choosePilot stays the final arbiter of who is picked.
function createWorkerIndex(economyState, idleRecorder = null) {
  const groups = {};
  let rowsScanned = 0;
  let jobsScanned = 0;
  for (const group of ["manufacturing", "science"]) {
    const capacity = collectPilotCapacity(economyState, group, undefined,
      group === "manufacturing" ? idleRecorder : null);
    jobsScanned += capacity.jobsScanned;
    const byStation = new Map();
    for (const candidate of capacity.candidates) {
      rowsScanned += 1;
      const stationID = Number(candidate.pilot.stationID);
      const entry = byStation.get(stationID) || { workers: 0, free: 0 };
      entry.workers += 1;
      entry.free += Math.max(0, candidate.limit - candidate.used);
      byStation.set(stationID, entry);
    }
    groups[group] = byStation;
  }
  const entryFor = (stationID, group) => groups[group] && groups[group].get(Number(stationID));
  // #273: a faction's build slots, the base of its copying cap. Every one of
  // its Manufacturers counts, at work or between workplaces, so the cap does
  // not move when one of them does. One pass over the pilot rows, on first ask.
  let buildSlotsByFaction = null;
  const buildSlotsFor = (factionID) => {
    if (!buildSlotsByFaction) {
      buildSlotsByFaction = new Map();
      for (const pilot of manufacturerIdentity.uniqueRows(
        Object.values(ensureState(economyState)),
      ).rows) {
        if (!manufacturerIdentity.isAuthoritativeRow(pilot) || !rowIsManufacturer(pilot)) continue;
        if (!isEligiblePilotEmployer(pilot)) continue;
        const key = toPositiveInt(pilot.operatingFactionID || pilot.factionID, 0);
        if (!key) continue;
        buildSlotsByFaction.set(key, (buildSlotsByFaction.get(key) || 0) + manufacturingSlots(pilot));
      }
    }
    return buildSlotsByFaction.get(Number(factionID)) || 0;
  };
  return {
    factionBuildSlots: buildSlotsFor,
    // Most running copy jobs the faction may hold at once (owner, 6 Oct 2026).
    factionCopySlotCap(factionID) {
      return manufacturerResearchSkillPolicy.copySlotCapForBuildSlots(buildSlotsFor(factionID));
    },
    hasWorker(stationID) {
      return Boolean(entryFor(stationID, "manufacturing") || entryFor(stationID, "science"));
    },
    freeSlots(stationID, group) {
      const entry = entryFor(stationID, group);
      return entry ? entry.free : 0;
    },
    noteInstalled(stationID, group) {
      const entry = entryFor(stationID, group);
      if (entry && entry.free > 0) entry.free -= 1;
    },
    stationIDs() {
      return new Set([...groups.manufacturing.keys(), ...groups.science.keys()]);
    },
    stats: { rowsScanned, jobsScanned, stations: new Set([...groups.manufacturing.keys(), ...groups.science.keys()]).size },
  };
}

// Who does the refining at a station.
//
// Reprocessing takes no manufacturing slot and blocks nothing, so this is not
// choosePilot: it wants the best refiner on the payroll rather than the least
// busy one, and a station with nobody on it refines at the station rate with no
// skill bonus at all, which is the honest answer rather than a borrowed pilot.
function bestRefiningPilot(economyState, stationID) {
  let best = null;
  const unique = manufacturerIdentity.uniqueRows(
    Object.values(ensureState(economyState)),
  ).rows;
  for (const pilot of unique) {
    if (!manufacturerIdentity.isAuthoritativeRow(pilot) || !rowIsManufacturer(pilot)) continue;
    if (!isEligiblePilotEmployer(pilot)) continue;
    if (Number(pilot.stationID) !== Number(stationID)) continue;
    if (pilot.researchReservation) continue;
    const score = (skillLevel(pilot, SKILL.REPROCESSING) * 10) +
      skillLevel(pilot, SKILL.REPROCESSING_EFFICIENCY);
    const bestScore = best
      ? (skillLevel(best, SKILL.REPROCESSING) * 10) +
        skillLevel(best, SKILL.REPROCESSING_EFFICIENCY)
      : -1;
    if (score > bestScore ||
      (score === bestScore && Number(pilot.pilotID) < Number(best.pilotID))) {
      best = pilot;
    }
  }
  return best;
}

function markAssigned(pilot, nowMs) {
  if (pilot) pilot.lastAssignedAtMs = nowMs;
}

function manufacturingTimeMultiplier(pilot) {
  return Math.max(0.55,
    (1 - (0.04 * skillLevel(pilot, SKILL.INDUSTRY))) *
    (1 - (0.03 * skillLevel(pilot, SKILL.ADVANCED_INDUSTRY))));
}

function scienceTimeMultiplier(pilot, activity) {
  const specialistSkill = activity === "research_material"
    ? SKILL.METALLURGY
    : activity === "research_time"
      ? SKILL.RESEARCH
      : SKILL.SCIENCE;
  return Math.max(0.5, 1 / (
    1 + (0.05 * skillLevel(pilot, SKILL.SCIENCE)) +
    (0.05 * skillLevel(pilot, specialistSkill))
  ));
}

// The rollup moved to livingEconomyInspector.js, where it is a pure read over
// the state and so is also what LU Monitor's Industry tab uses against a
// stopped server. The `ensureState` call stays here, because it is the one part
// that writes: a state with no `industryPilots` object gets one.
function getStatus(economyState) {
  ensureState(economyState);
  const summary = inspector.summarizeIndustryWorkforce(economyState);
  const status = {
    ...summary,
    // Recomputed per read (90 rows and the job table, no station scan) because
    // running work changes between pulses and the cached audit predates it.
    careerCoverage: auditCareerCoverage(
      economyState,
      roleWorkContracts.indexActiveManufacturingJobs(economyState),
    ),
  };
  // The compact per-identity rows are a deliberately non-enumerable seam the
  // population census joins on (see summarizeIndustryWorkforce). Spreading the
  // summary above drops them, and a census with no rows reports every worker as
  // MANUFACTURER_WORKFORCE_PROJECTION_MISSING. Carry the seam across the copy.
  Object.defineProperty(status, "identityRows", {
    value: summary.identityRows,
    enumerable: false,
    configurable: true,
  });
  return status;
}

module.exports = {
  EMPLOYER_POLICY_REVISION,
  PILOT_ID_BASE,
  SKILL,
  bestRefiningPilot,
  auditCareerCoverage,
  choosePilot,
  collectPilotCapacity,
  createWorkerIndex,
  isSchedulablePilotRow,
  ensureState,
  getSecurity,
  getSecurityBand,
  getStatus,
  isEligiblePilotEmployer,
  isEligibleStationEmployer,
  manufacturingSlots,
  manufacturingTimeMultiplier,
  markAssigned,
  reconcileEmployerPolicy,
  scienceSlots,
  scienceTimeMultiplier,
  seed,
  skillLevel,
  syncAuthoritativeManufacturers,
  manufacturerIdentity,
};
