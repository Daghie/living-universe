"use strict";

// The tiered R&D skill authority for the Living Economy's industrial workforce.
//
// `industryPilots` are the durable industry projection of the ambient
// Manufacturer actors who actually run the economy's blueprint jobs. They keep
// their own persistence row, station assignment and skill map, but the actor's
// explicit manufacturer identity is authoritative; this policy must never seed
// or imply a second population.
//
// The old workforce rolled two broad skill packages from security-band chances.
// That left no explicit tier and no invention skills at the lower end. This
// policy adds a stable 20/40/30/10 tier distribution, replaces the R&D-related
// levels with the tier matrix ratified for T2 invention, and leaves unrelated
// manufacturing and refining skills alone.
//
// Low-tier specialisations are not guessed. They are derived from the current
// SDE's published ship invention activities: one Encryption Methods skill and
// the datacore-backed science fields on a real recipe. Experienced and
// specialist pilots receive every field used by published invention products
// and every encryption family used by a published ship invention recipe
// (including Triglavian and the build-3396210 Upwell path). Skill names resolve
// through doctrineAuthoring, and the
// prerequisite graph closes through the same governance function used for NPC
// fits.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const config = require(path.join(__dirname, "../../../config"));
const {
  readStaticJsonTable,
} = require(path.join(__dirname, "../../../services/_shared/staticJsonTableReader"));
const {
  collectRequiredSkillClosure,
} = require(path.join(__dirname, "../governance/npcDoctrineGovernance"));
const {
  itemNameByTypeID,
  itemTypeIDByName,
} = require(path.join(__dirname, "../governance/doctrineAuthoring"));
const pilotTierDistribution = require(path.join(
  __dirname,
  "../governance/pilotTierDistribution",
));
const { stableHash32 } = require(path.join(__dirname, "./livingDeterminism"));

const POLICY_ID = "living-economy-manufacturer-research-skills";
const POLICY_SCHEMA_VERSION = 1;
// Revision 2 adds the persisted science/R&D slot read fields. A world that
// briefly ran revision 1 must pass through the migration once more so its
// operator view cannot retain those old denormalized values.
//
// Revision 3 (owner decision, 6 Oct 2026, issue #273) adds the build slots:
// "Every Manufacturer pilot has slots as per their skill tier, NOT one build
// slot per person", with the "same number as used already for research". The
// revision bump is what carries that to a saved world exactly once: the same
// receipt, the same pass, and nothing a pilot already holds is redrawn.
const POLICY_REVISION = 3;
const WORKFORCE_TIER_SEED = "living-economy-industrial-workforce-v1";

const INDUSTRY_BLUEPRINT_TABLE = "industryBlueprints";
const RESEARCH_FIELD_TABLE = "researchFieldAuthority";

// Canonical EVE race IDs already carried by the Living Economy station catalog.
// A station outside these four empires (currently the Fulcrum) draws from every
// real empire recipe rather than being assigned invented Deathless R&D skills.
const HERITAGE_BY_RACE_ID = Object.freeze({
  1: "caldari",
  2: "minmatar",
  4: "amarr",
  8: "gallente",
});

// Values are exact for the R&D skills this policy owns. A zero means the pilot
// does not hold the skill. That is what makes the slot counts truly 2/7/9/10
// instead of preserving a random old Advanced Laboratory Operation level.
//
// THE ONE PLACE THAT SAYS SLOTS PER TIER. `scienceJobSlots` is the research
// pool and `manufacturingJobSlots` the build pool. They are two separate pools
// of the same size (owner, 6 Oct 2026, #273: "Separate pools"): a build job
// only ever takes a build slot and a research job a research slot. Both are
// granted the way a capsuleer earns them, 1 + the base skill + the advanced
// skill, so every reader that derives slots from the skill map (the scheduler,
// the identity bridge, the coverage audit) agrees with these two numbers
// without being told about tiers.
const TIER_POLICY = Object.freeze({
  entry: Object.freeze({
    activitySkillLevel: 1,
    science: 5,
    research: 1,
    laboratoryOperation: 1,
    advancedLaboratoryOperation: 0,
    advancedIndustry: 1,
    researchProjectManagement: 0,
    negotiation: 0,
    researchProjectSlots: 1,
    scienceJobSlots: 2,
    massProduction: 1,
    advancedMassProduction: 0,
    manufacturingJobSlots: 2,
    scope: "specialised",
  }),
  competent: Object.freeze({
    activitySkillLevel: 2,
    science: 5,
    research: 5,
    laboratoryOperation: 5,
    advancedLaboratoryOperation: 1,
    advancedIndustry: 2,
    researchProjectManagement: 1,
    negotiation: 1,
    researchProjectSlots: 2,
    scienceJobSlots: 7,
    massProduction: 5,
    advancedMassProduction: 1,
    manufacturingJobSlots: 7,
    scope: "specialised",
  }),
  experienced: Object.freeze({
    activitySkillLevel: 3,
    science: 5,
    research: 5,
    laboratoryOperation: 5,
    advancedLaboratoryOperation: 3,
    advancedIndustry: 4,
    researchProjectManagement: 3,
    negotiation: 3,
    researchProjectSlots: 4,
    scienceJobSlots: 9,
    massProduction: 5,
    advancedMassProduction: 3,
    manufacturingJobSlots: 9,
    scope: "broad",
  }),
  specialist: Object.freeze({
    activitySkillLevel: 5,
    science: 5,
    research: 5,
    laboratoryOperation: 5,
    advancedLaboratoryOperation: 4,
    advancedIndustry: 5,
    researchProjectManagement: 5,
    negotiation: 5,
    researchProjectSlots: 6,
    scienceJobSlots: 10,
    massProduction: 5,
    advancedMassProduction: 4,
    manufacturingJobSlots: 10,
    scope: "broad",
  }),
});

const CORE_SKILL_NAMES = Object.freeze({
  science: "Science",
  research: "Research",
  laboratoryOperation: "Laboratory Operation",
  advancedLaboratoryOperation: "Advanced Laboratory Operation",
  advancedIndustry: "Advanced Industry",
  researchProjectManagement: "Research Project Management",
  negotiation: "Negotiation",
  massProduction: "Mass Production",
  advancedMassProduction: "Advanced Mass Production",
});

// Owner decision, 6 Oct 2026 (#273): "1/4 of the production slots per faction
// should be allocated to copying". Clarified the same day as a cap and a
// ceiling: a faction's running copy jobs may occupy at most this share of its
// build-slot count, taken out of its research slots. Nothing is reserved.
const COPY_SHARE_OF_BUILD_SLOTS = 0.25;

// Reviewer's working assumption (flagged for the owner): round down, and never
// below one, so the smallest faction can still copy a blueprint at all.
function copySlotCapForBuildSlots(buildSlots) {
  const slots = toPositiveInt(buildSlots, 0);
  return slots > 0 ? Math.max(1, Math.floor(slots * COPY_SHARE_OF_BUILD_SLOTS)) : 0;
}

function manufacturingSlotsForTier(tier) {
  const tierPolicy = TIER_POLICY[String(tier || "")];
  return tierPolicy ? tierPolicy.manufacturingJobSlots : 0;
}

function scienceSlotsForTier(tier) {
  const tierPolicy = TIER_POLICY[String(tier || "")];
  return tierPolicy ? tierPolicy.scienceJobSlots : 0;
}

// The faction a workforce row works for. Tiers are dealt per faction so every
// faction of a new world receives the same mix.
function pilotFactionID(pilot) {
  return toPositiveInt(pilot && (pilot.operatingFactionID || pilot.factionID), 0);
}

let cachedAuthority = null;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function readSkillTierWeights() {
  return {
    entry: Number(config.livingUniverseSkillTierWeightEntry),
    competent: Number(config.livingUniverseSkillTierWeightCompetent),
    experienced: Number(config.livingUniverseSkillTierWeightExperienced),
    specialist: Number(config.livingUniverseSkillTierWeightSpecialist),
  };
}

function unavailableAuthority(reason, data = {}) {
  return {
    available: false,
    reason,
    ...data,
    controlledSkillTypeIDs: [],
    encryptionSkillTypeIDs: [],
    fieldSkillTypeIDs: [],
    specializations: [],
  };
}

function loadAuthority() {
  if (cachedAuthority) {
    return cachedAuthority;
  }

  const blueprintResult = readStaticJsonTable(INDUSTRY_BLUEPRINT_TABLE);
  if (!blueprintResult.success || !blueprintResult.data) {
    cachedAuthority = unavailableAuthority("INDUSTRY_BLUEPRINT_AUTHORITY_UNAVAILABLE", {
      error: blueprintResult.error || null,
    });
    return cachedAuthority;
  }
  const researchResult = readStaticJsonTable(RESEARCH_FIELD_TABLE);
  if (!researchResult.success || !researchResult.data) {
    cachedAuthority = unavailableAuthority("RESEARCH_FIELD_AUTHORITY_UNAVAILABLE", {
      error: researchResult.error || null,
    });
    return cachedAuthority;
  }

  try {
    const coreSkillTypeIDByKey = Object.fromEntries(
      Object.entries(CORE_SKILL_NAMES).map(([key, name]) => [
        key,
        itemTypeIDByName(name, `${POLICY_ID}.${key}`),
      ]),
    );
    const datacoreMap = researchResult.data.datacoreTypeIDBySkillTypeID || {};
    const fieldNames = researchResult.data.fieldNamesBySkillTypeID || {};
    const datacoreBackedFieldTypeIDs = new Set(
      Object.entries(datacoreMap)
        .filter(([, datacoreTypeID]) => toPositiveInt(datacoreTypeID, 0) > 0)
        .map(([skillTypeID]) => toPositiveInt(skillTypeID, 0))
        .filter(Boolean),
    );
    const definitions = Array.isArray(blueprintResult.data.blueprintDefinitions)
      ? blueprintResult.data.blueprintDefinitions
      : [];

    // "Invention" also labels four category-zero ancient-relic reverse-
    // engineering rows in the SDE. They are real data, but not published T2
    // products. Requiring a published, identified product keeps those subsystem
    // technology skills out while retaining modules, ships, drones, charges,
    // deployables, fighters, structure modules and the Squall's Upwell field.
    const publishedInventionDefinitions = definitions.filter((definition) => (
      definition &&
      definition.published === true &&
      toPositiveInt(definition.productTypeID, 0) > 0 &&
      toPositiveInt(definition.productCategoryID, 0) > 0 &&
      definition.activities &&
      definition.activities.invention &&
      Array.isArray(definition.activities.invention.skills)
    ));
    const fieldSkillTypeIDSet = new Set();
    const heritageByEncryptionSkillTypeID = new Map();
    for (const definition of publishedInventionDefinitions) {
      for (const skill of definition.activities.invention.skills) {
        const typeID = toPositiveInt(skill && skill.typeID, 0);
        if (!typeID) continue;
        if (datacoreBackedFieldTypeIDs.has(typeID)) {
          fieldSkillTypeIDSet.add(typeID);
          continue;
        }
        const name = String(itemNameByTypeID(typeID) || "");
        const match = /^(.+) Encryption Methods$/.exec(name);
        if (match) {
          heritageByEncryptionSkillTypeID.set(typeID, match[1].trim().toLowerCase());
        }
      }
    }
    const fieldSkillTypeIDs = [...fieldSkillTypeIDSet]
      .sort((left, right) => left - right);
    const encryptionSkillTypeIDByHeritage = Object.fromEntries(
      [...heritageByEncryptionSkillTypeID.entries()]
        .map(([typeID, heritage]) => [heritage, typeID])
        .sort((left, right) => left[0].localeCompare(right[0])),
    );

    // Collapse hundreds of ship recipes into their distinct, actually usable
    // three-skill signatures. recipeCount and examples remain evidence of what
    // produced each signature; they are not used to weight the draw.
    const specializationByID = new Map();
    for (const definition of publishedInventionDefinitions) {
      const invention = definition && definition.activities && definition.activities.invention;
      if (
        Number(definition && definition.productCategoryID) !== 6 ||
        !invention ||
        !Array.isArray(invention.skills)
      ) {
        continue;
      }
      const skillTypeIDs = invention.skills
        .map((entry) => toPositiveInt(entry && entry.typeID, 0))
        .filter(Boolean);
      const encryptionSkillTypeIDs = skillTypeIDs.filter(
        (typeID) => heritageByEncryptionSkillTypeID.has(typeID),
      );
      const scienceSkillTypeIDs = skillTypeIDs
        .filter((typeID) => fieldSkillTypeIDSet.has(typeID))
        .sort((left, right) => left - right);
      if (encryptionSkillTypeIDs.length !== 1 || scienceSkillTypeIDs.length !== 2) {
        continue;
      }
      const encryptionSkillTypeID = encryptionSkillTypeIDs[0];
      const heritage = heritageByEncryptionSkillTypeID.get(encryptionSkillTypeID);
      const specializationID = [heritage, ...scienceSkillTypeIDs].join("-");
      const existing = specializationByID.get(specializationID);
      if (existing) {
        existing.recipeCount += 1;
        if (existing.exampleProducts.length < 5 && definition.productName) {
          existing.exampleProducts.push(String(definition.productName));
        }
        continue;
      }
      specializationByID.set(specializationID, {
        specializationID,
        heritage,
        encryptionSkillTypeID,
        encryptionSkillName: itemNameByTypeID(encryptionSkillTypeID),
        scienceSkillTypeIDs,
        scienceSkillNames: scienceSkillTypeIDs.map(
          (typeID) => String(fieldNames[String(typeID)] || itemNameByTypeID(typeID) || ""),
        ),
        recipeCount: 1,
        exampleProducts: definition.productName ? [String(definition.productName)] : [],
      });
    }

    const specializations = [...specializationByID.values()].sort((left, right) => (
      left.heritage.localeCompare(right.heritage) ||
      left.scienceSkillTypeIDs[0] - right.scienceSkillTypeIDs[0] ||
      left.scienceSkillTypeIDs[1] - right.scienceSkillTypeIDs[1]
    ));
    const missingHeritages = ["amarr", "caldari", "gallente", "minmatar"]
      .filter((heritage) => !specializations.some((entry) => entry.heritage === heritage));
    if (fieldSkillTypeIDs.length === 0 || specializations.length === 0 || missingHeritages.length) {
      cachedAuthority = unavailableAuthority("SHIP_INVENTION_SKILL_AUTHORITY_INCOMPLETE", {
        missingHeritages,
      });
      return cachedAuthority;
    }
    // Sleeper Encryption Methods appears on published T3 reverse-engineering
    // outputs, but not on a ship invention recipe. This phase is T2 invention,
    // so the broad profile takes its encryption families from the ship profiles
    // above while retaining every ordinary datacore field used by published
    // product invention.
    const shipEncryptionSkillTypeIDs = [...new Set(
      specializations.map((entry) => Number(entry.encryptionSkillTypeID)),
    )].sort((left, right) => left - right);
    const shipEncryptionSkillTypeIDSet = new Set(shipEncryptionSkillTypeIDs);
    const shipEncryptionSkillTypeIDByHeritage = Object.fromEntries(
      Object.entries(encryptionSkillTypeIDByHeritage)
        .filter(([, typeID]) => shipEncryptionSkillTypeIDSet.has(Number(typeID))),
    );

    cachedAuthority = {
      available: true,
      reason: null,
      source: blueprintResult.data.source || null,
      coreSkillTypeIDByKey,
      encryptionSkillTypeIDByHeritage: shipEncryptionSkillTypeIDByHeritage,
      encryptionSkillTypeIDs: shipEncryptionSkillTypeIDs,
      fieldSkillTypeIDs,
      controlledSkillTypeIDs: [...new Set([
        ...Object.values(coreSkillTypeIDByKey).map(Number),
        ...shipEncryptionSkillTypeIDs,
        ...fieldSkillTypeIDs,
      ])].sort((left, right) => left - right),
      specializations,
    };
    return cachedAuthority;
  } catch (error) {
    cachedAuthority = unavailableAuthority("MANUFACTURER_RESEARCH_SKILL_RESOLUTION_FAILED", {
      error,
    });
    return cachedAuthority;
  }
}

function selectSpecialization(pilot, authority) {
  const heritage = HERITAGE_BY_RACE_ID[toPositiveInt(pilot && pilot.raceID, 0)] || null;
  const preferred = heritage
    ? authority.specializations.filter((entry) => entry.heritage === heritage)
    : [];
  const candidates = preferred.length > 0 ? preferred : authority.specializations;
  if (candidates.length === 0) {
    return null;
  }
  const draw = stableHash32(
    POLICY_ID,
    toPositiveInt(pilot && (pilot.pilotID || pilot.characterID), 0),
    toPositiveInt(pilot && pilot.corporationID, 0),
    toPositiveInt(pilot && pilot.stationID, 0),
    "invention-specialization",
  );
  return candidates[draw % candidates.length];
}

function buildDesiredSkills(pilot, tier, authority) {
  const tierPolicy = TIER_POLICY[tier];
  if (!tierPolicy) {
    return null;
  }

  const exactLevels = new Map();
  for (const [key, typeID] of Object.entries(authority.coreSkillTypeIDByKey)) {
    exactLevels.set(Number(typeID), Number(tierPolicy[key]) || 0);
  }

  let specialization = null;
  let inventionSkillTypeIDs;
  if (tierPolicy.scope === "broad") {
    inventionSkillTypeIDs = [
      ...authority.encryptionSkillTypeIDs,
      ...authority.fieldSkillTypeIDs,
    ];
  } else {
    // A pilot who already holds a specialisation at this tier keeps it. The
    // draw below reads the station, and a Manufacturer who has since moved to
    // another workplace must not be handed different invention skills by a
    // later revision of this policy.
    const held = pilot && pilot.manufacturerResearchSkillProfile;
    specialization = (held && held.tier === tier && held.scope === "specialised" &&
      authority.specializations.find(
        (entry) => entry.specializationID === held.specializationID,
      )) || selectSpecialization(pilot, authority);
    if (!specialization) {
      return null;
    }
    inventionSkillTypeIDs = [
      specialization.encryptionSkillTypeID,
      ...specialization.scienceSkillTypeIDs,
    ];
  }
  for (const typeID of inventionSkillTypeIDs) {
    exactLevels.set(Number(typeID), tierPolicy.activitySkillLevel);
  }

  // Ask the current SDE skill graph what those skills require. Prerequisites
  // may raise an exact zero only when the requested skill really requires it;
  // that is a data-backed legal minimum, not a policy guess.
  const requestedSkillTypeIDs = [...exactLevels.entries()]
    .filter(([, level]) => level > 0)
    .map(([typeID]) => typeID);
  const prerequisiteLevels = collectRequiredSkillClosure(requestedSkillTypeIDs);

  const current = pilot && pilot.skills && typeof pilot.skills === "object"
    ? pilot.skills
    : {};
  const skills = { ...current };
  // This is a versioned migration, not a minimum-floor healer. Clear every
  // R&D skill owned here first so a low tier cannot retain a random old slot or
  // broad-specialisation advantage that contradicts its profile.
  for (const typeID of authority.controlledSkillTypeIDs) {
    delete skills[String(typeID)];
  }
  for (const [typeID, level] of exactLevels) {
    if (level > 0) {
      skills[String(typeID)] = Math.max(1, Math.min(5, Math.trunc(level)));
    }
  }
  for (const [typeID, level] of prerequisiteLevels) {
    skills[String(typeID)] = Math.max(
      toPositiveInt(skills[String(typeID)], 0),
      Math.max(1, Math.min(5, Math.trunc(Number(level) || 1))),
    );
  }

  return {
    skills,
    profile: {
      schemaVersion: POLICY_SCHEMA_VERSION,
      policyRevision: POLICY_REVISION,
      tier,
      scope: tierPolicy.scope,
      heritage: specialization ? specialization.heritage : "all-empire",
      specializationID: specialization ? specialization.specializationID : "all-datacore-fields",
      encryptionSkillTypeIDs: specialization
        ? [specialization.encryptionSkillTypeID]
        : [...authority.encryptionSkillTypeIDs],
      scienceSkillTypeIDs: specialization
        ? [...specialization.scienceSkillTypeIDs]
        : [...authority.fieldSkillTypeIDs],
      activitySkillLevel: tierPolicy.activitySkillLevel,
      researchProjectSlots: tierPolicy.researchProjectSlots,
      scienceJobSlots: tierPolicy.scienceJobSlots,
      manufacturingJobSlots: tierPolicy.manufacturingJobSlots,
    },
  };
}

function projectManufacturingSlots(pilot, slots) {
  pilot.manufacturingSlots = slots;
  for (const capability of [
    pilot.intrinsicCapability,
    pilot.intrinsicCapability && pilot.intrinsicCapability.manufacturing,
    pilot.productionCapability,
  ]) {
    if (!capability || typeof capability !== "object" || Object.isFrozen(capability)) continue;
    if (Object.prototype.hasOwnProperty.call(capability, "slots")) capability.slots = slots;
    if (Object.prototype.hasOwnProperty.call(capability, "manufacturingSlots")) {
      capability.manufacturingSlots = slots;
    }
  }
}

function receiptMatches(economyState, pilotCount) {
  const receipt = economyState && economyState.manufacturerResearchSkillPolicy;
  return Boolean(
    receipt &&
    receipt.policyID === POLICY_ID &&
    Number(receipt.policyRevision) === POLICY_REVISION &&
    Number(receipt.pilotCount) === Number(pilotCount) &&
    Number(receipt.nextIndustryPilotNumber) === Number(economyState.nextIndustryPilotNumber),
  );
}

function isWorkforceCurrent(economyState) {
  const receipt = economyState && economyState.manufacturerResearchSkillPolicy;
  const pilotCount = economyState && economyState.industryPilots &&
    typeof economyState.industryPilots === "object"
    ? Object.keys(economyState.industryPilots).length
    : 0;
  return Boolean(
    receipt &&
    receipt.policyID === POLICY_ID &&
    Number(receipt.policyRevision) === POLICY_REVISION &&
    toPositiveInt(receipt.pilotCount, 0) > 0 &&
    Number(receipt.pilotCount) === pilotCount &&
    Number(receipt.nextIndustryPilotNumber) === Number(economyState.nextIndustryPilotNumber),
  );
}

function applyToWorkforce(economyState, options = {}) {
  if (options.force !== true && isWorkforceCurrent(economyState)) {
    return {
      success: true,
      applied: false,
      migrated: 0,
      pilotCount: toPositiveInt(
        economyState.manufacturerResearchSkillPolicy.pilotCount,
        0,
      ),
    };
  }
  const pilots = Object.values(
    economyState && economyState.industryPilots &&
    typeof economyState.industryPilots === "object"
      ? economyState.industryPilots
      : {},
  ).filter(Boolean);
  if (pilots.length === 0) {
    return { success: true, applied: false, migrated: 0, pilotCount: 0 };
  }
  if (options.force !== true && receiptMatches(economyState, pilots.length)) {
    return { success: true, applied: false, migrated: 0, pilotCount: pilots.length };
  }

  const authority = loadAuthority();
  if (!authority.available) {
    return {
      success: false,
      applied: false,
      migrated: 0,
      pilotCount: pilots.length,
      errorMsg: authority.reason,
      error: authority.error || null,
    };
  }

  // Owner decision, 6 Oct 2026 (#273): "Give every faction the same tier mix
  // in new worlds, we keep ours as is." The shortfall is therefore dealt per
  // faction, not across the whole workforce: ten untiered Manufacturers at the
  // default 20/40/30/10 weights are 2 entry / 4 competent / 3 experienced /
  // 1 specialist in every faction. A pilot who already has a tier keeps it
  // (assignSkillTiers never re-tiers), so a saved world stays as it is.
  const membersByFaction = new Map();
  for (const pilot of pilots) {
    const factionID = pilotFactionID(pilot);
    if (!membersByFaction.has(factionID)) membersByFaction.set(factionID, []);
    membersByFaction.get(factionID).push({
      id: toPositiveInt(pilot.pilotID || pilot.characterID, 0),
      role: "manufacturer",
      skillTier: pilot.skillTier,
    });
  }
  const tiering = {
    skillTierByID: new Map(),
    targetsByRole: { manufacturer: {} },
    assignedByRole: { manufacturer: {} },
    overAllocated: [],
    byFaction: {},
  };
  const addCounts = (into, counts) => {
    for (const [tier, count] of Object.entries(counts || {})) {
      into[tier] = (Number(into[tier]) || 0) + (Number(count) || 0);
    }
  };
  for (const [factionID, members] of [...membersByFaction].sort((left, right) => left[0] - right[0])) {
    const dealt = pilotTierDistribution.assignSkillTiers({
      members,
      weights: options.weights || readSkillTierWeights(),
      seed: WORKFORCE_TIER_SEED,
    });
    for (const [id, tier] of dealt.skillTierByID) tiering.skillTierByID.set(id, tier);
    addCounts(tiering.targetsByRole.manufacturer, dealt.targetsByRole.manufacturer);
    addCounts(tiering.assignedByRole.manufacturer, dealt.assignedByRole.manufacturer);
    for (const entry of dealt.overAllocated) tiering.overAllocated.push({ ...entry, factionID });
    tiering.byFaction[String(factionID)] = {
      targets: dealt.targetsByRole.manufacturer,
      assigned: dealt.assignedByRole.manufacturer,
    };
  }

  let migrated = 0;
  for (const pilot of pilots) {
    // Researcher is a Manufacturer specialization, not a second population
    // identity. Keep the historical career value readable for migration, then
    // normalize it before the policy receipt is written so every later
    // scheduler and population audit sees one role.
    if (String(pilot && pilot.career || "").toLowerCase() === "researcher") {
      pilot.career = "manufacturer";
      pilot.researchSpecialization = true;
    }
    const pilotID = toPositiveInt(pilot.pilotID || pilot.characterID, 0);
    const tier = tiering.skillTierByID.get(pilotID);
    const desired = buildDesiredSkills(pilot, tier, authority);
    if (!desired) {
      return {
        success: false,
        applied: false,
        migrated,
        pilotCount: pilots.length,
        errorMsg: "MANUFACTURER_RESEARCH_SKILL_PROFILE_UNAVAILABLE",
        pilotID,
        tier,
      };
    }
    const before = JSON.stringify({
      skillTier: pilot.skillTier,
      skills: pilot.skills,
      profile: pilot.manufacturerResearchSkillProfile,
      researchProjectSlots: pilot.researchProjectSlots,
      scienceSlots: pilot.scienceSlots,
      manufacturingSlots: pilot.manufacturingSlots,
    });
    pilot.skillTier = tier;
    pilot.skills = desired.skills;
    pilot.manufacturerResearchSkillProfile = desired.profile;
    // These are persisted denormalized read fields used by the workforce and
    // LU Monitor. Keep them on the same migration receipt as the skill map so
    // an existing worker cannot enforce the new limit while still reporting
    // the random pre-policy value to an operator.
    pilot.researchProjectSlots = desired.profile.researchProjectSlots;
    pilot.scienceSlots = desired.profile.scienceJobSlots;
    // #273: the build-slot read fields move with the skill map for the same
    // reason. The identity bridge rebuilds its capability objects from the
    // skills on its next sync; set them here too so the coverage audit and the
    // projections cannot report one build slot in the pulse that granted more.
    projectManufacturingSlots(pilot, desired.profile.manufacturingJobSlots);
    const after = JSON.stringify({
      skillTier: pilot.skillTier,
      skills: pilot.skills,
      profile: pilot.manufacturerResearchSkillProfile,
      researchProjectSlots: pilot.researchProjectSlots,
      scienceSlots: pilot.scienceSlots,
      manufacturingSlots: pilot.manufacturingSlots,
    });
    if (before !== after) {
      migrated += 1;
    }
  }

  economyState.manufacturerResearchSkillPolicy = {
    policyID: POLICY_ID,
    schemaVersion: POLICY_SCHEMA_VERSION,
    policyRevision: POLICY_REVISION,
    pilotCount: pilots.length,
    nextIndustryPilotNumber: toPositiveInt(economyState.nextIndustryPilotNumber, 1),
    appliedAtMs: Number(options.nowMs) || simNow(),
  };
  return {
    success: true,
    applied: true,
    migrated,
    pilotCount: pilots.length,
    targets: tiering.targetsByRole.manufacturer,
    assigned: tiering.assignedByRole.manufacturer,
    overAllocated: tiering.overAllocated,
    byFaction: tiering.byFaction,
  };
}

function clearCaches() {
  cachedAuthority = null;
}

function listShipInventionSpecializations() {
  const authority = loadAuthority();
  return authority.available
    ? authority.specializations.map((entry) => ({
        ...entry,
        scienceSkillTypeIDs: [...entry.scienceSkillTypeIDs],
        scienceSkillNames: [...entry.scienceSkillNames],
        exampleProducts: [...entry.exampleProducts],
      }))
    : [];
}

module.exports = {
  POLICY_ID,
  POLICY_REVISION,
  TIER_POLICY,
  COPY_SHARE_OF_BUILD_SLOTS,
  applyToWorkforce,
  copySlotCapForBuildSlots,
  manufacturingSlotsForTier,
  scienceSlotsForTier,
  clearCaches,
  isWorkforceCurrent,
  listShipInventionSpecializations,
  receiptMatches,
  _testing: {
    buildDesiredSkills,
    loadAuthority,
    selectSpecialization,
  },
};
