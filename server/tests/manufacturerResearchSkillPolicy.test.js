"use strict";

// Phase 1 of autonomous T2 invention: the people who run the Living Economy's
// industry jobs receive a persistent tier and a legal, SDE-backed R&D skill
// profile. This is the fast lane: it needs item/blueprint reference data, not a
// running world or a materialized ship.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const referenceData = require("./helpers/referenceData");
// `available` is not enough here. Every case below reads the SDE blueprint
// activities and the datacore field map, and a data directory generated before
// `researchFieldAuthority` existed still reports available on the strength of
// `itemTypes` -- which on 2026-09-08 ran these cases against an authority the
// runtime had already logged as RESEARCH_FIELD_AUTHORITY_UNAVAILABLE and failed
// eight of them on `0 !== 30`. Naming the two tables turns that into a skip that
// says which table to regenerate.
const skip = referenceData.requireTables(["industryBlueprints", "researchFieldAuthority"]);
const world = referenceData.linkWorldData();
const skipWorld = skip || (world.available ? false : world.reason);

const repoRoot = path.join(__dirname, "..", "..");
const ambientPath = path.join(repoRoot, "server/src/space/npc/ambientTraffic");
const governancePath = path.join(repoRoot, "server/src/space/npc/governance");

const policy = require(path.join(ambientPath, "manufacturerResearchSkillPolicy"));
const {
  itemTypeIDByName,
} = require(path.join(governancePath, "doctrineAuthoring"));
const {
  collectRequiredSkillClosure,
} = require(path.join(governancePath, "npcDoctrineGovernance"));

const RACE_ID_BY_HERITAGE = Object.freeze({
  amarr: 4,
  caldari: 1,
  gallente: 8,
  minmatar: 2,
});
const EXPECTED_SPECIALIZATIONS_BY_HERITAGE = Object.freeze({
  amarr: 6,
  caldari: 6,
  gallente: 7,
  minmatar: 6,
  triglavian: 4,
  upwell: 1,
});

function skillID(name) {
  return itemTypeIDByName(name, "manufacturer research skill policy test");
}

function level(pilot, name) {
  return Number(pilot.skills[String(skillID(name))]) || 0;
}

function makePilot({ pilotID = 2_126_000_001, tier = "entry", raceID = 1 } = {}) {
  return {
    pilotID,
    characterID: pilotID,
    corporationID: 1000002,
    stationID: 60000004,
    raceID,
    skillTier: tier,
    // Industry is outside this policy's R&D ownership and must survive.
    skills: { [String(skillID("Industry"))]: 4 },
  };
}

function makeState(pilots) {
  const industryPilots = Object.fromEntries(
    pilots.map((pilot) => [String(pilot.pilotID), pilot]),
  );
  return {
    industryPilots,
    nextIndustryPilotNumber: pilots.length + 1,
  };
}

function assertPrerequisitesHeld(pilot) {
  const profile = pilot.manufacturerResearchSkillProfile;
  const targets = [
    ...profile.encryptionSkillTypeIDs,
    ...profile.scienceSkillTypeIDs,
    skillID("Science"),
    skillID("Research"),
    skillID("Laboratory Operation"),
    skillID("Advanced Industry"),
    ...(profile.researchProjectSlots > 1 ? [skillID("Research Project Management")] : []),
    ...(profile.scienceJobSlots > 6 ? [skillID("Advanced Laboratory Operation")] : []),
    ...(level(pilot, "Negotiation") > 0 ? [skillID("Negotiation")] : []),
  ];
  for (const [requiredSkillTypeID, requiredLevel] of collectRequiredSkillClosure(targets)) {
    assert.ok(
      Number(pilot.skills[String(requiredSkillTypeID)]) >= requiredLevel,
      `${requiredSkillTypeID} is below prerequisite level ${requiredLevel}`,
    );
  }
}

test("ship invention specialisations come from the current SDE recipes", { skip }, () => {
  policy.clearCaches();
  const profiles = policy.listShipInventionSpecializations();
  assert.equal(profiles.length, 30);
  assert.deepEqual(
    Object.fromEntries(Object.keys(EXPECTED_SPECIALIZATIONS_BY_HERITAGE).map((heritage) => [
      heritage,
      profiles.filter((profile) => profile.heritage === heritage).length,
    ])),
    EXPECTED_SPECIALIZATIONS_BY_HERITAGE,
  );
  for (const profile of profiles) {
    assert.equal(profile.scienceSkillTypeIDs.length, 2);
    assert.ok(profile.encryptionSkillTypeID > 0);
    assert.ok(profile.recipeCount > 0);
    assert.ok(profile.exampleProducts.length > 0);
  }
});

test("all four Manufacturer tiers receive the ratified R&D matrix", { skip }, () => {
  const expected = {
    entry: {
      activityLevel: 1, projects: 1, scienceJobs: 2,
      research: 1, lab: 1, advancedLab: 0, advancedIndustry: 1, negotiation: 0,
      encryptionCount: 1, fieldCount: 2,
    },
    competent: {
      activityLevel: 2, projects: 2, scienceJobs: 7,
      research: 5, lab: 5, advancedLab: 1, advancedIndustry: 2, negotiation: 1,
      encryptionCount: 1, fieldCount: 2,
    },
    experienced: {
      activityLevel: 3, projects: 4, scienceJobs: 9,
      research: 5, lab: 5, advancedLab: 3, advancedIndustry: 4, negotiation: 3,
      encryptionCount: 6, fieldCount: 18,
    },
    specialist: {
      activityLevel: 5, projects: 6, scienceJobs: 10,
      research: 5, lab: 5, advancedLab: 4, advancedIndustry: 5, negotiation: 5,
      encryptionCount: 6, fieldCount: 18,
    },
  };

  for (const [index, [tier, wanted]] of Object.entries(expected).entries()) {
    const heritage = Object.keys(RACE_ID_BY_HERITAGE)[index];
    const pilot = makePilot({
      pilotID: 2_126_001_000 + index,
      tier,
      raceID: RACE_ID_BY_HERITAGE[heritage],
    });
    const state = makeState([pilot]);
    const result = policy.applyToWorkforce(state, { force: true, nowMs: 1234 });

    assert.equal(result.success, true);
    assert.equal(pilot.skillTier, tier);
    assert.equal(level(pilot, "Science"), 5);
    assert.equal(level(pilot, "Research"), wanted.research);
    assert.equal(level(pilot, "Laboratory Operation"), wanted.lab);
    assert.equal(level(pilot, "Advanced Laboratory Operation"), wanted.advancedLab);
    assert.equal(level(pilot, "Advanced Industry"), wanted.advancedIndustry);
    assert.equal(level(pilot, "Research Project Management"), wanted.projects - 1);
    assert.equal(level(pilot, "Negotiation"), wanted.negotiation);
    assert.equal(level(pilot, "Industry"), 4, "unrelated manufacturing skill was rewritten");

    const profile = pilot.manufacturerResearchSkillProfile;
    assert.equal(profile.policyRevision, policy.POLICY_REVISION);
    assert.equal(profile.activitySkillLevel, wanted.activityLevel);
    assert.equal(profile.researchProjectSlots, wanted.projects);
    assert.equal(profile.scienceJobSlots, wanted.scienceJobs);
    assert.equal(pilot.researchProjectSlots, wanted.projects);
    assert.equal(pilot.scienceSlots, wanted.scienceJobs);
    assert.equal(profile.encryptionSkillTypeIDs.length, wanted.encryptionCount);
    assert.equal(profile.scienceSkillTypeIDs.length, wanted.fieldCount);
    for (const typeID of [
      ...profile.encryptionSkillTypeIDs,
      ...profile.scienceSkillTypeIDs,
    ]) {
      assert.equal(Number(pilot.skills[String(typeID)]), wanted.activityLevel);
    }
    assertPrerequisitesHeld(pilot);
  }
});

test("lower tiers get one heritage-matched complete recipe profile", { skip }, () => {
  for (const [heritage, raceID] of Object.entries(RACE_ID_BY_HERITAGE)) {
    const pilot = makePilot({
      pilotID: 2_126_002_000 + raceID,
      tier: "entry",
      raceID,
    });
    policy.applyToWorkforce(makeState([pilot]), { force: true, nowMs: 2000 });
    assert.equal(pilot.manufacturerResearchSkillProfile.heritage, heritage);
    assert.equal(pilot.manufacturerResearchSkillProfile.scope, "specialised");
  }
});

test("an un-tiered played workforce is distributed 20/40/30/10 and migrated once",
  { skip }, () => {
    const pilots = Array.from({ length: 10 }, (_, index) => {
      const pilot = makePilot({ pilotID: 2_126_003_000 + index, raceID: 1 });
      delete pilot.skillTier;
      return pilot;
    });
    const state = makeState(pilots);
    const first = policy.applyToWorkforce(state, { nowMs: 3000 });
    assert.equal(first.success, true);
    assert.equal(first.migrated, 10);
    assert.deepEqual(first.assigned, {
      entry: 2,
      competent: 4,
      experienced: 3,
      specialist: 1,
    });
    assert.equal(state.manufacturerResearchSkillPolicy.appliedAtMs, 3000);

    const afterFirst = JSON.stringify(state);
    const second = policy.applyToWorkforce(state, { nowMs: 4000 });
    assert.equal(second.applied, false);
    assert.equal(second.migrated, 0);
    assert.equal(JSON.stringify(state), afterFirst, "the receipt did not make the rerun inert");
});

test("the migration removes stale broad R&D skills from an entry profile", { skip }, () => {
  const pilot = makePilot({ tier: "entry", raceID: 1 });
  for (const profile of policy.listShipInventionSpecializations()) {
    pilot.skills[String(profile.encryptionSkillTypeID)] = 5;
    for (const typeID of profile.scienceSkillTypeIDs) {
      pilot.skills[String(typeID)] = 5;
    }
  }
  pilot.skills[String(skillID("Research Project Management"))] = 5;
  pilot.skills[String(skillID("Advanced Laboratory Operation"))] = 5;

  policy.applyToWorkforce(makeState([pilot]), { force: true, nowMs: 5000 });
  const profile = pilot.manufacturerResearchSkillProfile;
  const heldEncryption = new Set(
    policy.listShipInventionSpecializations()
      .map((entry) => entry.encryptionSkillTypeID)
      .filter((typeID) => Number(pilot.skills[String(typeID)]) > 0),
  );
  const heldFields = new Set(
    policy.listShipInventionSpecializations()
      .flatMap((entry) => entry.scienceSkillTypeIDs)
      .filter((typeID) => Number(pilot.skills[String(typeID)]) > 0),
  );
  assert.deepEqual([...heldEncryption], profile.encryptionSkillTypeIDs);
  assert.deepEqual([...heldFields].sort((a, b) => a - b), profile.scienceSkillTypeIDs);
  assert.equal(level(pilot, "Research Project Management"), 0);
  assert.equal(level(pilot, "Advanced Laboratory Operation"), 0);
});

test("revision 1 receipts upgrade once to synchronize persisted slot fields", { skip }, () => {
  const pilot = makePilot({ tier: "entry", raceID: 1 });
  pilot.scienceSlots = 10;
  pilot.researchProjectSlots = 6;
  pilot.manufacturerResearchSkillProfile = { policyRevision: 1 };
  const state = makeState([pilot]);
  state.manufacturerResearchSkillPolicy = {
    policyID: policy.POLICY_ID,
    policyRevision: 1,
    pilotCount: 1,
    nextIndustryPilotNumber: state.nextIndustryPilotNumber,
    appliedAtMs: 4000,
  };

  const upgraded = policy.applyToWorkforce(state, { nowMs: 5500 });
  assert.equal(upgraded.applied, true);
  assert.equal(pilot.researchProjectSlots, 1);
  assert.equal(pilot.scienceSlots, 2);
  assert.equal(
    state.manufacturerResearchSkillPolicy.policyRevision,
    policy.POLICY_REVISION,
  );
  assert.equal(policy.applyToWorkforce(state, { nowMs: 5600 }).applied, false);
});

test("the workforce seed path migrates existing pilots and then uses its receipt",
  { skip: skipWorld || skip }, () => {
  const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
  const catalog = require(path.join(ambientPath, "livingEconomyCatalog"));
  const pilot = makePilot({ tier: "entry", raceID: 1 });
  pilot.career = "manufacturer";
  const station = catalog.STATIONS.find(row => Number(row.factionID) === 500001 &&
    Object.keys(row.production || {}).length > 0);
  assert.ok(station, "the fixture faction has a production-capable station");
  pilot.stationID = Number(station.stationID);
  pilot.corporationID = Number(station.corporationID);
  const state = {
    ...makeState([pilot]),
    industryWorkforceSeededAtMs: 1,
    metrics: {},
  };

  const first = workforce.seed(state, 6000, [station]);
  assert.equal(first.created, 9);
  assert.equal(first.total, 10);
  assert.equal(workforce.auditCareerCoverage(state).cells.find(row => row.factionID === station.factionID).pilots, 10);
  assert.equal(first.researchSkills.applied, true);
  assert.equal(first.researchSkills.migrated, 10);
  const afterFirst = JSON.stringify(state);

  const second = workforce.seed(state, 7000, [station]);
  assert.equal(second.researchSkills.applied, false);
  assert.equal(JSON.stringify(state), afterFirst);
});

test("the one-off receipt and pilot profile survive state normalization", { skip }, () => {
  const livingEconomyState = require(path.join(ambientPath, "livingEconomyState"));
  const pilot = makePilot({ tier: "competent", raceID: 8 });
  const state = makeState([pilot]);

  const applied = policy.applyToWorkforce(state, { force: true, nowMs: 7500 });
  assert.equal(applied.success, true);
  const restored = livingEconomyState._testing.normalizeState(
    JSON.parse(JSON.stringify(state)),
  );

  assert.equal(policy.isWorkforceCurrent(restored), true);
  assert.deepEqual(
    restored.manufacturerResearchSkillPolicy,
    state.manufacturerResearchSkillPolicy,
  );
  assert.deepEqual(
    restored.industryPilots[String(pilot.pilotID)].manufacturerResearchSkillProfile,
    pilot.manufacturerResearchSkillProfile,
  );
});

test("the current world seeds production-capable manufacturers for all nine factions once",
  { skip: skipWorld || skip }, () => {
  const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
  const livingCoverage = require(path.join(ambientPath, "livingUniverseCoverage"));
  const placement = require(path.join(ambientPath, "livingFactionPlacementPolicy"));
  const state = {
    industryPilots: {},
    nextIndustryPilotNumber: 1,
    industryWorkforceSeededAtMs: 0,
    metrics: {},
  };

  // Seed the way production does: from the authoritative actor population (ten
  // Manufacturers per faction, Serpentis at its headquarters) against the faction
  // industry view. The legacy catalog seed cannot staff Serpentis, whose own stations
  // carry no production profile in the catalog.
  const { actors, stations } = require("./helpers/authoritativeManufacturers")
    .buildNineFactionManufacturers();
  const seedFrom = nowMs => workforce.seed(state, nowMs, stations, { authoritativeManufacturerActors: actors });
  const first = seedFrom(8000);
  assert.ok(first.created >= 90);
  assert.equal(first.total, first.created);
  assert.equal(first.researchSkills.migrated, first.created);
  assert.equal(Object.values(first.researchSkills.assigned).reduce((sum, count) => sum + count, 0), first.created);
  const countsByFaction = new Map(placement.ACTIVE_FACTION_IDS.map(factionID => [factionID, 0]));
  for (const pilot of Object.values(state.industryPilots)) {
    assert.equal(livingCoverage.isCoveredFactionID(pilot.factionID), true);
    assert.ok(workforce.manufacturingSlots(pilot) > 0);
    assert.ok(policy.TIER_POLICY[pilot.skillTier]);
    if (pilot.career === "manufacturer") {
      // Actor-backed rows carry no legacy canonicalEmployerFactionID; the operating
      // faction is what the coverage audit counts, and the employer must be legal for it.
      assert.equal(pilot.productionCapable, true);
      assert.equal(workforce.isEligiblePilotEmployer(pilot), true);
      const factionID = Number(pilot.operatingFactionID || pilot.factionID);
      countsByFaction.set(factionID, (countsByFaction.get(factionID) || 0) + 1);
    }
    assert.equal(
      pilot.manufacturerResearchSkillProfile.policyRevision,
      policy.POLICY_REVISION,
    );
  }
  for (const [factionID, count] of countsByFaction) {
    assert.ok(count >= 10, `${factionID} has ${count} production-capable workers`);
  }

  // The actor path converges in two seeds: the first syncs the identities and applies
  // the skill policy, the second fills the employer fields and the research-slot
  // projection on the new rows (the legacy path made them in one pass). From then on
  // the seed is a no-op, which is what production's per-pulse call relies on.
  const settled = seedFrom(9000);
  assert.equal(settled.created, 0);
  const afterSettling = JSON.stringify(state);
  const third = seedFrom(10000);
  assert.equal(third.created, 0);
  assert.equal(third.researchSkills.applied, false);
  // Strictly: no stamp, timestamp or projection changes once settled, or every pulse
  // would dirty and rewrite the rows.
  assert.equal(JSON.stringify(state), afterSettling);
});

test("the employer migration preserves existing employers and active work",
  { skip: skipWorld }, () => {
  const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
  const catalog = require(path.join(ambientPath, "livingEconomyCatalog"));
  const empireStation = catalog.STATIONS.find((station) => (
    station.factionID === 500001 && Number(station.corporationID) > 0
  ));
  const triglavianStation = catalog.STATIONS.find((station) => (
    station.factionID === 500029 && Number(station.corporationID) > 0
  ));
  assert.ok(empireStation);
  assert.ok(triglavianStation);
  const makeWorker = (pilotID, station) => ({
    pilotID,
    characterID: pilotID,
    corporationID: Number(station.corporationID),
    stationID: Number(station.stationID),
    factionID: Number(station.factionID),
    raceID: Number(station.raceID) || 0,
  });
  const empirePilot = makeWorker(2_126_900_001, empireStation);
  const triglavianPilot = makeWorker(2_126_900_002, triglavianStation);
  const state = {
    industryPilots: {
      [empirePilot.pilotID]: empirePilot,
      [triglavianPilot.pilotID]: triglavianPilot,
    },
    industryJobs: {
      active: { pilotID: triglavianPilot.pilotID, status: "running" },
    },
    nextIndustryPilotNumber: 3,
    metrics: {},
  };

  const deferred = workforce.reconcileEmployerPolicy(state);
  assert.equal(deferred.removed, 0);
  assert.equal(deferred.deferred, 1);
  assert.ok(state.industryPilots[triglavianPilot.pilotID]);
  assert.equal(triglavianPilot.corporationID, Number(triglavianStation.corporationID));
  assert.equal(triglavianPilot.employerPolicyGrandfathered, true);
  assert.equal(state.industryWorkforceEmployerPolicyRevision, workforce.EMPLOYER_POLICY_REVISION);
  assert.equal(
    workforce.choosePilot(state, triglavianStation.stationID, "manufacturing"),
    null,
  );

  state.industryJobs.active.status = "completed";
  const settled = workforce.reconcileEmployerPolicy(state);
  assert.equal(settled.removed, 0);
  assert.equal(settled.deferred, 0);
  assert.ok(state.industryPilots[empirePilot.pilotID]);
  assert.equal(state.industryPilots[triglavianPilot.pilotID].corporationID,
    Number(triglavianStation.corporationID));
  assert.equal(
    state.industryWorkforceEmployerPolicyRevision,
    workforce.EMPLOYER_POLICY_REVISION,
  );
});

// ---------------------------------------------------------------------------
// Issue #273, owner decisions of 6 Oct 2026: "Every Manufacturer pilot has
// slots as per their skill tier, NOT one build slot per person" -- the "same
// number as used already for research" -- in "separate pools"; "Give every
// faction the same tier mix in new worlds, we keep ours as is"; and copying
// capped at "1/4 of the production slots per faction".
// ---------------------------------------------------------------------------

const BUILD_SLOTS_BY_TIER = Object.freeze({ entry: 2, competent: 7, experienced: 9, specialist: 10 });

// A saved Manufacturer as the played world holds one today: tiered, with the
// revision-2 R&D profile, no Mass Production skill and one build slot.
function revisionTwoWorld(pilots) {
  const state = makeState(pilots);
  assert.equal(policy.applyToWorkforce(state, { force: true, nowMs: 1000 }).success, true);
  for (const pilot of pilots) {
    delete pilot.skills[String(skillID("Mass Production"))];
    delete pilot.skills[String(skillID("Advanced Mass Production"))];
    delete pilot.manufacturerResearchSkillProfile.manufacturingJobSlots;
    pilot.manufacturerResearchSkillProfile.policyRevision = 2;
    pilot.manufacturingSlots = 1;
  }
  state.manufacturerResearchSkillPolicy.policyRevision = 2;
  return state;
}

function unevenPlayedPilots() {
  // Two factions with the uneven mixes the played world has (Minmatar all
  // entry; Angel experienced and specialist).
  const tiers = { 500002: ["entry", "entry", "entry", "entry"],
    500011: ["experienced", "experienced", "specialist", "specialist"] };
  return Object.entries(tiers).flatMap(([factionID, list], group) => list.map((tier, index) => ({
    ...makePilot({ pilotID: 2_126_005_000 + (group * 10) + index, tier, raceID: group ? 2 : 1 }),
    factionID: Number(factionID), operatingFactionID: Number(factionID),
  })));
}

test("build slots are 2/7/9/10 by tier, from one table beside the research slots", { skip }, () => {
  const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
  for (const [tier, slots] of Object.entries(BUILD_SLOTS_BY_TIER)) {
    assert.equal(policy.TIER_POLICY[tier].manufacturingJobSlots, slots);
    assert.equal(policy.TIER_POLICY[tier].scienceJobSlots, slots, "the same number as research");
    assert.equal(policy.manufacturingSlotsForTier(tier), slots);
    const pilot = makePilot({ tier, pilotID: 2_126_004_000 + slots });
    assert.equal(workforce.manufacturingSlots(pilot), 1, "one build slot before the policy");
    assert.equal(policy.applyToWorkforce(makeState([pilot]), { force: true, nowMs: 1 }).success, true);
    // Every reader derives the same number: the scheduler from the skill map,
    // the persisted read field, and the profile.
    assert.equal(workforce.manufacturingSlots(pilot), slots);
    assert.equal(workforce.scienceSlots(pilot), slots);
    assert.equal(pilot.manufacturingSlots, slots);
    assert.equal(pilot.manufacturerResearchSkillProfile.manufacturingJobSlots, slots);
    assert.equal(1 + level(pilot, "Mass Production") + level(pilot, "Advanced Mass Production"), slots);
    for (const [requiredSkillTypeID, requiredLevel] of collectRequiredSkillClosure([
      skillID("Mass Production"),
      ...(level(pilot, "Advanced Mass Production") > 0 ? [skillID("Advanced Mass Production")] : []),
    ])) {
      assert.ok(Number(pilot.skills[String(requiredSkillTypeID)]) >= requiredLevel,
        `${requiredSkillTypeID} is below prerequisite level ${requiredLevel}`);
    }
  }
});

test("a Manufacturer's build and research slots are two pools of the tier's size", { skip }, () => {
  const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
  const pilot = { ...makePilot({ tier: "competent" }), career: "manufacturer", factionID: 500001,
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { schedulerEligible: true, available: true } };
  const state = makeState([pilot]);
  policy.applyToWorkforce(state, { force: true, nowMs: 1 });
  const job = (id, activityGroup) => ({ jobID: id, status: "running", activityGroup, pilotID: pilot.pilotID,
    stationID: pilot.stationID });
  state.industryJobs = Object.fromEntries(Array.from({ length: 7 }, (_, index) =>
    [`science-${index}`, job(`science-${index}`, "science")]));
  const capacity = group => workforce.collectPilotCapacity(state, group).candidates
    .map(row => [row.used, row.limit]);
  assert.deepEqual(capacity("science"), [[7, 7]]);
  assert.deepEqual(capacity("manufacturing"), [[0, 7]], "research never uses a build slot");
  assert.equal(workforce.choosePilot(state, pilot.stationID, "science"), null);
  assert.equal(workforce.choosePilot(state, pilot.stationID, "manufacturing"), pilot);

  state.industryJobs = Object.fromEntries(Array.from({ length: 7 }, (_, index) =>
    [`build-${index}`, job(`build-${index}`, "manufacturing")]));
  assert.deepEqual(capacity("manufacturing"), [[7, 7]]);
  assert.deepEqual(capacity("science"), [[0, 7]], "building never waits behind research");
  assert.equal(workforce.choosePilot(state, pilot.stationID, "manufacturing"), null);
  assert.equal(workforce.choosePilot(state, pilot.stationID, "science"), pilot);
  const index = workforce.createWorkerIndex(state);
  assert.equal(index.factionBuildSlots(500001), 7);
  assert.equal(index.factionCopySlotCap(500001), 1);
});

test("the copying cap is a quarter of the faction's build slots, rounded down, at least one",
  () => {
    assert.equal(policy.COPY_SHARE_OF_BUILD_SLOTS, 0.25);
    // New world 69; the played world's Minmatar 20, Guristas 50, Angel 94.
    for (const [buildSlots, cap] of [[69, 17], [20, 5], [50, 12], [94, 23], [4, 1], [2, 1], [1, 1], [0, 0]]) {
      assert.equal(policy.copySlotCapForBuildSlots(buildSlots), cap, `${buildSlots} build slots`);
    }
  });

test("a saved world gains build slots by tier exactly once and keeps everything else",
  { skip }, () => {
    const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
    const pilots = unevenPlayedPilots();
    const state = revisionTwoWorld(pilots);
    // A Manufacturer who has moved workplace since the R&D skills were dealt.
    pilots[0].stationID = 60000007;
    const before = JSON.parse(JSON.stringify(state));
    assert.equal(policy.isWorkforceCurrent(state), false, "a revision-2 receipt is not current");
    assert.ok(pilots.every(pilot => workforce.manufacturingSlots(pilot) === 1));

    const upgraded = policy.applyToWorkforce(state, { nowMs: 5000 });
    assert.equal(upgraded.applied, true);
    assert.equal(upgraded.migrated, pilots.length);
    assert.equal(state.manufacturerResearchSkillPolicy.policyRevision, policy.POLICY_REVISION);
    assert.deepEqual(Object.keys(state.industryPilots), Object.keys(before.industryPilots), "no reseed");
    const buildSkillIDs = new Set([skillID("Mass Production"), skillID("Advanced Mass Production")].map(String));
    for (const pilot of pilots) {
      const old = before.industryPilots[String(pilot.pilotID)];
      assert.equal(pilot.skillTier, old.skillTier, "the played world keeps its tiers");
      assert.equal(pilot.pilotID, old.pilotID);
      assert.equal(pilot.stationID, old.stationID);
      assert.equal(workforce.manufacturingSlots(pilot), BUILD_SLOTS_BY_TIER[pilot.skillTier]);
      assert.equal(pilot.manufacturingSlots, BUILD_SLOTS_BY_TIER[pilot.skillTier]);
      assert.equal(workforce.scienceSlots(pilot), BUILD_SLOTS_BY_TIER[pilot.skillTier]);
      assert.equal(pilot.scienceSlots, old.scienceSlots);
      assert.equal(pilot.researchProjectSlots, old.researchProjectSlots);
      assert.deepEqual(
        Object.fromEntries(Object.entries(pilot.skills).filter(([typeID]) => !buildSkillIDs.has(typeID))),
        old.skills,
        "no skill other than the two build skills changed",
      );
      const { manufacturingJobSlots, policyRevision, ...profile } = pilot.manufacturerResearchSkillProfile;
      const { policyRevision: oldRevision, ...oldProfile } = old.manufacturerResearchSkillProfile;
      assert.deepEqual(profile, oldProfile, "the invention specialisation was not redrawn");
      assert.equal(oldRevision, 2);
      assert.equal(policyRevision, policy.POLICY_REVISION);
    }
    const index = workforce.createWorkerIndex(state);
    assert.equal(index.factionBuildSlots(500002), 8, "four entry Manufacturers");
    assert.equal(index.factionBuildSlots(500011), 38, "two experienced and two specialists");

    const settled = JSON.stringify(state);
    const again = policy.applyToWorkforce(state, { nowMs: 6000 });
    assert.equal(again.applied, false);
    assert.equal(again.migrated, 0);
    assert.equal(JSON.stringify(state), settled, "the receipt makes every later pulse a no-op");
    const restarted = require(path.join(ambientPath, "livingEconomyState"))._testing
      .normalizeState(JSON.parse(settled));
    assert.equal(policy.isWorkforceCurrent(restarted), true);
    assert.equal(policy.applyToWorkforce(restarted, { nowMs: 7000 }).applied, false);
  });

test("a restart half-way through the build-slot upgrade ends in the same world", { skip }, () => {
  const clean = revisionTwoWorld(unevenPlayedPilots());
  policy.applyToWorkforce(clean, { nowMs: 5000 });

  // The interrupted run: half of the Manufacturers were saved upgraded, the
  // other half and the receipt were not.
  const donor = revisionTwoWorld(unevenPlayedPilots());
  policy.applyToWorkforce(donor, { nowMs: 5000 });
  const interrupted = revisionTwoWorld(unevenPlayedPilots());
  for (const pilotID of Object.keys(interrupted.industryPilots).filter((_, index) => index % 2 === 0)) {
    interrupted.industryPilots[pilotID] = JSON.parse(JSON.stringify(donor.industryPilots[pilotID]));
  }
  assert.equal(interrupted.manufacturerResearchSkillPolicy.policyRevision, 2);
  const restarted = JSON.parse(JSON.stringify(interrupted));

  const resumed = policy.applyToWorkforce(restarted, { nowMs: 5000 });
  assert.equal(resumed.applied, true);
  assert.equal(resumed.migrated, Object.keys(restarted.industryPilots).length / 2,
    "only the Manufacturers the first run did not reach were changed");
  assert.deepEqual(restarted, JSON.parse(JSON.stringify(clean)));
  assert.equal(policy.applyToWorkforce(restarted, { nowMs: 9000 }).applied, false);
});

test("a new world gives every faction 2/4/3/1 Manufacturers and 69 + 69 slots, each at a staffed workplace",
  { skip: skipWorld || skip }, () => {
    const workforce = require(path.join(ambientPath, "livingEconomyIndustrialWorkforce"));
    const placement = require(path.join(ambientPath, "livingFactionPlacementPolicy"));
    const state = { industryPilots: {}, nextIndustryPilotNumber: 1, industryWorkforceSeededAtMs: 0, metrics: {} };
    const { actors, stations } = require("./helpers/authoritativeManufacturers")
      .buildNineFactionManufacturers();
    const seedFrom = nowMs => workforce.seed(state, nowMs, stations, { authoritativeManufacturerActors: actors });
    const first = seedFrom(8000);
    seedFrom(9000);
    assert.equal(placement.ACTIVE_FACTION_IDS.length, 9);
    assert.equal(Object.keys(state.industryPilots).length, 90);

    const stationByID = new Map(stations.map(station => [Number(station.stationID), station]));
    const index = workforce.createWorkerIndex(state);
    const coverage = workforce.auditCareerCoverage(state);
    for (const factionID of placement.ACTIVE_FACTION_IDS) {
      const pilots = Object.values(state.industryPilots)
        .filter(pilot => Number(pilot.operatingFactionID || pilot.factionID) === factionID);
      const tiers = { entry: 0, competent: 0, experienced: 0, specialist: 0 };
      for (const pilot of pilots) tiers[pilot.skillTier] += 1;
      assert.deepEqual(tiers, { entry: 2, competent: 4, experienced: 3, specialist: 1 }, `faction ${factionID}`);
      assert.deepEqual(first.researchSkills.byFaction[String(factionID)].assigned, tiers);
      assert.equal(pilots.reduce((sum, pilot) => sum + workforce.manufacturingSlots(pilot), 0), 69);
      assert.equal(pilots.reduce((sum, pilot) => sum + workforce.scienceSlots(pilot), 0), 69);
      assert.equal(pilots.reduce((sum, pilot) => sum + pilot.manufacturingSlots, 0), 69);
      assert.equal(pilots.reduce((sum, pilot) => sum + pilot.researchSlots, 0), 69);
      const cell = coverage.cells.find(row => row.factionID === factionID);
      assert.equal(cell.productionSlots, 69, "the coverage audit agrees");
      assert.equal(cell.researchSlots, 69);
      assert.equal(index.factionBuildSlots(factionID), 69);
      assert.equal(index.factionCopySlotCap(factionID), 17);

      // Owner: "Every faction needs to have staffed workplaces for each one of
      // their Manufacturer role pilots. These workplaces can be shared" and
      // "Manufacturers can stay in those two stations per faction".
      const workplaces = new Set(pilots.map(pilot => Number(pilot.stationID)));
      assert.ok(workplaces.size >= 1 && workplaces.size <= 2,
        `faction ${factionID} works at ${workplaces.size} station(s)`);
      let freeBuild = 0;
      let freeResearch = 0;
      for (const stationID of workplaces) {
        const station = stationByID.get(stationID);
        assert.ok(station, `workplace ${stationID} is in the faction's industry view`);
        assert.equal(Number(station.factionID), factionID);
        assert.equal(index.hasWorker(stationID), true);
        freeBuild += index.freeSlots(stationID, "manufacturing");
        freeResearch += index.freeSlots(stationID, "science");
      }
      for (const pilot of pilots) {
        assert.equal(workforce.isSchedulablePilotRow(pilot, "manufacturing"), true,
          `${pilot.name} can be handed build work at ${pilot.stationID}`);
        assert.equal(workforce.isSchedulablePilotRow(pilot, "science"), true);
      }
      assert.equal(freeBuild, 69, "every build slot is on offer at a workplace");
      assert.equal(freeResearch, 69);
    }
  });
