require("./helpers/isolatedGameStore");

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const bridge = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const inspector = require("../src/space/npc/ambientTraffic/livingEconomyInspector");
const economyState = require("../src/space/npc/ambientTraffic/livingEconomyState");
const placement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");

const STATION = {
  stationID: 60_000_001,
  systemID: 30_000_001,
  production: { basic: 1 },
};

function actor(index, factionID = 500_001, overrides = {}) {
  return {
    actorID: `manufacturer-actor-${factionID}-${index}`,
    role: "manufacturer",
    roleAssignment: "manufacturer",
    homeStationID: STATION.stationID,
    homeSystemID: STATION.systemID,
    corporationID: 1_000_001,
    factionID,
    pilot: {
      characterID: 900_000_000 + index,
      characterName: `Manufacturer ${index}`,
    },
    pilotSkills: [],
    ...overrides,
  };
}

function state() {
  return economyState.buildDefaultState();
}

function stationMap() {
  return new Map([[STATION.stationID, STATION]]);
}

test("a retiring Manufacturer keeps identity and active work but cannot receive new work", () => {
  const current = state();
  const retiring = actor(999, 500_001, {
    retirementOperationID: "allocation-retirement:2:400:manufacturer-flight",
  });
  bridge.syncAuthoritativeManufacturers(current, [retiring], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const row = Object.values(current.industryPilots)[0];
  assert.equal(row.authoritativeActorID, retiring.actorID);
  assert.equal(row.retirementOperationID, retiring.retirementOperationID);
  assert.equal(bridge.isIndustryWorkSchedulable(row), false);
});
test("a capsuleer's installed factory job finishes while new work waits for their physical return", async t => {
  const current = state(), manufacturer = actor(1000);
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], { nowMs: 100, stationByID: stationMap() });
  const row = Object.values(current.industryPilots)[0], pilotID = row.pilotID;
  row.activeWorkID = "installed";
  const job = current.industryJobs.installed = { jobID: "installed", pilotID,
    manufacturerIdentityID: row.manufacturerIdentityID, corporationID: manufacturer.corporationID,
    stationID: STATION.stationID, activity: "manufacturing", status: "running", endsAtMs: 200,
    productTypeID: 34, productQuantity: 7, outputValueISK: 14, runs: 1 };
  manufacturer.capsuleerRecovery = { homeStationID: 60_000_002, phase: "travelling" };
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], { nowMs: 150, stationByID: stationMap() });
  const recovering = Object.values(current.industryPilots)[0];
  assert.equal(recovering.pilotID, pilotID); assert.equal(recovering.activeWorkID, "installed");
  assert.equal(bridge.isIndustryWorkSchedulable(recovering), false);
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  t.mock.method(catalog, "getStation", () => STATION);
  t.mock.method(catalog, "getGood", () => ({ typeID: 34 }));
  let produced = 0;
  assert.equal(await industry._testing.completeJob(current, job, new Map(), { adjustStock: async adjustment => {
    produced += adjustment.deltaQuantity; return { success: true }; } }, 200), true);
  assert.equal(job.status, "completed"); assert.equal(produced, 7);
  assert.equal(bridge.isIndustryWorkSchedulable(recovering), false);
  delete manufacturer.capsuleerRecovery;
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], { nowMs: 250, stationByID: stationMap() });
  assert.equal(bridge.isIndustryWorkSchedulable(Object.values(current.industryPilots)[0]), true);
  assert.equal(Object.values(current.industryPilots)[0].stationID, STATION.stationID);
});

test("a fresh nine-faction allocation syncs exactly ninety authoritative Manufacturers", () => {
  assert.equal(bridge.isManufacturerActor({
    role: "hauler",
    roleAssignment: "manufacturer",
    coverageRoles: ["manufacturer", "hauler", "hauler"],
  }), false, "mixed-flight metadata must not promote its haulers");
  const actors = placement.ACTIVE_FACTION_IDS.flatMap((factionID, factionIndex) => (
    Array.from({ length: 10 }, (_, index) => actor(
      (factionIndex * 10) + index + 1,
      factionID,
      // Fresh population actors reach the economy before the pilot directory
      // attaches its presentation record. The bridge must still derive the
      // same stable character reference from the actor ID.
      { pilot: null },
    ))
  ));
  const current = state();
  const result = bridge.syncAuthoritativeManufacturers(current, actors, {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });

  assert.equal(result.authoritative, 90);
  assert.equal(Object.keys(current.industryPilots).length, 90);
  assert.equal(inspector.summarizeIndustryWorkforce(current).total, 90);
  const seeded = workforce.seed(current, 1_700_000_000_001, [STATION], {
    authoritativeManufacturerActors: actors,
  });
  assert.equal(seeded.total, 90, "authoritative seeding must not add a second workforce");
  const byFaction = new Map();
  for (const row of Object.values(current.industryPilots)) {
    assert.equal(row.career, "manufacturer");
    assert.equal(row.role, "manufacturer");
    assert.equal(row.identityStatus, "authoritative");
    const actorNumber = Number(String(row.authoritativeActorID).match(/(\d+)$/)[1]);
    assert.equal(row.characterID, 2_120_000_000 + actorNumber);
    assert.equal(row.currentAssignment, null);
    assert.equal(row.reservationState, "none");
    assert.equal(row.productionCapability.identityID, row.manufacturerIdentityID);
    assert.equal(row.researchCapability.identityID, row.manufacturerIdentityID);
    assert.equal(row.intrinsicCapability.capable, true);
    assert.equal(row.productionCapability.capable, true);
    assert.equal(row.researchCapability.capable, true);
    assert.equal(row.industryWorkAvailability.available, true);
    assert.equal(row.industryWorkAvailability.operational, false);
    assert.equal(
      row.industryWorkAvailability.blocker,
      "AWAITING_SCHEDULER",
    );
    byFaction.set(row.factionID, (byFaction.get(row.factionID) || 0) + 1);
  }
  assert.deepEqual(
    placement.ACTIVE_FACTION_IDS.map((factionID) => byFaction.get(factionID)),
    Array(9).fill(10),
  );
  assert.deepEqual(
    placement.PIRATE_FACTION_IDS.map((factionID) => byFaction.get(factionID)),
    Array(5).fill(10),
    "pirate factions remain in the Manufacturer allocation",
  );
  const coverage = workforce.auditCareerCoverage(current);
  assert.equal(coverage.allocatedManufacturerIdentities, 90);
  assert.equal(coverage.intrinsicManufacturingCapableManufacturers, 90);
  assert.equal(coverage.intrinsicResearchCapableManufacturers, 90);
  assert.equal(coverage.manufacturersWithUsableIndustryWork, 90);
  assert.equal(coverage.workOperationalManufacturers, 0);

  const restored = economyState._testing.normalizeState(JSON.parse(JSON.stringify(current)));
  const restarted = bridge.syncAuthoritativeManufacturers(restored, actors, {
    nowMs: 1_700_000_001_000,
    stationByID: stationMap(),
  });
  assert.equal(Object.keys(restored.industryPilots).length, 90);
  assert.equal(restarted.created, 0);
  assert.equal(restarted.changed, false);
});

test("research specialization counts once and both industry lanes retain the authoritative identity", () => {
  const current = state();
  const specializedActor = actor(1, 500_001, { roleAssignment: "researcher" });
  bridge.syncAuthoritativeManufacturers(current, [specializedActor], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);
  pilot.skills = {
    3380: 5,
    3387: 5,
    24625: 1,
    3406: 5,
    24624: 1,
  };
  pilot.manufacturingSlots = 7;
  pilot.scienceSlots = 7;
  assert.equal(pilot.career, "manufacturer");
  assert.equal(pilot.researchSpecialization, true);
  assert.equal(inspector.summarizeIndustryWorkforce(current).total, 1);

  const selected = workforce.choosePilot(current, STATION.stationID, "manufacturing");
  assert.equal(selected, pilot);
  assert.equal(workforce.choosePilot(current, STATION.stationID, "science"), pilot);
  assert.equal(bridge.getIdentityID(selected), pilot.manufacturerIdentityID);

  const candidate = {
    station: STATION,
    good: { typeID: 34, name: "Tritanium", priceAnchor: 1 },
    recipe: { timePerRunSeconds: 1, materials: [] },
    runs: 1,
    outputQuantity: 1,
  };
  const blueprint = {
    blueprintAssetID: "bpc-1",
    blueprintTypeID: 100,
    productTypeID: 34,
    materialEfficiency: 0,
    timeEfficiency: 0,
  };
  const manufacturingJob = industry._testing.createManufacturingJob(
    current,
    candidate,
    blueprint,
    selected,
    new Map(),
    () => ({ quantity: 100, price: 1 }),
    1_700_000_000_000,
  );
  assert.equal(manufacturingJob.manufacturerIdentityID, pilot.manufacturerIdentityID);
  assert.equal(manufacturingJob.authoritativeManufacturerID, pilot.manufacturerIdentityID);

  const original = {
    blueprintAssetID: "bpo-1",
    blueprintTypeID: 101,
    productTypeID: 34,
    materialEfficiency: 0,
    timeEfficiency: 0,
    original: true,
  };
  current.industryBlueprints[original.blueprintAssetID] = original;
  const researchJob = industry._testing.createBlueprintJob(
    current,
    {
      ...candidate,
      recipe: {
        materialResearchTimeSeconds: 1,
        timeResearchTimeSeconds: 1,
        copyingTimeSeconds: 1,
        maxProductionLimit: 10,
      },
      runs: 1,
    },
    original,
    industry.ACTIVITY.RESEARCH_MATERIAL,
    selected,
    1_700_000_000_000,
  );
  assert.equal(researchJob.manufacturerIdentityID, pilot.manufacturerIdentityID);
  assert.equal(researchJob.authoritativeManufacturerID, pilot.manufacturerIdentityID);
});

test("legacy industry state keeps its pilot reference and gains an explicit link without creating a second person", () => {
  const current = state();
  current.projects = {
    project: {
      projectID: "project",
      pilotID: 7_001,
      procurement: { reservations: { nested: { characterID: 900_000_001 } } },
    },
  };
  current.reservations = { reservation: { reservationID: "reservation", pilotID: 7_001 } };
  current.manufacturerResearchWorkflows = {
    workflow: { legs: { research: { pilotID: 7_001 } } },
  };
  current.journeys = {
    journey: { journeyID: "journey", pilotID: 7_001, route: ["home", "station"] },
  };
  current.industryJobs.legacy = {
    jobID: "legacy",
    status: "running",
    pilotID: 7_001,
  };
  current.industryPilots["7001"] = {
    pilotID: 7_001,
    characterID: 900_000_001,
    name: "Legacy Manufacturer",
    career: "researcher",
    stationID: STATION.stationID,
    corporationID: 1_000_001,
    factionID: 500_001,
    operatingFactionID: 500_001,
    skills: { 3380: 5 },
  };

  const manufacturer = actor(1, 500_001, { roleAssignment: "researcher" });
  const first = bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const linked = current.industryPilots["7001"];
  const identity = linked.manufacturerIdentityID;
  assert.equal(first.linked, 1);
  assert.equal(Object.keys(current.industryPilots).length, 1);
  assert.equal(linked.pilotID, 7_001);
  assert.equal(linked.name, "Legacy Manufacturer");
  assert.equal(linked.career, "manufacturer");
  assert.equal(linked.researchSpecialization, true);
  for (const row of [
    current.industryJobs.legacy,
    current.projects.project,
    current.reservations.reservation,
    current.manufacturerResearchWorkflows.workflow.legs.research,
    current.journeys.journey,
  ]) {
    assert.equal(row.pilotID, 7_001);
    assert.equal(row.manufacturerIdentityID, identity);
    assert.equal(row.authoritativeManufacturerID, identity);
  }
  const nestedReservation = current.projects.project.procurement.reservations.nested;
  assert.equal(nestedReservation.characterID, 900_000_001);
  assert.equal(nestedReservation.manufacturerIdentityID, identity);
  assert.equal(nestedReservation.authoritativeManufacturerID, identity);

  current.industryPilots["7002"] = {
    pilotID: 7_002,
    characterID: 900_000_002,
    name: "Played World Worker",
    career: "manufacturer",
    stationID: STATION.stationID,
    corporationID: 1_000_001,
    factionID: 500_001,
  };
  const second = bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_001_000,
    stationByID: stationMap(),
  });
  assert.equal(Object.keys(current.industryPilots).length, 2);
  assert.equal(current.industryPilots["7002"].identityStatus, "migration-pending");
  assert.equal(current.industryPilots["7002"].countsAsPopulation, false);
  assert.equal(second.preserved >= 1, true);
  assert.equal(bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_002_000,
    stationByID: stationMap(),
  }).changed, false);
});

test("wrong-faction and ineligible records do not satisfy the Manufacturer floor", () => {
  const production = { allocated: true, operational: true, blocker: null };
  const row = (pilotID, overrides = {}) => ({
    pilotID,
    characterID: pilotID,
    manufacturerIdentityID: `manufacturer:fixture-${pilotID}`,
    identityStatus: "authoritative",
    career: "manufacturer",
    role: "manufacturer",
    corporationID: 1_000_001,
    stationID: 0,
    factionID: 500_001,
    operatingFactionID: 500_001,
    skills: { 3387: 5 },
    productionCapability: production,
    ...overrides,
  });
  const current = state();
  current.industryPilots = {
    valid: row(1),
    foreign: row(2, { corporationID: 0 }),
    wrongFaction: row(3, { factionID: 500_002, operatingFactionID: 500_002 }),
    noWorkPath: row(4, { productionCapability: null }),
  };
  const coverage = workforce.auditCareerCoverage(current);
  const caldari = coverage.cells.find((cell) => cell.factionID === 500_001);
  assert.equal(caldari.pilots, 2);
  assert.equal(caldari.allocatedManufacturerIdentities, 2);
  assert.deepEqual(caldari.pilotIDs, [1, 4]);
  assert.equal(caldari.manufacturersWithUsableIndustryWork, 0);
  assert.deepEqual(caldari.workAvailabilityBlockers, [
    "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH",
  ]);
});

test("a missing facility blocks industry scheduling without removing intrinsic capability", () => {
  const current = state();
  const manufacturer = actor(77, 500_001, {
    homeStationID: 0,
    homeSystemID: 0,
    pilot: null,
  });
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);

  assert.equal(pilot.intrinsicCapability.manufacturing.capable, true);
  assert.equal(pilot.intrinsicCapability.research.capable, true);
  assert.equal(pilot.industryWorkAvailability.available, false);
  assert.equal(
    pilot.industryWorkAvailability.blocker,
    "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH",
  );
  assert.equal(
    workforce.choosePilot(current, 0, "manufacturing"),
    null,
    "the scheduler must not select a Manufacturer without a real facility",
  );
  assert.equal(Object.keys(current.industryJobs).length, 0);
});

test("the stable actor ID repairs a stale persisted actor identity", () => {
  const current = state();
  const manufacturer = actor(91, 500_001, {
    manufacturerIdentityID: "manufacturer:stale-projection",
    authoritativeManufacturerID: "manufacturer:stale-projection",
  });

  assert.equal(
    bridge.getIdentityID(manufacturer),
    "manufacturer:manufacturer-actor-500001-91",
  );
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });

  const [pilot] = Object.values(current.industryPilots);
  assert.equal(manufacturer.manufacturerIdentityID, pilot.manufacturerIdentityID);
  assert.equal(pilot.manufacturerIdentityID, "manufacturer:manufacturer-actor-500001-91");
  assert.equal(pilot.identityStatus, "authoritative");
});

test("a stale projected actor reference cannot override the repaired identity", () => {
  const current = state();
  const manufacturer = actor(99, 500_001);
  current.industryPilots["7099"] = {
    pilotID: 7_099,
    characterID: manufacturer.pilot.characterID,
    actorID: "manufacturer-actor-retired",
    authoritativeActorID: "manufacturer-actor-retired",
    manufacturerIdentityID: "manufacturer:manufacturer-actor-retired",
    authoritativeManufacturerID: "manufacturer:manufacturer-actor-retired",
    identityStatus: "authoritative",
    role: "manufacturer",
    activeWorkID: "active-after-repair",
  };

  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });

  const repaired = current.industryPilots["7099"];
  assert.equal(repaired.actorID, manufacturer.actorID);
  assert.equal(repaired.authoritativeActorID, manufacturer.actorID);
  assert.equal(bridge.getIdentityID(repaired), repaired.manufacturerIdentityID);
  assert.equal(repaired.activeWorkID, "active-after-repair");
});

test("an empty authoritative actor set cannot create an independent workforce", () => {
  const current = state();
  const seeded = workforce.seed(current, 1_700_000_000_000, [STATION], {
    authoritativeManufacturerActors: [],
  });

  assert.equal(seeded.total, 0);
  assert.equal(Object.keys(current.industryPilots).length, 0);
  assert.equal(current.manufacturerIdentityBridge.authoritative, true);
});

test("geographic station changes do not rewrite an existing Manufacturer affiliation", () => {
  const current = state();
  const manufacturer = actor(96, 500_001, {
    homeStationID: 60_000_099,
    homeSystemID: 30_000_099,
    corporationID: 9_999_999,
    factionID: 500_002,
  });
  const identity = `manufacturer:${manufacturer.actorID}`;
  current.industryPilots = {
    "9601": {
      pilotID: 9_601,
      characterID: manufacturer.pilot.characterID,
      manufacturerIdentityID: identity,
      authoritativeManufacturerID: identity,
      identityStatus: "authoritative",
      corporationID: 1_000_001,
      factionID: 500_001,
      operatingFactionID: 500_001,
      stationID: STATION.stationID,
      systemID: STATION.systemID,
      name: "Grandfathered Manufacturer",
    },
  };
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);

  assert.equal(pilot.corporationID, 1_000_001);
  assert.equal(pilot.factionID, 500_001);
  assert.equal(pilot.operatingFactionID, 500_001);
  assert.equal(pilot.stationID, STATION.stationID);
  assert.equal(pilot.systemID, STATION.systemID);
});

test("pirate Manufacturer identity remains authoritative without a production facility", () => {
  const current = state();
  const manufacturer = actor(97, placement.PIRATE_FACTION_IDS[0], {
    homeStationID: 0,
    homeSystemID: 0,
    corporationID: 2_000_001,
    factionID: placement.PIRATE_FACTION_IDS[0],
    pilot: null,
  });
  const result = bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);

  assert.equal(result.authoritative, 1);
  assert.equal(pilot.identityStatus, "authoritative");
  assert.equal(pilot.factionID, placement.PIRATE_FACTION_IDS[0]);
  assert.equal(pilot.industryWorkAvailability.available, false);
  assert.equal(pilot.countsAsPopulation, true);
});

test("authoritative duplicate-row selection is independent of projection ordering", () => {
  const manufacturer = actor(92, 500_001);
  const identity = `manufacturer:${manufacturer.actorID}`;
  const authoritative = {
    pilotID: 7_001,
    characterID: manufacturer.pilot.characterID,
    manufacturerIdentityID: identity,
    authoritativeManufacturerID: identity,
    identityStatus: "authoritative",
    identitySource: "living-universe-manufacturer-actor",
    name: "Authoritative Manufacturer",
    corporationID: 1_000_001,
    stationID: STATION.stationID,
    skills: { 3387: 5 },
    activeWorkID: "industry-job-7001",
  };
  const staleProjection = {
    pilotID: 7_002,
    characterID: manufacturer.pilot.characterID,
    manufacturerIdentityID: identity,
    authoritativeManufacturerID: identity,
    identityStatus: "projection",
    name: "Stale Projection",
    corporationID: 9_999_999,
    stationID: 60_000_099,
    skills: { 3387: 1 },
  };

  for (const rows of [
    [staleProjection, authoritative],
    [authoritative, staleProjection],
  ]) {
    const current = state();
    current.industryPilots = Object.fromEntries(
      rows.map(row => [String(row.pilotID), { ...row }]),
    );
    current.industryJobs = {
      "industry-job-7001": {
        jobID: "industry-job-7001",
        status: "running",
        pilotID: 7_001,
        manufacturerIdentityID: "manufacturer:stale-projection",
      },
    };
    bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
      nowMs: 1_700_000_000_000,
      stationByID: stationMap(),
    });

    assert.equal(current.industryPilots["7001"].name, "Authoritative Manufacturer");
    assert.equal(current.industryPilots["7001"].corporationID, 1_000_001);
    assert.equal(current.industryPilots["7002"].identityStatus, "migration-pending");
    assert.equal(current.industryPilots["7002"].countsAsPopulation, false);
  assert.equal(current.industryJobs["industry-job-7001"].manufacturerIdentityID, identity);
  }
});

test("a stale projection cannot block an exact authoritative job relink", () => {
  const current = state();
  const manufacturer = actor(100, 500_001);
  const identity = `manufacturer:${manufacturer.actorID}`;
  const authoritative = {
    pilotID: 7_101,
    characterID: manufacturer.pilot.characterID,
    manufacturerIdentityID: identity,
    authoritativeManufacturerID: identity,
    identityStatus: "authoritative",
  };
  const staleProjection = {
    pilotID: 7_102,
    characterID: manufacturer.pilot.characterID,
    manufacturerIdentityID: "manufacturer:stale-projection",
    authoritativeManufacturerID: "manufacturer:stale-projection",
    identityStatus: "projection",
  };
  current.industryJobs = {
    "projection-job": {
      jobID: "projection-job",
      status: "running",
      pilotID: authoritative.pilotID,
      manufacturerIdentityID: staleProjection.manufacturerIdentityID,
    },
  };

  bridge.linkStateReferences(current, [authoritative, staleProjection]);

  assert.equal(current.industryJobs["projection-job"].manufacturerIdentityID, identity);
  assert.equal(current.industryJobs["projection-job"].authoritativeManufacturerID, identity);
  assert.equal(bridge.isAuthoritativeRow(staleProjection), false);
});

test("duplicate legacy workers choose the active projection deterministically", () => {
  const manufacturer = actor(93, 500_001);
  const rows = [
    {
      pilotID: 8_001,
      characterID: manufacturer.pilot.characterID,
      name: "Active legacy worker",
      activeWorkID: "legacy-job",
    },
    {
      pilotID: 8_001,
      characterID: manufacturer.pilot.characterID,
      name: "Idle duplicate",
    },
  ];
  const selectedPilotIDs = [];
  for (const orderedRows of [rows, [...rows].reverse()]) {
    const result = bridge.uniqueRows(orderedRows.map(row => ({ ...row })));
    selectedPilotIDs.push(result.rows[0].pilotID);
    assert.equal(result.rows[0].name, "Active legacy worker");
    assert.equal(result.duplicates.length, 1);
  }
  assert.deepEqual(selectedPilotIDs, [8_001, 8_001]);
});

test("an unmatched legacy worker and its active work remain migration-pending", () => {
  const current = state();
  current.industryPilots = {
    "9001": {
      pilotID: 9_001,
      characterID: 999_001,
      name: "Unmatched legacy worker",
      activeWorkID: "legacy-unmatched-job",
    },
  };
  current.industryJobs = {
    "legacy-unmatched-job": {
      jobID: "legacy-unmatched-job",
      status: "running",
      pilotID: 9_001,
    },
  };
  const manufacturer = actor(94, 500_001);
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });

  assert.equal(current.industryPilots["9001"].identityStatus, "migration-pending");
  assert.equal(current.industryPilots["9001"].countsAsPopulation, false);
  assert.equal(current.industryPilots["9001"].activeWorkID, "legacy-unmatched-job");
  assert.equal(current.industryJobs["legacy-unmatched-job"].pilotID, 9_001);
  assert.equal(current.industryJobs["legacy-unmatched-job"].manufacturerIdentityID, undefined);
});

test("identity-linked industry state survives normalized restart assembly", () => {
  const current = state();
  const manufacturer = actor(95, 500_001);
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);
  current.industryJobs = {
    "restart-job": {
      jobID: "restart-job",
      status: "running",
      pilotID: pilot.pilotID,
      manufacturerIdentityID: pilot.manufacturerIdentityID,
      authoritativeManufacturerID: pilot.manufacturerIdentityID,
    },
  };
  current.projects = { "restart-project": { projectID: "restart-project", pilotID: pilot.pilotID } };
  current.reservations = { "restart-reservation": { reservationID: "restart-reservation", pilotID: pilot.pilotID } };
  current.journeys = { "restart-journey": { journeyID: "restart-journey", pilotID: pilot.pilotID } };
  pilot.skills = { 3380: 5, 3387: 5, 3406: 5 };

  const restored = economyState._testing.normalizeState(JSON.parse(JSON.stringify(current)));
  const restart = bridge.syncAuthoritativeManufacturers(restored, [manufacturer], {
    nowMs: 1_700_000_001_000,
    stationByID: stationMap(),
  });
  const [restoredPilot] = Object.values(restored.industryPilots);
  assert.equal(restart.created, 0);
  assert.equal(restoredPilot.manufacturerIdentityID, pilot.manufacturerIdentityID);
  assert.deepEqual(restoredPilot.skills, pilot.skills);
  assert.deepEqual(restored.industryJobs, current.industryJobs);
  for (const row of [
    restored.projects["restart-project"],
    restored.reservations["restart-reservation"],
    restored.journeys["restart-journey"],
  ]) {
    assert.equal(row.pilotID, pilot.pilotID);
    assert.equal(row.manufacturerIdentityID, pilot.manufacturerIdentityID);
    assert.equal(row.authoritativeManufacturerID, pilot.manufacturerIdentityID);
  }
});

test("split persistence reloads jobs, identity rows, skills and sidecar work state", () => {
  const current = state();
  const manufacturer = actor(98, 500_001);
  bridge.syncAuthoritativeManufacturers(current, [manufacturer], {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const [pilot] = Object.values(current.industryPilots);
  current.industryJobs = {
    "persisted-job": {
      jobID: "persisted-job",
      status: "running",
      pilotID: pilot.pilotID,
      manufacturerIdentityID: pilot.manufacturerIdentityID,
      authoritativeManufacturerID: pilot.manufacturerIdentityID,
    },
  };
  current.projects = { "persisted-project": { projectID: "persisted-project", pilotID: pilot.pilotID } };
  current.reservations = { "persisted-reservation": { reservationID: "persisted-reservation", pilotID: pilot.pilotID } };
  current.journeys = { "persisted-journey": { journeyID: "persisted-journey", pilotID: pilot.pilotID } };
  current.stationTrades = {
    "persisted-trade": { tradeID: "persisted-trade", status: "settled", pilotID: pilot.pilotID },
  };
  pilot.skills = { 3380: 5, 3387: 5, 3406: 5 };

  const written = economyState.writeState(current, {
    force: true,
    fullRewrite: true,
    trustedNormalizedState: true,
  });
  assert.equal(written.success, true, written.errorMsg);
  assert.equal(economyState.flushDurably().success, true);
  const reloaded = economyState.readState({ strict: true });
  const [reloadedPilot] = Object.values(reloaded.industryPilots);

  assert.equal(reloadedPilot.manufacturerIdentityID, pilot.manufacturerIdentityID);
  assert.deepEqual(reloadedPilot.skills, pilot.skills);
  assert.deepEqual(reloaded.industryJobs, current.industryJobs);
  assert.deepEqual(reloaded.projects, current.projects);
  assert.deepEqual(reloaded.reservations, current.reservations);
  assert.deepEqual(reloaded.journeys, current.journeys);
  assert.deepEqual(reloaded.stationTrades, current.stationTrades);
  assert.deepEqual(reloaded.manufacturerIdentityBridge, current.manufacturerIdentityBridge);
  assert.equal(economyState.removeState().success, true);
});

test("a Manufacturer with a valid running line is operational in the Industry projection, and unknown stays unknown", () => {
  const current = state();
  const actors = [1, 2, 3].map((index) => actor(index, 500_001));
  bridge.syncAuthoritativeManufacturers(current, actors, {
    nowMs: 1_700_000_000_000,
    stationByID: stationMap(),
  });
  const rows = Object.values(current.industryPilots);
  const [working, reserving, idle] = rows;
  const line = (row, jobID, overrides = {}) => ({
    jobID, status: "running", activity: "manufacturing", activityGroup: "manufacturing",
    manufacturerIdentityID: row.manufacturerIdentityID, pilotID: row.pilotID,
    stationID: row.stationID, corporationID: row.corporationID,
    productTypeID: 34, productQuantity: 1, inputs: [{ typeID: 35, quantity: 1 }], ...overrides,
  });
  // Nothing running: every facility-backed worker is usable and unknown, none operational.
  assert.equal(inspector.summarizeIndustryWorkforce(current).workOperationalManufacturers, 0);
  assert.equal(workforce.getStatus(current).careerCoverage.workOperationalManufacturers, 0);

  current.industryJobs = {
    a: line(working, "LEI-A"),
    b: line(reserving, "LEI-B", { status: "reserving" }),
  };
  const summary = inspector.summarizeIndustryWorkforce(current);
  assert.equal(summary.workOperationalManufacturers, 1, "only the running line counts");
  assert.equal(summary.manufacturersWithUsableIndustryWork, 3, "usable is about the facility, not the line");
  assert.deepEqual(summary.workAvailabilityBlockers, ["AWAITING_SCHEDULER"],
    "workers without scheduler evidence keep an explicit pending reason and remain non-operational");
  const byIdentity = new Map(summary.identityRows.map((row) => [row.manufacturerIdentityID, row]));
  assert.equal(byIdentity.get(working.manufacturerIdentityID).workOperational, true);
  assert.equal(byIdentity.get(working.manufacturerIdentityID).industryWorkAvailability.status, "active");
  assert.equal(byIdentity.get(working.manufacturerIdentityID).industryWorkAvailability.workID, "LEI-A");
  assert.equal(byIdentity.get(reserving.manufacturerIdentityID).workOperational, false);
  assert.equal(byIdentity.get(idle.manufacturerIdentityID).workOperational, false);

  // The stored stamp is untouched: running work is read, not written back.
  assert.equal(working.industryWorkAvailability.operational, false);

  // The status the census reads keeps the compact rows across the copy (a
  // non-enumerable seam), and its career coverage sees the same running line.
  const status = workforce.getStatus(current);
  assert.equal(Array.isArray(status.identityRows), true);
  assert.equal(status.identityRows.length, 3);
  assert.equal(Object.keys(status).includes("identityRows"), false, "the rows stay out of public JSON");
  assert.equal(status.careerCoverage.workOperationalManufacturers, 1);
  const cell = status.careerCoverage.cells.find((row) => row.factionID === 500_001);
  assert.equal(cell.workOperationalPilots, 1);
  assert.equal(cell.workStatus, "unknown", "one running line does not make the faction operational");
});

// ---------------------------------------------------------------------------
// L6 (#48, b29 perf): the sync on every economy wake.
// ---------------------------------------------------------------------------

// Counts reads of an economy collection, which is what the reference walk does
// to every collection it visits.
function countingCollection(target, counter) {
  return new Proxy(target, {
    ownKeys(object) { counter.reads += 1; return Reflect.ownKeys(object); },
  });
}

test("L6: an unchanged sync does not walk the economy's collections again; a changed one does", () => {
  const current = state();
  const counter = { reads: 0 };
  current.industryJobs = countingCollection({
    legacy: { jobID: "legacy", status: "running", pilotID: 0 },
  }, counter);
  const manufacturers = [actor(1), actor(2)];
  const at = 1_700_000_000_000;
  bridge.syncAuthoritativeManufacturers(current, manufacturers, { nowMs: at, stationByID: stationMap() });
  assert.ok(counter.reads > 0, "the first sync of a state walks it");
  const walksAfterFirst = bridge._testing.linkWalks();

  counter.reads = 0;
  const again = bridge.syncAuthoritativeManufacturers(current, manufacturers, { nowMs: at + 1_000, stationByID: stationMap() });
  assert.equal(counter.reads, 0, "same Manufacturers, same links: no walk (was one per economy wake)");
  assert.equal(bridge._testing.linkWalks(), walksAfterFirst);
  assert.equal(again.changed, false);

  // A new Manufacturer changes the reference maps: the walk runs, and a job that
  // names the new pilot gets the link in the same sync.
  const newcomer = actor(3);
  current.industryJobs.newcomer = { jobID: "newcomer", status: "running", characterID: newcomer.pilot.characterID };
  counter.reads = 0;
  bridge.syncAuthoritativeManufacturers(current, [...manufacturers, newcomer], { nowMs: at + 2_000, stationByID: stationMap() });
  assert.ok(counter.reads > 0, "changed maps walk");
  const identity = Object.values(current.industryPilots)
    .find((row) => row.characterID === newcomer.pilot.characterID).manufacturerIdentityID;
  assert.equal(current.industryJobs.newcomer.manufacturerIdentityID, identity);

  // The repair sweep: an unchanged state is walked again after the interval.
  counter.reads = 0;
  bridge.syncAuthoritativeManufacturers(current, [...manufacturers, newcomer],
    { nowMs: at + 2_000 + bridge._testing.LINK_SWEEP_INTERVAL_MS - 1, stationByID: stationMap() });
  assert.equal(counter.reads, 0, "inside the sweep interval: no walk");
  bridge.syncAuthoritativeManufacturers(current, [...manufacturers, newcomer],
    { nowMs: at + 2_000 + bridge._testing.LINK_SWEEP_INTERVAL_MS, stationByID: stationMap() });
  assert.ok(counter.reads > 0, "the repair sweep walks once the interval has passed");
});

test("L6: a skipped walk leaves the same links a walk would have written", () => {
  // Two copies of one world, synced the same way, except that the second is
  // forced to walk every time (a fresh memo per call by cloning the state object
  // identity is not possible, so the walk is called directly after each sync).
  const build = () => {
    const current = state();
    current.projects = { p: { projectID: "p", pilotID: 0, nested: { characterID: 900_000_001 } } };
    current.industryJobs.j = { jobID: "j", status: "running", characterID: 900_000_002 };
    return current;
  };
  const skipped = build();
  const walked = build();
  const manufacturers = [actor(1), actor(2)];
  for (let step = 0; step < 4; step += 1) {
    const nowMs = 1_700_000_000_000 + step * 1_000;
    bridge.syncAuthoritativeManufacturers(skipped, manufacturers, { nowMs, stationByID: stationMap() });
    bridge.syncAuthoritativeManufacturers(walked, manufacturers, { nowMs, stationByID: stationMap() });
    bridge.linkStateReferences(walked, Object.values(walked.industryPilots));
  }
  assert.deepEqual(skipped.projects, walked.projects);
  assert.deepEqual(skipped.industryJobs, walked.industryJobs);
  assert.deepEqual(skipped.industryPilots, walked.industryPilots);
});

test("L6: jsonEqual answers exactly what comparing the two JSON strings answers", () => {
  const { jsonEqual } = bridge._testing;
  let seed = 0xc0ffee;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const leaves = [0, -0, 1, 1.5, -7, NaN, Infinity, -Infinity, "", "a", "1", true, false, null, undefined,
    () => 1, Symbol("s"), new Date(0), new Date(1)];
  const keys = ["a", "b", "c", "1", "0"];
  function value(depth) {
    const roll = random();
    if (depth > 3 || roll < 0.45) return leaves[Math.floor(random() * leaves.length)];
    if (roll < 0.7) {
      return Array.from({ length: Math.floor(random() * 4) }, () => value(depth + 1));
    }
    const object = {};
    for (const key of keys) if (random() < 0.5) object[key] = value(depth + 1);
    return object;
  }
  // Mutations that keep or break JSON equality: a reorder, an undefined added, a leaf changed.
  function variant(input) {
    if (!input || typeof input !== "object" || input instanceof Date) {
      return random() < 0.5 ? input : value(3);
    }
    if (Array.isArray(input)) return input.map((item) => (random() < 0.3 ? variant(item) : item));
    const entries = Object.entries(input);
    if (random() < 0.3) entries.reverse();
    const copy = Object.fromEntries(entries.map(([key, item]) => [key, random() < 0.3 ? variant(item) : item]));
    if (random() < 0.3) copy.extra = undefined;
    return copy;
  }
  let equalCases = 0;
  for (let index = 0; index < 5_000; index += 1) {
    const left = value(0);
    const right = random() < 0.4 ? left : variant(left);
    const expected = JSON.stringify(left) === JSON.stringify(right);
    if (expected) equalCases += 1;
    assert.equal(jsonEqual(left, right), expected,
      `${JSON.stringify(left)} vs ${JSON.stringify(right)}`);
  }
  assert.ok(equalCases > 500 && equalCases < 4_500, `both answers exercised (${equalCases} equal)`);
  // And on real rows.
  const current = state();
  bridge.syncAuthoritativeManufacturers(current, [actor(1)], { nowMs: 1, stationByID: stationMap() });
  const row = Object.values(current.industryPilots)[0];
  const copy = JSON.parse(JSON.stringify(row));
  assert.equal(jsonEqual(row, copy), true);
  copy.stationID += 1;
  assert.equal(jsonEqual(row, copy), false);
});

test("L6: a new row without an identity, maps unchanged, is linked at the repair sweep, not before", () => {
  const current = state();
  const manufacturers = [actor(1)];
  const at = 1_700_000_000_000;
  bridge.syncAuthoritativeManufacturers(current, manufacturers, { nowMs: at, stationByID: stationMap() });
  const identity = Object.values(current.industryPilots)[0].manufacturerIdentityID;
  // Written by something other than the industry producer, with the pilot only.
  current.industryJobs.late = { jobID: "late", status: "running", characterID: manufacturers[0].pilot.characterID };
  bridge.syncAuthoritativeManufacturers(current, manufacturers, { nowMs: at + 1_000, stationByID: stationMap() });
  assert.equal(current.industryJobs.late.manufacturerIdentityID, undefined, "unchanged maps: not linked at the next wake");
  bridge.syncAuthoritativeManufacturers(current, manufacturers,
    { nowMs: at + bridge._testing.LINK_SWEEP_INTERVAL_MS, stationByID: stationMap() });
  assert.equal(current.industryJobs.late.manufacturerIdentityID, identity, "linked by the sweep");
  assert.equal(current.industryJobs.late.authoritativeManufacturerID, identity);
});
