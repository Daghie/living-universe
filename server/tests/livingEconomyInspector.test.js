"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inspectorModule = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyInspector",
));
// The Industry cases in this pre-#246 file intentionally retain the old
// corporation projection as regression fixtures. The faction contract and its
// changed expectations live in livingEconomyIndustryProjection.test.js.
const inspector = {
  ...inspectorModule,
  getIndustryProjection: inspectorModule.getCorporationIndustryProjectionLegacy,
};

// The living economy's read model, driven from a state literal.
//
// This is what moving the projections out of livingEconomyRuntime.js bought.
// The runtime opens a store, reads config and ticks; these functions take
// `(state, nowMs)` and return a plain object, so the operator surface can be
// asserted here in milliseconds instead of only inside a 40-minute verify run
// against a generated world. Nothing here reaches space/runtime.js or the game
// store, so it runs in the five-second lane with no preamble at all.

const NOW = 1_770_000_000_000;

function demand(overrides = {}) {
  return {
    status: "pending",
    createdAtMs: NOW,
    shipTypeID: 621,
    shipName: "Caracal",
    requirements: [],
    fulfilledQuantities: {},
    ...overrides,
  };
}

function job(overrides = {}) {
  return { status: "in_transit", quantity: 10, reservedAtMs: NOW, ...overrides };
}

// ---- the numbers -----------------------------------------------------------

test("toPositiveInt falls back for zero, negatives and anything not a number", () => {
  assert.equal(inspector.toPositiveInt(5), 5);
  assert.equal(inspector.toPositiveInt(5.9), 5);
  assert.equal(inspector.toPositiveInt(0, 7), 7);
  assert.equal(inspector.toPositiveInt(-3, 7), 7);
  assert.equal(inspector.toPositiveInt("nonsense", 7), 7);
  assert.equal(inspector.toPositiveInt(undefined, 7), 7);
});

test("toFiniteNumber keeps zero and negatives but refuses NaN and Infinity", () => {
  assert.equal(inspector.toFiniteNumber(0, 9), 0);
  assert.equal(inspector.toFiniteNumber(-2.5, 9), -2.5);
  assert.equal(inspector.toFiniteNumber(Number.NaN, 9), 9);
  assert.equal(inspector.toFiniteNumber(Number.POSITIVE_INFINITY, 9), 9);
});

test("money rounds to whole cents and a price never rounds down to free", () => {
  assert.equal(inspector.roundMoney(12.344), 12.34);
  assert.equal(inspector.roundMoney(12.346), 12.35);
  assert.equal(inspector.roundMoney(0), 0);
  assert.equal(inspector.roundMoney("nonsense"), 0);
  assert.equal(inspector.roundPrice(0), 0.01);
  assert.equal(inspector.roundPrice(0.0001), 0.01);
  assert.equal(inspector.roundPrice(3.456), 3.46);
});

test("a half-cent rounds down, because the multiply lands below the midpoint", () => {
  // 1.005 * 100 is 100.49999999999999 in binary floating point, so Math.round
  // takes it to 100 and the cent is lost. Pinned rather than fixed: every ISK
  // figure the panel shows has gone through this for the life of the economy,
  // and changing it would move numbers an operator has been reading.
  assert.equal(inspector.roundMoney(1.005), 1);
});

// ---- the job vocabulary ----------------------------------------------------

test("a job is active only while it holds a reservation somebody waits on", () => {
  for (const status of ["reserving", "in_transit", "delivery_pending"]) {
    assert.equal(inspector.isActiveJob({ status }), true, status);
  }
  for (const status of ["delivered", "cancelled", "failed", "", "unknown"]) {
    assert.equal(inspector.isActiveJob({ status }), false, status);
  }
  assert.equal(inspector.isActiveJob(null), false);
});

test("a root demand kind names its own class without the list repeating it", () => {
  assert.deepEqual(
    inspector.getPriorityDemandClasses({ rootDemandKind: "replacement" }),
    ["replacement"],
  );
  assert.deepEqual(
    inspector.getPriorityDemandClasses({ rootDemandKind: "campaign_supply" }),
    ["campaign"],
  );
  // Declared classes and the root kind are unioned, not overwritten, and the
  // result is sorted so two equal jobs cannot compare unequal.
  assert.deepEqual(
    inspector.getPriorityDemandClasses({
      priorityDemandClasses: ["campaign"],
      rootDemandKind: "replacement",
    }),
    ["campaign", "replacement"],
  );
  assert.deepEqual(inspector.getPriorityDemandClasses({}), []);
});

test("legacy priorityDemandKinds only speaks when nothing newer did", () => {
  assert.deepEqual(
    inspector.getPriorityDemandClasses({ priorityDemandKinds: ["replacement"] }),
    ["replacement"],
  );
  // A declared class wins, and the legacy list is not merged in behind it.
  assert.deepEqual(
    inspector.getPriorityDemandClasses({
      priorityDemandClasses: ["campaign"],
      priorityDemandKinds: ["replacement"],
    }),
    ["campaign"],
  );
});

test("replacement priority units never exceed what the job is actually carrying", () => {
  // The cargo is the ceiling: a demand asking for 50 on a job carrying 10 is
  // 10 units of replacement priority, not 50.
  assert.equal(
    inspector.getReplacementPriorityUnits({
      rootDemandKind: "replacement",
      priorityDemandUnits: 50,
      quantity: 10,
    }),
    10,
  );
  // An explicit count short-circuits the derivation entirely.
  assert.equal(
    inspector.getReplacementPriorityUnits({ replacementPriorityUnits: 4 }),
    4,
  );
  // No replacement class means no replacement units, whatever else is set.
  assert.equal(
    inspector.getReplacementPriorityUnits({ priorityDemandUnits: 50, quantity: 10 }),
    0,
  );
  assert.equal(inspector.isReplacementPriority({ priorityDemandUnits: 50 }), false);
});

// ---- the replacement pipeline ---------------------------------------------

test("an empty state projects zeros rather than throwing", () => {
  const empty = inspector.summarizeReplacementPipeline({}, NOW);
  assert.equal(empty.pending, 0);
  assert.equal(empty.fulfilled, 0);
  assert.equal(empty.pendingValueISK, 0);
  assert.deepEqual(empty.byHull, []);
  // Undefined state is the half-built case a caller can genuinely hold.
  assert.equal(inspector.summarizeReplacementPipeline(undefined, NOW).pending, 0);
});

test("a package with some items delivered is partial, one with none is untouched", () => {
  const state = {
    replacementDemands: {
      partial: demand({
        requirements: [{ typeID: 34, quantity: 100, unitValueISK: 2 }],
        fulfilledQuantities: { 34: 40 },
      }),
      untouched: demand({
        shipTypeID: 622,
        shipName: "Stabber",
        requirements: [{ typeID: 34, quantity: 10, unitValueISK: 2 }],
      }),
    },
  };
  const result = inspector.summarizeReplacementPipeline(state, NOW);
  assert.equal(result.pending, 2);
  assert.equal(result.partiallyFulfilledPackages, 1);
  assert.equal(result.untouchedPackages, 1);
  // 60 outstanding on the partial plus 10 on the untouched.
  assert.equal(result.pendingUnits, 70);
  assert.equal(result.pendingValueISK, 140);
});

test("over-delivery cannot drive the outstanding count below zero", () => {
  const state = {
    replacementDemands: {
      d1: demand({
        requirements: [{ typeID: 34, quantity: 10, unitValueISK: 5 }],
        fulfilledQuantities: { 34: 999 },
      }),
    },
  };
  const result = inspector.summarizeReplacementPipeline(state, NOW);
  assert.equal(result.pendingUnits, 0);
  assert.equal(result.pendingValueISK, 0);
  assert.equal(result.partiallyFulfilledPackages, 1);
});

test("the oldest pending package is named, and fulfilled ones are only counted", () => {
  const state = {
    replacementDemands: {
      young: demand({ createdAtMs: NOW - 1000 }),
      old: demand({ createdAtMs: NOW - 90_000, demandID: "old" }),
      done: demand({ status: "fulfilled" }),
      other: demand({ status: "cancelled" }),
    },
  };
  const result = inspector.summarizeReplacementPipeline(state, NOW);
  assert.equal(result.pending, 2);
  assert.equal(result.fulfilled, 1);
  assert.equal(result.oldestPendingDemandID, "old");
  assert.equal(result.oldestPendingAgeMs, 90_000);
});

test("a demand carrying an error is counted without being dropped", () => {
  const state = {
    replacementDemands: {
      bad: demand({ lastError: "no stock at source" }),
      fine: demand({ lastError: "   " }),
    },
  };
  const result = inspector.summarizeReplacementPipeline(state, NOW);
  assert.equal(result.pending, 2);
  assert.equal(result.pendingWithErrors, 1);
});

test("hulls are ranked by outstanding packages and capped at twelve", () => {
  const replacementDemands = {};
  // 15 hulls, the highest type ID carrying the most packages.
  for (let hull = 1; hull <= 15; hull += 1) {
    for (let n = 0; n < hull; n += 1) {
      replacementDemands[`d-${hull}-${n}`] = demand({
        shipTypeID: hull,
        shipName: `hull ${hull}`,
      });
    }
  }
  const result = inspector.summarizeReplacementPipeline({ replacementDemands }, NOW);
  assert.equal(result.byHull.length, 12);
  assert.equal(result.byHull[0].shipTypeID, 15);
  assert.equal(result.byHull[0].pendingPackages, 15);
  // Descending, so the twelfth is the fourth-largest hull.
  assert.equal(result.byHull[11].shipTypeID, 4);
});

// ---- the freight pipeline --------------------------------------------------

test("only active jobs are counted, and they split by whether a hull waits on them", () => {
  const state = {
    metrics: {},
    jobs: {
      a: job({ rootDemandKind: "replacement", priorityDemandUnits: 10, quantity: 10 }),
      b: job({ quantity: 4 }),
      done: job({ status: "delivered", quantity: 1000 }),
    },
  };
  const freight = inspector.summarizeFreightPipeline(state, NOW);
  assert.equal(freight.activeJobs, 2);
  assert.equal(freight.activeUnits, 14);
  assert.equal(freight.replacementPriority.activeJobs, 1);
  assert.equal(freight.replacementPriority.activeUnits, 10);
  assert.equal(freight.general.activeJobs, 1);
  assert.equal(freight.general.activeUnits, 4);
  assert.deepEqual(freight.statuses, { in_transit: 2 });
});

test("active repositions cannot go negative when more finished than started", () => {
  const state = {
    metrics: {
      replacementFreightRepositionsAssigned: 2,
      replacementFreightRepositionsCompleted: 5,
      replacementFreightRepositionsAbandoned: 1,
    },
    jobs: {},
  };
  const freight = inspector.summarizeFreightPipeline(state, NOW);
  assert.equal(freight.replacementPriority.activeRepositions, 0);
});

test("a job carrying a recovery signature is flagged as an active issue", () => {
  const state = {
    metrics: {},
    jobs: {
      stuck: job({ routeRecoveryError: "no route" }),
      wedged: job({ freightRecoveryIssueSignature: "sig" }),
      blank: job({ routeRecoveryError: "   " }),
    },
  };
  const freight = inspector.summarizeFreightPipeline(state, NOW);
  assert.equal(freight.activeJobs, 3);
  assert.equal(freight.recovery.activeIssues, 2);
});

test("freight ages from the reservation, falling back to creation", () => {
  const state = {
    metrics: {},
    jobs: {
      reserved: job({ reservedAtMs: NOW - 5000, createdAtMs: NOW - 90_000 }),
      neverReserved: job({ reservedAtMs: 0, createdAtMs: NOW - 20_000 }),
    },
  };
  const freight = inspector.summarizeFreightPipeline(state, NOW);
  assert.equal(freight.oldestActiveAgeMs, 20_000);
});

test("a state with no metrics at all still projects the counter block", () => {
  const freight = inspector.summarizeFreightPipeline({}, NOW);
  assert.equal(freight.activeJobs, 0);
  assert.equal(freight.replacementPriority.jobsAssigned, 0);
  assert.equal(freight.recovery.failures, 0);
});

// ---- the whole collection read --------------------------------------------

test("the collection read counts every job by status, active or not", () => {
  const state = {
    metrics: {},
    jobs: {
      a: job(),
      b: job({ status: "delivered" }),
      c: job({ status: "delivered" }),
      d: job({ status: undefined }),
    },
    miningDeposits: {
      p1: { status: "pending" },
      p2: { status: "pending" },
      s1: { status: "settled" },
    },
    campaignDemands: {
      c1: { status: "pending" },
      c2: { status: "fulfilled" },
      c3: { status: "cancelled" },
    },
    replacementDemands: {},
  };
  const result = inspector.summarizeRuntimeCollections(state, NOW);
  assert.equal(result.activeJobs, 1);
  assert.deepEqual(result.jobStatuses, { in_transit: 1, delivered: 2, unknown: 1 });
  assert.equal(result.pendingMiningDeposits, 2);
  assert.deepEqual(result.campaignSupply, { pending: 1, fulfilled: 1 });
  // The two pipelines come through whole rather than being recomputed here.
  assert.deepEqual(
    result.replacements,
    inspector.summarizeReplacementPipeline(state, NOW),
  );
  assert.deepEqual(result.freight, inspector.summarizeFreightPipeline(state, NOW));
});

test("every projection is a pure read -- the state it was given is unchanged", () => {
  const state = {
    metrics: { generalFreightJobsAssigned: 3 },
    jobs: { a: job() },
    miningDeposits: { p: { status: "pending" } },
    campaignDemands: { c: { status: "pending" } },
    replacementDemands: {
      d: demand({ requirements: [{ typeID: 34, quantity: 5, unitValueISK: 1 }] }),
    },
  };
  const before = JSON.stringify(state);
  inspector.summarizeRuntimeCollections(state, NOW);
  inspector.summarizeFreightPipeline(state, NOW);
  inspector.summarizeReplacementPipeline(state, NOW);
  assert.equal(JSON.stringify(state), before);
});

test("the same state at the same instant projects the same thing twice", () => {
  const state = {
    metrics: {},
    jobs: { a: job(), b: job({ status: "reserving", quantity: 2 }) },
    miningDeposits: {},
    campaignDemands: {},
    replacementDemands: { d: demand() },
  };
  assert.deepEqual(
    inspector.summarizeRuntimeCollections(state, NOW),
    inspector.summarizeRuntimeCollections(state, NOW),
  );
});

// ---- the industry projection ------------------------------------------------
//
// LU Monitor's Industry tab, driven from a literal. This is the projection that
// used to sit in livingEconomyRuntime.js behind an `initialize(nowMs)` call --
// one line that opened the state store and so put the whole gather-to-build
// chain out of reach of a fast test. It now takes its state, catalog, industry
// planner and stock snapshot as arguments, and the fixtures below are the whole
// database.

const TRITANIUM = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 5 };
const MEGACYTE = { typeID: 40, name: "Megacyte", category: "high_mineral", priceAnchor: 1_000 };
const CARACAL = { typeID: 621, name: "Caracal", category: "hull", priceAnchor: 10_000_000 };
const VELDSPAR = { typeID: 1230, name: "Veldspar", category: "ore", priceAnchor: 1 };

// Two corporations, two stations each side of a regional/local split, so the
// headquarters rule and the value sort both have something to decide.
const STATION_A1 = { stationID: 6001, systemID: 30_000_001, name: "Alpha Regional", hubTier: "regional" };
const STATION_A2 = { stationID: 6002, systemID: 30_000_002, name: "Alpha Local", hubTier: "local" };
const STATION_B1 = { stationID: 6101, systemID: 30_000_003, name: "Beta Local", hubTier: "local" };
const STATION_ORPHAN = { stationID: 6900, systemID: 30_000_009, name: "Nobody's", hubTier: "local" };

const STATION_OWNERS = {
  6001: 1_000_101,
  6002: 1_000_101,
  6101: 1_000_202,
  6900: 0,
};

function fakeCatalog(targets = {}) {
  const goods = [TRITANIUM, MEGACYTE, CARACAL, VELDSPAR];
  const stations = [STATION_A1, STATION_A2, STATION_B1, STATION_ORPHAN];
  return {
    CATEGORY: {
      LOW_MINERAL: "low_mineral",
      HIGH_MINERAL: "high_mineral",
      ICE_PRODUCT: "ice_product",
      ORE: "ore",
      SALVAGE: "salvage",
      SCRAP: "scrap",
    },
    GOODS: goods,
    STATIONS: stations,
    getGood: (typeID) => goods.find((good) => good.typeID === Number(typeID)) || null,
    getStation: (stationID) => (
      stations.find((station) => station.stationID === Number(stationID)) || null
    ),
    getTargetQuantity: (station, good) => (
      (targets[`${station.stationID}:${good.typeID}`]) || 0
    ),
  };
}

function fakeIndustry(status = {}) {
  return {
    getStationCorporationID: (station) => STATION_OWNERS[station.stationID] || 0,
    getStatus: () => ({
      activeJobs: 3,
      jobsCompleted: 11,
      outputUnitsProduced: 250,
      inputUnitsConsumed: 4_000,
      workforce: { engineers: 12 },
      blueprints: { known: 7 },
      ...status,
    }),
  };
}

function stockSnapshot(rows = []) {
  const snapshot = new Map();
  for (const [stationID, typeID, quantity] of rows) {
    snapshot.set(inspector.stockKey(stationID, typeID), {
      station_id: stationID,
      type_id: typeID,
      quantity,
      price: 0,
      initial_quantity: quantity,
    });
  }
  return snapshot;
}

function industryDeps(overrides = {}) {
  return {
    state: { industryJobs: {}, miningDeposits: {}, replacementDemands: {}, metrics: {} },
    catalog: fakeCatalog(),
    industry: fakeIndustry(),
    stockSnapshot: new Map(),
    stockCacheStatus: { ready: true, rows: 0 },
    enabled: true,
    ...overrides,
  };
}

function industryJob(overrides = {}) {
  return {
    jobID: "job-1",
    status: "running",
    corporationID: 1_000_101,
    stationID: 6001,
    productTypeID: 621,
    productTypeName: "Caracal",
    productQuantity: 1,
    runs: 1,
    endsAtMs: NOW + 60_000,
    inputs: [{ typeID: 34, quantity: 100 }],
    ...overrides,
  };
}

function miningDeposit(overrides = {}) {
  return {
    depositID: "dep-1",
    status: "pending",
    source: "flight",
    destinationStationID: 6001,
    ore: [{ typeID: 1230, quantity: 500 }],
    oreUnits: 500,
    oreVolumeM3: 50,
    createdAtMs: NOW,
    ...overrides,
  };
}

// ---- the shared industry vocabulary ----------------------------------------

test("the three active industry states are named here, and only these three", () => {
  // This set existed three times -- livingEconomyIndustry's ACTIVE_STATES, an
  // inline array in the workforce rollup, and a second inline array in the
  // projection. Pinning the contents is what makes the collapse worth having:
  // adding a status to two of three copies used to be a job counted busy by one
  // and idle by another with nothing said.
  assert.deepEqual(
    [...inspector.ACTIVE_INDUSTRY_JOB_STATES].sort(),
    ["output_pending", "reserving", "running"],
  );
});

test("every active industry state reads active, and the settled ones do not", () => {
  for (const status of ["reserving", "running", "output_pending"]) {
    assert.ok(inspector.isActiveIndustryJob({ status }), status);
  }
  for (const status of ["completed", "cancelled", "failed", "", "unknown"]) {
    assert.ok(!inspector.isActiveIndustryJob({ status }), status);
  }
  assert.ok(!inspector.isActiveIndustryJob(null));
  assert.ok(!inspector.isActiveIndustryJob({}));
});

test("the workforce rollup and the projection agree on which job is busy", () => {
  // Both go through isActiveIndustryJob, so this holds for every status at
  // once: a pilot is busy exactly when the projection counts the job active.
  for (const status of [
    "reserving", "running", "output_pending", "completed", "cancelled",
  ]) {
    const state = {
      industryPilots: { 7001: { pilotID: 7_001, securityBand: "highsec" } },
      industryJobs: { a: industryJob({ status, pilotID: 7_001 }) },
      miningDeposits: {},
      replacementDemands: {},
      metrics: {},
    };
    const active = inspector.isActiveIndustryJob(state.industryJobs.a);
    assert.equal(
      inspector.summarizeIndustryWorkforce(state).busy, active ? 1 : 0, status,
    );
    const projected = inspector.getIndustryProjection(
      industryDeps({ state }), { nowMs: NOW },
    ).corporations.find((row) => row.corporationID === 1_000_101);
    assert.equal(projected.activeJobs, active ? 1 : 0, status);
  }
});

test("busy counts pilots rather than jobs, so one pilot on three lines is one worker", () => {
  const summary = inspector.summarizeIndustryWorkforce({
    industryPilots: {
      7001: { securityBand: "highsec" },
      7002: { securityBand: "lowsec" },
      7003: { securityBand: "nullsec" },
      7004: { securityBand: "wormhole" },
    },
    industryJobs: {
      a: industryJob({ status: "running", pilotID: 7_001 }),
      b: industryJob({ status: "reserving", pilotID: 7_001 }),
      c: industryJob({ status: "output_pending", pilotID: 7_002 }),
      d: industryJob({ status: "completed", pilotID: 7_003 }),
      // A job with no pilot cannot make anybody busy.
      e: industryJob({ status: "running", pilotID: 0 }),
    },
  });
  assert.equal(summary.total, 4);
  assert.equal(summary.busy, 2);
  assert.equal(summary.idle, 2);
  // A band the rollup does not name is still a pilot, just not in a bucket.
  assert.deepEqual(
    { highsec: summary.highsec, lowsec: summary.lowsec, nullsec: summary.nullsec },
    { highsec: 1, lowsec: 1, nullsec: 1 },
  );
});

test("a state with no pilots and no jobs is an empty workforce, not a throw", () => {
  const researchSkills = {
    current: false,
    policyID: null,
    policyRevision: 0,
    appliedAtMs: 0,
    profiled: 0,
    unprofiled: 0,
    tiers: { entry: 0, competent: 0, experienced: 0, specialist: 0 },
  };
  assert.deepEqual(inspector.summarizeIndustryWorkforce({}), {
    total: 0, highsec: 0, lowsec: 0, nullsec: 0, busy: 0, idle: 0,
    allocatedManufacturerIdentities: 0,
    intrinsicallyCapableManufacturers: 0,
    intrinsicManufacturingCapableManufacturers: 0,
    intrinsicResearchCapableManufacturers: 0,
    manufacturersWithUsableIndustryWork: 0,
    workOperationalManufacturers: 0,
    workAvailabilityBlockers: [],
    researchSkills,
  });
  assert.deepEqual(inspector.summarizeIndustryWorkforce(null), {
    total: 0, highsec: 0, lowsec: 0, nullsec: 0, busy: 0, idle: 0,
    allocatedManufacturerIdentities: 0,
    intrinsicallyCapableManufacturers: 0,
    intrinsicManufacturingCapableManufacturers: 0,
    intrinsicResearchCapableManufacturers: 0,
    manufacturersWithUsableIndustryWork: 0,
    workOperationalManufacturers: 0,
    workAvailabilityBlockers: [],
    researchSkills,
  });
});

test("the workforce rollup proves the receipted R&D tier migration", () => {
  const profile = (tier, projects, scienceJobs) => ({
    skillTier: tier,
    researchProjectSlots: projects,
    scienceSlots: scienceJobs,
    manufacturerResearchSkillProfile: { policyRevision: 2 },
  });
  const summary = inspector.summarizeIndustryWorkforce({
    manufacturerResearchSkillPolicy: {
      policyID: "living-economy-manufacturer-research-skills",
      policyRevision: 2,
      pilotCount: 4,
      appliedAtMs: NOW,
    },
    industryPilots: {
      a: profile("entry", 1, 2),
      b: profile("competent", 2, 7),
      c: profile("experienced", 4, 9),
      d: profile("specialist", 6, 10),
    },
    industryJobs: {},
  });
  assert.deepEqual(summary.researchSkills, {
    current: true,
    policyID: "living-economy-manufacturer-research-skills",
    policyRevision: 2,
    appliedAtMs: NOW,
    profiled: 4,
    unprofiled: 0,
    tiers: { entry: 1, competent: 1, experienced: 1, specialist: 1 },
  });
});

test("the workforce rollup rejects stale profiles and foreign receipts", () => {
  const state = {
    manufacturerResearchSkillPolicy: {
      policyID: "living-economy-manufacturer-research-skills",
      policyRevision: 2,
      pilotCount: 1,
      appliedAtMs: NOW,
    },
    industryPilots: {
      a: {
        skillTier: "entry",
        researchProjectSlots: 1,
        scienceSlots: 2,
        manufacturerResearchSkillProfile: { policyRevision: 1 },
      },
    },
    industryJobs: {},
  };
  assert.equal(inspector.summarizeIndustryWorkforce(state).researchSkills.current, false);

  state.industryPilots.a.manufacturerResearchSkillProfile.policyRevision = 2;
  state.manufacturerResearchSkillPolicy.policyID = "foreign-policy";
  assert.equal(inspector.summarizeIndustryWorkforce(state).researchSkills.current, false);
});

test("the blueprint library counts originals apart from copies and their runs", () => {
  assert.deepEqual(inspector.summarizeIndustryBlueprints({
    industryBlueprints: {
      a: { original: true },
      b: { original: false, runsRemaining: 5 },
      // A copy with no runs left is still a copy: "no blueprints" and "no runs"
      // are different answers to why nothing is building.
      c: { original: false, runsRemaining: 0 },
      // Anything not explicitly an original is a copy, including a null.
      d: null,
    },
  }), { originals: 1, copies: 3, copyRunsAvailable: 5 });
  assert.deepEqual(inspector.summarizeIndustryBlueprints({}), {
    originals: 0, copies: 0, copyRunsAvailable: 0,
  });
});

test("the projection refuses to run when the economy is off, and says which setting", () => {
  const payload = inspector.getIndustryProjection(
    industryDeps({ enabled: false }), { nowMs: NOW },
  );
  assert.equal(payload.running, false);
  assert.match(payload.reason, /livingEconomyEnabled/);
  assert.equal(payload.serverTime, NOW);
  assert.deepEqual(payload.corporations, []);
  assert.equal(payload.detail, null);
});

test("the projection needs no database: a state literal produces the whole tab", () => {
  const payload = inspector.getIndustryProjection(industryDeps(), { nowMs: NOW });
  assert.equal(payload.running, true);
  assert.equal(payload.serverTime, NOW);
  // Both owned corporations, and the station nobody owns is not one of them.
  assert.deepEqual(
    payload.corporations.map((row) => row.corporationID).sort(),
    [1_000_101, 1_000_202],
  );
  assert.equal(payload.totals.corporations, 2);
  assert.equal(payload.totals.stations, 3);
  assert.equal(payload.detail, null);
});

test("a station with no owning corporation is left out rather than filed under zero", () => {
  const payload = inspector.getIndustryProjection(industryDeps(), { nowMs: NOW });
  const stationIDs = payload.corporations.flatMap(
    (row) => row.stations.map((station) => station.stationID),
  );
  assert.ok(!stationIDs.includes(STATION_ORPHAN.stationID));
  assert.ok(!payload.corporations.some((row) => row.corporationID === 0));
});

test("the headquarters is the highest-tier station the corporation owns", () => {
  const payload = inspector.getIndustryProjection(industryDeps(), { nowMs: NOW });
  const alpha = payload.corporations.find((row) => row.corporationID === 1_000_101);
  assert.equal(alpha.stationCount, 2);
  // Alpha Regional outranks Alpha Local even though it is listed first only by
  // the sort, not by the fixture order.
  assert.equal(alpha.hqStationID, STATION_A1.stationID);
  assert.equal(alpha.stations[0].hubTier, "regional");
});

test("stock splits into what a corporation spends and what its factories finish", () => {
  const catalog = fakeCatalog({ "6001:34": 1_000, "6001:621": 2 });
  const payload = inspector.getIndustryProjection(industryDeps({
    catalog,
    stockSnapshot: stockSnapshot([[6001, 34, 400], [6001, 621, 1]]),
  }), { nowMs: NOW });
  const alpha = payload.corporations.find((row) => row.corporationID === 1_000_101);
  // Tritanium is a material because procurement bids for it; a hull is product.
  assert.equal(alpha.materials.types, 1);
  assert.equal(alpha.materials.units, 400);
  assert.equal(alpha.materials.valueISK, 2_000);
  assert.equal(alpha.products.types, 1);
  assert.equal(alpha.products.units, 1);
  assert.equal(alpha.products.valueISK, 10_000_000);
});

test("ore counts as a material, because industry consumes it", () => {
  const categories = inspector.buildIndustryMaterialCategories(fakeCatalog());
  assert.ok(inspector.isIndustryMaterialGood(VELDSPAR, categories));
  assert.ok(inspector.isIndustryMaterialGood(TRITANIUM, categories));
  assert.ok(!inspector.isIndustryMaterialGood(CARACAL, categories));
});

test("a good with no stock and no target is dropped rather than reported as empty", () => {
  const catalog = fakeCatalog({ "6001:34": 100 });
  const rows = inspector.collectCorporationStock(
    [{ stationID: 6001 }],
    catalog,
    new Map(),
    inspector.buildIndustryMaterialCategories(catalog),
  );
  // Only Tritanium was ever asked for, so Megacyte at zero is not a finding.
  assert.deepEqual(rows.materials.map((row) => row.typeID), [34]);
  assert.deepEqual(rows.products, []);
});

test("fill percent caps each type before summing, so one overstock cannot hide six empties", () => {
  const summary = inspector.summarizeStockRows([
    { typeID: 34, typeName: "Tritanium", quantity: 10_000, target: 100, valueISK: 0 },
    { typeID: 40, typeName: "Megacyte", quantity: 0, target: 100, valueISK: 0 },
  ]);
  // Uncapped this would read 5000%; capped it is the honest half.
  assert.equal(summary.fillPercent, 50);
  assert.equal(summary.types, 2);
  assert.equal(summary.typesStocked, 1);
  assert.equal(summary.targetUnits, 200);
});

test("nothing asked for is fully supplied, not zero percent supplied", () => {
  assert.equal(inspector.summarizeStockRows([]).fillPercent, 100);
});

test("one walk of the job table counts every corporation, active and completed apart", () => {
  const payload = inspector.getIndustryProjection(industryDeps({
    state: {
      metrics: {},
      miningDeposits: {},
      replacementDemands: {},
      industryJobs: {
        a: industryJob({ jobID: "a", status: "running" }),
        b: industryJob({ jobID: "b", status: "reserving" }),
        c: industryJob({ jobID: "c", status: "output_pending", lastError: "no room" }),
        d: industryJob({
          jobID: "d", status: "completed", completedAtMs: NOW - 1_000, productQuantity: 4,
        }),
        e: industryJob({
          // Older than a day, so it counts as completed but not as built today.
          jobID: "e",
          status: "completed",
          completedAtMs: NOW - (48 * 60 * 60 * 1_000),
          productQuantity: 9,
        }),
        f: industryJob({ jobID: "f", status: "cancelled" }),
        g: industryJob({ jobID: "g", status: "running", corporationID: 1_000_202 }),
      },
    },
  }), { nowMs: NOW });
  const alpha = payload.corporations.find((row) => row.corporationID === 1_000_101);
  assert.equal(alpha.activeJobs, 3);
  assert.equal(alpha.stalledJobs, 1);
  assert.equal(alpha.jobsCompleted, 2);
  assert.equal(alpha.jobsBuiltLastDay, 1);
  assert.equal(alpha.unitsBuiltLastDay, 4);
  const beta = payload.corporations.find((row) => row.corporationID === 1_000_202);
  assert.equal(beta.activeJobs, 1);
  assert.equal(beta.jobsCompleted, 0);
});

test("a null in the job table is skipped rather than crashing the tab", () => {
  const payload = inspector.getIndustryProjection(industryDeps({
    state: {
      metrics: {},
      replacementDemands: {},
      industryJobs: { a: null, b: industryJob() },
      miningDeposits: { x: null, y: miningDeposit() },
    },
  }), { nowMs: NOW });
  const alpha = payload.corporations.find((row) => row.corporationID === 1_000_101);
  assert.equal(alpha.activeJobs, 1);
  assert.equal(alpha.gathering.deposits, 1);
});

test("a half-built state with no collections at all projects zeros, not a throw", () => {
  const payload = inspector.getIndustryProjection(
    industryDeps({ state: {} }), { nowMs: NOW },
  );
  assert.equal(payload.running, true);
  assert.equal(payload.totals.oreUnitsMined, 0);
  assert.equal(payload.totals.pendingMiningDeposits, 0);
  for (const row of payload.corporations) assert.equal(row.activeJobs, 0);
});

test("ore is credited to the corporation owning the station it landed at", () => {
  const payload = inspector.getIndustryProjection(industryDeps({
    state: {
      metrics: {},
      industryJobs: {},
      replacementDemands: {},
      miningDeposits: {
        a: miningDeposit({ depositID: "a", destinationStationID: 6001, oreUnits: 500 }),
        b: miningDeposit({
          depositID: "b", destinationStationID: 6101, oreUnits: 100, status: "settled",
        }),
        c: miningDeposit({
          // Landed at the station nobody owns, so it belongs to no corporation
          // and must not be added to somebody else's ore.
          depositID: "c", destinationStationID: 6900, oreUnits: 7_000,
        }),
      },
    },
  }), { nowMs: NOW });
  const alpha = payload.corporations.find((row) => row.corporationID === 1_000_101);
  const beta = payload.corporations.find((row) => row.corporationID === 1_000_202);
  assert.equal(alpha.gathering.oreUnits, 500);
  assert.equal(alpha.gathering.pendingDeposits, 1);
  assert.equal(beta.gathering.oreUnits, 100);
  assert.equal(beta.gathering.pendingDeposits, 0);
  assert.equal(payload.totals.pendingMiningDeposits, 2);
});

test("the corporation rows sort by finished-goods value, ties broken by ID", () => {
  const catalog = fakeCatalog({ "6101:621": 1 });
  const payload = inspector.getIndustryProjection(industryDeps({
    catalog,
    stockSnapshot: stockSnapshot([[6101, 621, 1]]),
  }), { nowMs: NOW });
  // Beta holds the only hull, so it leads despite the lower corporation ID
  // belonging to Alpha.
  assert.equal(payload.corporations[0].corporationID, 1_000_202);
  assert.equal(payload.corporations[1].corporationID, 1_000_101);
});

test("the detail is built only for the corporation asked for", () => {
  const deps = industryDeps({
    state: {
      metrics: {},
      miningDeposits: {},
      replacementDemands: {},
      industryJobs: {
        a: industryJob({ jobID: "a", status: "running", endsAtMs: NOW + 90_000 }),
        b: industryJob({ jobID: "b", status: "running", endsAtMs: NOW + 30_000 }),
        c: industryJob({ jobID: "c", status: "running", corporationID: 1_000_202 }),
      },
    },
  });
  assert.equal(inspector.getIndustryProjection(deps, { nowMs: NOW }).detail, null);
  const detail = inspector.getIndustryProjection(
    deps, { nowMs: NOW, corporationID: 1_000_101 },
  ).detail;
  assert.equal(detail.corporationID, 1_000_101);
  assert.equal(detail.known, true);
  // Soonest to finish first, because that is the next thing to happen.
  assert.deepEqual(detail.building.map((entry) => entry.jobID), ["b", "a"]);
});

test("a corporation owning no economy station is unknown rather than an error", () => {
  const detail = inspector.getIndustryProjection(
    industryDeps(), { nowMs: NOW, corporationID: 999_999 },
  ).detail;
  assert.equal(detail.known, false);
  assert.deepEqual(detail.stations, []);
  assert.deepEqual(detail.building, []);
  assert.deepEqual(detail.materials, []);
});

test("the build log runs newest first and the three lists cap independently", () => {
  const industryJobs = {};
  for (let index = 0; index < 8; index += 1) {
    industryJobs[`c${index}`] = industryJob({
      jobID: `c${index}`, status: "completed", completedAtMs: NOW - (index * 1_000),
    });
  }
  const miningDeposits = {};
  for (let index = 0; index < 8; index += 1) {
    miningDeposits[`d${index}`] = miningDeposit({
      depositID: `d${index}`, createdAtMs: NOW - (index * 1_000),
    });
  }
  const detail = inspector.getIndustryProjection(industryDeps({
    state: { metrics: {}, replacementDemands: {}, industryJobs, miningDeposits },
  }), {
    nowMs: NOW, corporationID: 1_000_101, buildLogLimit: 3, depositLimit: 2,
  }).detail;
  assert.deepEqual(detail.built.map((entry) => entry.jobID), ["c0", "c1", "c2"]);
  assert.deepEqual(detail.gathered.map((entry) => entry.depositID), ["d0", "d1"]);
});

test("a limit of zero or nonsense falls back to the screenful rather than emptying the list", () => {
  const industryJobs = {};
  for (let index = 0; index < 4; index += 1) {
    industryJobs[`c${index}`] = industryJob({
      jobID: `c${index}`, status: "completed", completedAtMs: NOW - index,
    });
  }
  for (const buildLogLimit of [0, -5, "nonsense", undefined]) {
    const detail = inspector.getIndustryProjection(industryDeps({
      state: { metrics: {}, replacementDemands: {}, miningDeposits: {}, industryJobs },
    }), { nowMs: NOW, corporationID: 1_000_101, buildLogLimit }).detail;
    assert.equal(detail.built.length, 4, `buildLogLimit ${buildLogLimit}`);
  }
});

test("a limit above the ceiling is clamped, so one request cannot ask for the world", () => {
  const industryJobs = {};
  for (let index = 0; index < 3; index += 1) {
    industryJobs[`c${index}`] = industryJob({
      jobID: `c${index}`, status: "completed", completedAtMs: NOW - index,
    });
  }
  const detail = inspector.getIndustryProjection(industryDeps({
    state: { metrics: {}, replacementDemands: {}, miningDeposits: {}, industryJobs },
  }), { nowMs: NOW, corporationID: 1_000_101, buildLogLimit: 10_000 }).detail;
  assert.equal(detail.built.length, 3);
});

test("ore in the detail is named from the catalog and totalled by type", () => {
  const detail = inspector.getIndustryProjection(industryDeps({
    state: {
      metrics: {},
      industryJobs: {},
      replacementDemands: {},
      miningDeposits: {
        a: miningDeposit({
          depositID: "a",
          status: "pending",
          ore: [{ typeID: 1230, quantity: 300 }, { typeID: 34, quantity: 50 }],
        }),
        b: miningDeposit({
          depositID: "b", status: "settled", ore: [{ typeID: 1230, quantity: 200 }],
        }),
        c: miningDeposit({
          // A zero type ID is a malformed entry, not ore of an unknown kind.
          depositID: "c", status: "pending", ore: [{ typeID: 0, quantity: 99 }],
        }),
      },
    },
  }), { nowMs: NOW, corporationID: 1_000_101 }).detail;
  assert.deepEqual(detail.gatheredByOre, [
    { typeID: 1230, typeName: "Veldspar", units: 500, deposits: 2, pendingUnits: 300 },
    { typeID: 34, typeName: "Tritanium", units: 50, deposits: 1, pendingUnits: 50 },
  ]);
});

test("ore of a type the catalog has never heard of is labelled by its ID", () => {
  const projected = inspector.projectMiningDeposit(
    miningDeposit({ ore: [{ typeID: 77_777, quantity: 3 }] }), fakeCatalog(),
  );
  assert.equal(projected.ore[0].typeName, "Type 77777");
});

test("a job's remaining time goes negative once it is overdue, and is null with no end", () => {
  const overdue = inspector.projectIndustryJob(
    industryJob({ endsAtMs: NOW - 5_000 }), NOW,
  );
  assert.equal(overdue.remainingMs, -5_000);
  const endless = inspector.projectIndustryJob(industryJob({ endsAtMs: 0 }), NOW);
  assert.equal(endless.remainingMs, null);
});

test("a science job makes no units, so its quantity is zero rather than its run count", () => {
  const projected = inspector.projectIndustryJob(
    industryJob({ activity: "invention", runs: 5, productQuantity: 0 }), NOW,
  );
  assert.equal(projected.runs, 5);
  assert.equal(projected.quantity, 0);
});

test("replacement demands in the detail are only the ones at this corporation's stations", () => {
  const detail = inspector.getIndustryProjection(industryDeps({
    state: {
      metrics: {},
      industryJobs: {},
      miningDeposits: {},
      replacementDemands: {
        mine: {
          demandID: "mine",
          status: "pending",
          stationID: 6002,
          shipTypeID: 621,
          shipName: "Caracal",
          requestedUnits: 4,
          fulfilledQuantities: { 34: 2, 40: 1 },
          createdAtMs: NOW,
        },
        theirs: { demandID: "theirs", status: "pending", stationID: 6101, createdAtMs: NOW },
        nowhere: { demandID: "nowhere", status: "pending", stationID: 6900, createdAtMs: NOW },
      },
    },
  }), { nowMs: NOW, corporationID: 1_000_101 }).detail;
  assert.deepEqual(detail.demands.map((entry) => entry.demandID), ["mine"]);
  assert.equal(detail.demands[0].fulfilledUnits, 3);
  assert.equal(detail.demands[0].encounterID, null);
});

test("the headline totals come from the industry planner, not from a second count", () => {
  const payload = inspector.getIndustryProjection(industryDeps({
    industry: fakeIndustry({ activeJobs: 42, jobsCompleted: 99 }),
    state: {
      industryJobs: { a: industryJob() },
      miningDeposits: {},
      replacementDemands: {},
      metrics: { oreUnitsMined: 1_234, miningRuns: 56, mineralUnitsRefined: 789 },
    },
  }), { nowMs: NOW });
  // 42, not the 1 job in the table: the planner is the authority for the
  // headline, and a disagreement between the two is worth being able to see.
  assert.equal(payload.totals.activeJobs, 42);
  assert.equal(payload.totals.jobsCompleted, 99);
  assert.equal(payload.totals.oreUnitsMined, 1_234);
  assert.equal(payload.totals.miningRuns, 56);
  assert.equal(payload.totals.mineralUnitsRefined, 789);
  assert.deepEqual(payload.totals.workforce, { engineers: 12 });
  assert.deepEqual(payload.totals.blueprints, { known: 7 });
});

test("an industry planner that answers nothing gives zeros rather than undefined", () => {
  const payload = inspector.getIndustryProjection(industryDeps({
    industry: { getStationCorporationID: () => 0, getStatus: () => null },
  }), { nowMs: NOW });
  assert.equal(payload.totals.activeJobs, 0);
  assert.equal(payload.totals.workforce, null);
  assert.equal(payload.totals.blueprints, null);
});

test("the stock cache status is reported verbatim, and an offline reader passes null", () => {
  const warming = { ready: false, rows: 12 };
  assert.deepEqual(
    inspector.getIndustryProjection(
      industryDeps({ stockCacheStatus: warming }), { nowMs: NOW },
    ).stockCache,
    warming,
  );
  // The one input that is not a read over economy state. A caller reading the
  // persisted rows has no cache to describe, and the panel draws its offline
  // bar rather than an empty warehouse.
  assert.equal(
    inspector.getIndustryProjection(
      industryDeps({ stockCacheStatus: null }), { nowMs: NOW },
    ).stockCache,
    null,
  );
});

test("the stock key is the one format both adapters share", () => {
  assert.equal(inspector.stockKey(6001, 34), "6001:34");
  assert.equal(inspector.stockKey("6001", "34"), "6001:34");
  assert.equal(inspector.getStockRow(new Map(), 6001, 34).quantity, 0);
  const snapshot = stockSnapshot([[6001, 34, 7]]);
  assert.equal(inspector.getStockRow(snapshot, 6001, 34).quantity, 7);
});

test("the industry projection mutates nothing it was handed", () => {
  const deps = industryDeps({
    state: {
      metrics: { oreUnitsMined: 5 },
      industryJobs: { a: industryJob() },
      miningDeposits: { d: miningDeposit() },
      replacementDemands: { r: { demandID: "r", status: "pending", stationID: 6001 } },
    },
  });
  const before = JSON.stringify(deps.state);
  inspector.getIndustryProjection(deps, { nowMs: NOW, corporationID: 1_000_101 });
  assert.equal(JSON.stringify(deps.state), before);
});

test("the same state at the same instant projects the same industry payload twice", () => {
  const deps = industryDeps({
    state: {
      metrics: {},
      industryJobs: { a: industryJob(), b: industryJob({ jobID: "b", status: "completed" }) },
      miningDeposits: { d: miningDeposit() },
      replacementDemands: {},
    },
  });
  assert.deepEqual(
    inspector.getIndustryProjection(deps, { nowMs: NOW, corporationID: 1_000_101 }),
    inspector.getIndustryProjection(deps, { nowMs: NOW, corporationID: 1_000_101 }),
  );
});

// ---- the workforce roster --------------------------------------------------
//
// The Pilots page's second population source (#55). These people are not in
// `state.actors` and never come back from `listPilots`, which is why the
// monitor's header could count 1,457 of them while the page listed none.

function worker(overrides = {}) {
  return {
    pilotID: 2_126_000_001,
    characterID: 2_126_000_001,
    name: "Alden B. Chen",
    career: "manufacturer",
    corporationID: 1_000_101,
    stationID: 60_003_760,
    systemID: 30_000_142,
    regionID: 10_000_002,
    security: 0.9,
    securityBand: "highsec",
    manufacturingSlots: 6,
    scienceSlots: 7,
    researchProjectSlots: 2,
    skillTier: "competent",
    manufacturerResearchSkillProfile: {
      policyRevision: 2,
      scope: "specialised",
      heritage: "caldari",
      activitySkillLevel: 2,
    },
    skills: { 3380: 5 },
    ...overrides,
  };
}

function workerJob(overrides = {}) {
  return {
    jobID: "LEI-1",
    status: "running",
    activity: "manufacturing",
    activityGroup: "manufacturing",
    pilotID: 2_126_000_001,
    productTypeID: 2488,
    productTypeName: "Warrior II",
    runs: 40,
    endsAtMs: NOW + 600_000,
    ...overrides,
  };
}

test("a worker's activity is the job's own word, not busy or idle", () => {
  const state = {
    industryPilots: { a: worker() },
    industryJobs: { j: workerJob({ activity: "copying" }) },
  };
  const [row] = inspector.listIndustrialists(state).workers;
  assert.equal(row.activity, "copying");
  assert.equal(row.busy, true);
  // The product and the runs come with it, because "copying" on its own does
  // not answer what the operator asked.
  assert.equal(row.jobs[0].productTypeName, "Warrior II");
  assert.equal(row.jobs[0].runs, 40);
  assert.equal(row.skillTier, "competent");
  assert.equal(row.researchProjectSlots, 2);
  assert.equal(row.scienceSlots, 7);
  assert.deepEqual(row.researchProfile, {
    policyRevision: 2,
    scope: "specialised",
    heritage: "caldari",
    activitySkillLevel: 2,
  });
});

test("a worker holding several lines is one row with several jobs", () => {
  // Mass-production skills buy slots, so this is the normal case and not an
  // edge one: three rows for one person would report a workforce larger than
  // the header counts.
  const state = {
    industryPilots: { a: worker() },
    industryJobs: {
      j1: workerJob(),
      j2: workerJob({ jobID: "LEI-2" }),
      j3: workerJob({ jobID: "LEI-3", activity: "research_time" }),
    },
  };
  const result = inspector.listIndustrialists(state);
  assert.equal(result.matched, 1);
  assert.equal(result.workers[0].jobs.length, 3);
});

test("a finished job leaves its worker idle rather than holding them busy", () => {
  const state = {
    industryPilots: { a: worker() },
    industryJobs: { j: workerJob({ status: "completed" }) },
  };
  const [row] = inspector.listIndustrialists(state).workers;
  assert.equal(row.busy, false);
  assert.equal(row.activity, "idle");
});

test("idle is a value the activity filter can be set to", () => {
  // "Who is doing nothing" is the question that gets asked about a workforce,
  // and a filter that could only name the four kinds of work could not ask it.
  const state = {
    industryPilots: {
      a: worker(),
      b: worker({ pilotID: 2_126_000_002, characterID: 2_126_000_002, name: "Bren C. Dall" }),
    },
    industryJobs: { j: workerJob() },
  };
  const idle = inspector.listIndustrialists(state, { activity: "idle" });
  assert.equal(idle.matched, 1);
  assert.equal(idle.workers[0].pilotID, 2_126_000_002);
  assert.deepEqual(idle.facets.activities, ["idle", "manufacturing"]);
});

test("the corporation facet is computed before the corporation filter narrows it", () => {
  // Computed after, choosing one corporation would leave it as the only one on
  // offer and there would be no way back to the others.
  const state = {
    industryPilots: {
      a: worker(),
      b: worker({ pilotID: 2_126_000_002, corporationID: 1_000_102 }),
    },
    industryJobs: {},
  };
  const result = inspector.listIndustrialists(state, { corporationID: 1_000_101 });
  assert.equal(result.matched, 1);
  assert.deepEqual(result.facets.corporations, [1_000_101, 1_000_102]);
});

test("the roster pages through the whole workforce rather than a capped slice", () => {
  const industryPilots = {};
  for (let index = 0; index < 250; index += 1) {
    const pilotID = 2_126_000_001 + index;
    industryPilots[String(pilotID)] = worker({ pilotID, characterID: pilotID });
  }
  const state = { industryPilots, industryJobs: {} };
  const second = inspector.listIndustrialists(state, { limit: 100, offset: 100 });
  assert.equal(second.matched, 250);
  assert.equal(second.workers.length, 100);
  // Page two continues page one rather than being a differently-ordered
  // hundred: the sort is by worker ID and is applied before the slice.
  assert.equal(second.workers[0].pilotID, 2_126_000_101);
  const tail = inspector.listIndustrialists(state, { limit: 100, offset: 200 });
  assert.equal(tail.workers.length, 50);
});

test("the search matches a worker by name, by station and by their own ID", () => {
  const state = { industryPilots: { a: worker() }, industryJobs: {} };
  const find = (text) => inspector.listIndustrialists(state, { text }).matched;
  assert.equal(find("alden"), 1);
  assert.equal(find("60003760"), 1);
  assert.equal(find("2126000001"), 1);
  assert.equal(find("badger"), 0);
});

test("a state with no workforce at all is an empty roster rather than a throw", () => {
  const result = inspector.listIndustrialists({});
  assert.deepEqual(result.workers, []);
  assert.equal(result.matched, 0);
  assert.equal(result.scanned, 0);
});

// ---- the blueprint list ----------------------------------------------------
//
// The detail carries the owner's blueprint ledger the way the client's own
// blueprint window carries yours, plus the two facts the client never has to
// state: whether the original is real or one the economy invented, and which
// job holds the asset right now.

function blueprintAsset(overrides = {}) {
  return {
    blueprintAssetID: "LEB-1",
    corporationID: 1_000_101,
    stationID: 6001,
    systemID: 30000142,
    blueprintTypeID: 688,
    blueprintName: "Caracal Blueprint",
    blueprintItemID: 0,
    productTypeID: 621,
    productTypeName: "Caracal",
    original: true,
    materialEfficiency: 6,
    timeEfficiency: 10,
    runsRemaining: null,
    inUseByJobID: null,
    createdAtMs: NOW - 10_000,
    updatedAtMs: NOW - 5_000,
    ...overrides,
  };
}

test("the detail lists the owner's blueprints, originals before their copies, fullest copy first", () => {
  const state = {
    industryJobs: {
      copy: industryJob({ jobID: "job-copy", status: "running", activity: "copying" }),
      run: industryJob({ jobID: "job-run", status: "running", activity: "manufacturing" }),
      done: industryJob({ jobID: "job-done", status: "completed", activity: "copying" }),
    },
    industryBlueprints: {
      a: blueprintAsset({ blueprintAssetID: "LEB-1", blueprintItemID: 9001, materialEfficiency: 8, inUseByJobID: "job-copy" }),
      b: blueprintAsset({ blueprintAssetID: "LEB-2", original: false, runsRemaining: 3, inUseByJobID: "job-run" }),
      c: blueprintAsset({ blueprintAssetID: "LEB-3", original: false, runsRemaining: 12, stationID: 6002 }),
      // A copy whose job has since finished still names the job it held: the
      // planner releases it on completion, but a stale handle must not light a
      // tile for a job that is not active.
      d: blueprintAsset({ blueprintAssetID: "LEB-4", original: false, runsRemaining: 1, inUseByJobID: "job-done" }),
      e: blueprintAsset({ blueprintAssetID: "LEB-5", blueprintName: "Badger Blueprint", productTypeID: 648, productTypeName: "Badger" }),
      theirs: blueprintAsset({ blueprintAssetID: "LEB-9", corporationID: 1_000_202 }),
    },
    miningDeposits: {},
    replacementDemands: {},
    metrics: {},
  };
  const detail = inspector.getIndustryProjection(
    industryDeps({ state }), { corporationID: 1_000_101, nowMs: NOW },
  ).detail;
  assert.deepEqual(detail.blueprints.map((row) => row.blueprintAssetID),
    ["LEB-5", "LEB-1", "LEB-3", "LEB-2", "LEB-4"]);
  assert.equal(detail.blueprintCount, 5, "the other corporation's is not counted");

  const [badger, original, fullest, running, stale] = detail.blueprints;
  assert.equal(badger.blueprintName, "Badger Blueprint");
  assert.equal(original.original, true);
  assert.equal(original.blueprintItemID, 9001, "a real, adopted original names its item");
  assert.equal(original.materialEfficiency, 8);
  assert.equal(original.runsRemaining, null, "an original has no run count");
  assert.equal(original.activity, "copying", "and says which activity holds it");
  assert.equal(fullest.runsRemaining, 12);
  assert.equal(fullest.activity, null);
  assert.equal(running.activity, "manufacturing");
  assert.equal(running.inUseByJobID, "job-run");
  assert.equal(stale.activity, null, "a finished job lights nothing");
  assert.equal(stale.inUseByJobID, "job-done", "though the handle is still reported");
});

test("the blueprint list is bounded and says how many there were", () => {
  const industryBlueprints = {};
  for (let index = 0; index < 8; index += 1) {
    industryBlueprints[`b-${index}`] = blueprintAsset({
      blueprintAssetID: `LEB-${index}`, original: false, runsRemaining: index + 1,
    });
  }
  const state = { industryJobs: {}, industryBlueprints, miningDeposits: {}, replacementDemands: {}, metrics: {} };
  const detail = inspector.getIndustryProjection(
    industryDeps({ state }), { corporationID: 1_000_101, nowMs: NOW, blueprintLimit: 3 },
  ).detail;
  assert.equal(detail.blueprints.length, 3);
  assert.equal(detail.blueprintCount, 8);
  assert.deepEqual(detail.blueprints.map((row) => row.runsRemaining), [8, 7, 6]);
});

test("the projection names the research targets, so the panel need not know the planner's constants", () => {
  const payload = inspector.getIndustryProjection(industryDeps(), { nowMs: NOW });
  assert.deepEqual(payload.totals.blueprintTargets, { materialEfficiency: 8, timeEfficiency: 16 });
  const tuned = inspector.getIndustryProjection(industryDeps({
    industry: { ...fakeIndustry(), BLUEPRINT_TARGET_ME: 10, BLUEPRINT_TARGET_TE: 20 },
  }), { nowMs: NOW });
  assert.deepEqual(tuned.totals.blueprintTargets, { materialEfficiency: 10, timeEfficiency: 20 });
});

test("a demand carries the pair a loss joins to it on, and what the replacement costs", () => {
  const state = {
    industryJobs: {}, industryBlueprints: {}, miningDeposits: {}, metrics: {},
    replacementDemands: {
      d: {
        demandID: "LER-1", status: "pending", shipName: "Caracal", shipTypeID: 621,
        stationID: 6001, requestedUnits: 9, fulfilledQuantities: { 621: 1, 2488: 4 },
        createdAtMs: NOW - 1_000, encounterID: "enc-9", actorID: "a-4", valueISK: 6_100_000.004,
      },
    },
  };
  const [demand] = inspector.getIndustryProjection(
    industryDeps({ state }), { corporationID: 1_000_101, nowMs: NOW },
  ).detail.demands;
  assert.equal(demand.encounterID, "enc-9");
  assert.equal(demand.actorID, "a-4");
  assert.equal(demand.valueISK, 6_100_000);
  assert.equal(demand.fulfilledUnits, 5);
});
