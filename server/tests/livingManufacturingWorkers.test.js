"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const workforce = require(root + "livingEconomyIndustrialWorkforce");
const stateStore = require(root + "livingEconomyState");
const demandCoverage = require(root + "livingEconomyDemandCoverage");

// A fabrication recipe (minerals only, no blueprint): the goods the played world
// was planning when no faction manufactured anything.
const GOOD = catalog.GOODS.find((g) => g.name === "'Arbalest' Cruise Launcher I");
const STATION_BASE = 61_000_000;

function station(offset, overrides = {}) {
  return {
    stationID: STATION_BASE + offset,
    systemID: 30_000_000 + offset,
    corporationID: 1_000_001,
    factionID: 500001,
    raceID: 1,
    regionID: 10000002,
    hubTier: "local",
    security: 0.9,
    demand: {},
    production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 },
    seedBaseStock: false,
    factionResourceAccess: true,
    ...overrides,
  };
}

function worker(pilotID, stationID, overrides = {}) {
  return {
    pilotID,
    characterID: pilotID,
    name: `Worker ${pilotID}`,
    career: "manufacturer",
    corporationID: 1_000_001,
    factionID: 500001,
    stationID,
    skills: {},
    identityStatus: "authoritative",
    countsAsPopulation: true,
    // Skips the station-catalog employer lookup; every other filter is live.
    employerPolicyGrandfathered: true,
    industryWorkAvailability: {
      allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244",
    },
    ...overrides,
  };
}

function freshState(rows) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = Object.fromEntries(rows.map((row) => [String(row.pilotID), row]));
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  // The authoritative population path: no synthetic pilots are ever conjured.
  state.manufacturerIdentityBridge = { authoritative: true };
  return state;
}

const materialIDs = new Set(industry.getRecipe(GOOD).materials.map((m) => m.typeID));
function stockReader(calls) {
  return (_map, stationID, typeID) => {
    if (calls) calls.n += 1;
    return { station_id: stationID, type_id: typeID, quantity: materialIDs.has(typeID) ? 100_000_000 : 0, price: 1 };
  };
}
const adjustStock = async () => ({ success: true });

test("the worker index and choosePilot filter through one predicate", () => {
  const rows = [
    worker(1, STATION_BASE + 1),
    worker(2, STATION_BASE + 2, { industryWorkAvailability: { schedulerEligible: false, blocker: "NO_PRODUCTION_QUEUE_OR_FACILITY_AT_STATION" } }),
    worker(3, STATION_BASE + 3, { researchReservation: { jobID: "R-1" } }),
    worker(4, STATION_BASE + 4, { identityStatus: "migration-pending", countsAsPopulation: false }),
    worker(5, STATION_BASE + 5, { career: "hauler" }),
    worker(6, STATION_BASE + 6),
    worker(7, STATION_BASE + 6),
  ];
  const state = freshState(rows);
  const index = workforce.createWorkerIndex(state);
  for (let offset = 0; offset <= 8; offset += 1) {
    const stationID = STATION_BASE + offset;
    assert.equal(
      index.hasWorker(stationID),
      workforce.choosePilot(state, stationID, "manufacturing") !== null,
      `station offset ${offset}`,
    );
  }
  assert.deepEqual([...index.stationIDs()].sort(), [STATION_BASE + 1, STATION_BASE + 6]);
  // Two workers with one slot each are two free slots; noteInstalled spends them.
  assert.equal(index.freeSlots(STATION_BASE + 6, "manufacturing"), 2);
  index.noteInstalled(STATION_BASE + 6, "manufacturing");
  assert.equal(index.freeSlots(STATION_BASE + 6, "manufacturing"), 1);
  assert.equal(index.freeSlots(STATION_BASE + 3, "manufacturing"), 0);
});

test("free slots follow the jobs already running", () => {
  const state = freshState([worker(1, STATION_BASE + 1)]);
  state.industryJobs.J1 = { jobID: "J1", status: "running", activityGroup: "manufacturing", pilotID: 1 };
  state.industryJobs.J2 = { jobID: "J2", status: "completed", activityGroup: "manufacturing", pilotID: 1 };
  const index = workforce.createWorkerIndex(state);
  assert.equal(index.hasWorker(STATION_BASE + 1), true);
  assert.equal(index.freeSlots(STATION_BASE + 1, "manufacturing"), 0);
  assert.equal(index.freeSlots(STATION_BASE + 1, "science"), 1);
  assert.equal(workforce.choosePilot(state, STATION_BASE + 1, "manufacturing"), null);
});

test("the memo costs two passes over 5,000 pilot rows however many of 1,684 stations are asked", () => {
  // 90 real Manufacturers among 5,000 rows, as in a full population.
  const rows = [];
  for (let i = 0; i < 90; i += 1) rows.push(worker(100 + i, STATION_BASE + 1 + (i % 11)));
  for (let i = 0; i < 4_910; i += 1) rows.push(worker(1_000 + i, STATION_BASE + 20 + (i % 500), { career: "hauler" }));
  const state = freshState(rows);
  const reads = { n: 0 };
  state.industryPilots = new Proxy(state.industryPilots, {
    get(target, key, receiver) {
      if (typeof key === "string" && Object.hasOwn(target, key)) reads.n += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const index = workforce.createWorkerIndex(state);
  const built = reads.n;
  assert.equal(built, 2 * 5_000, "one pass per activity group");
  let answered = 0;
  for (let offset = 0; offset < 1_684; offset += 1) {
    if (index.hasWorker(STATION_BASE + offset)) answered += 1;
    index.freeSlots(STATION_BASE + offset, "manufacturing");
  }
  assert.equal(reads.n, built, "1,684 planning questions read no pilot rows");
  assert.equal(answered, 11);
  assert.equal(index.stats.stations, 11);
});

test("planning scans only stations that host a worker, out of 1,684", async () => {
  const all = [];
  for (let i = 0; i < 1_684; i += 1) all.push(station(i));
  const workers = [worker(1, STATION_BASE + 5), worker(2, STATION_BASE + 900)];
  const state = freshState(workers);
  const index = workforce.createWorkerIndex(state);
  const stats = {};
  const calls = { n: 0 };
  const candidates = await industry._testing.buildCandidates(state, new Map(), stockReader(calls), 1_800_000_000_000, {
    stations: all, allStations: all, factionScoped: false, workerIndex: index, stats,
  });
  assert.equal(stats.stationsSkippedNoWorker, 1_682);
  assert.ok(candidates.length > 0);
  assert.deepEqual([...new Set(candidates.map((c) => c.station.stationID))].sort(),
    [STATION_BASE + 5, STATION_BASE + 900]);
  // The stock reader is the per-row cost of a scan. Scanning one station with no
  // index costs `single`; with the index the whole map costs two stations' worth.
  const single = { n: 0 };
  await industry._testing.buildCandidates(state, new Map(), stockReader(single), 1_800_000_000_000, {
    stations: [all[5]], allStations: [all[5]], factionScoped: false,
  });
  assert.ok(single.n > 0);
  assert.ok(calls.n <= 2 * single.n + 8, `${calls.n} stock reads against ${single.n} for one station`);
});

test("worker-less producers do not spend the install budget and a viable line behind them starts", async () => {
  // Thirty producers with stock and no worker sort BEFORE the one that has a
  // worker (equal scores tie-break on station ID). Before the fix their attempts
  // filled the pulse and nothing was ever installed.
  const all = [];
  for (let i = 0; i < 30; i += 1) all.push(station(i));
  const viable = station(500);
  all.push(viable);
  const state = freshState([worker(1, viable.stationID)]);
  const deps = { getStockRow: stockReader(), adjustStock, addEvent: () => {}, stations: all, allStations: all, factionScoped: false };
  const result = await industry.process(state, new Map(), deps, 1_800_000_000_000);
  const jobs = Object.values(state.industryJobs);
  assert.ok(jobs.length >= 1, "a job was created");
  assert.ok(jobs.every((job) => job.stationID === viable.stationID && job.pilotID === 1),
    "only at the station that hosts the worker, by that worker");
  assert.equal(state.metrics.industryInstallBudgetSaturatedPulses || 0, 0);
  assert.equal(state.metrics.industryStationsSkippedNoWorker, 30);
  assert.ok(result.installed >= 0);
});

test("a station whose worker has no slot left is skipped, not attempted, and others still run", async () => {
  const busy = station(1);
  const free = station(2);
  const state = freshState([worker(1, busy.stationID), worker(2, free.stationID)]);
  state.industryJobs.LEI_BUSY = { jobID: "LEI_BUSY", status: "running", activityGroup: "manufacturing", pilotID: 1,
    activity: "manufacturing", productTypeID: 1, stationID: busy.stationID, endsAtMs: 9_999_999_999_999 };
  const deps = { getStockRow: stockReader(), adjustStock, addEvent: () => {}, stations: [busy, free], allStations: [busy, free], factionScoped: false };
  await industry.process(state, new Map(), deps, 1_800_000_000_000);
  const created = Object.values(state.industryJobs).filter((job) => job.jobID !== "LEI_BUSY");
  assert.ok(created.length >= 1);
  assert.ok(created.every((job) => job.stationID === free.stationID));
  assert.ok(state.metrics.industryCandidatesSkippedNoWorker > 0, "busy candidates counted, not attempted");
});

test("producer selection plans only where a worker is stationed and still counts the whole pool", async () => {
  const withWorker = station(1);
  const withoutWorker = station(2);
  const state = freshState([worker(1, withWorker.stationID)]);
  state.replacementDemands.D1 = {
    demandID: "D1", status: "pending", corporationID: 1_000_001, stationID: withoutWorker.stationID,
    requirements: [{ typeID: GOOD.typeID, quantity: 4 }],
  };
  // Inputs exist ONLY at the station without a worker: the planner must still
  // choose the worker's station and ask for the inputs to be hauled there.
  const getStockRow = (_map, stationID, typeID) => ({
    quantity: stationID === withoutWorker.stationID && materialIDs.has(typeID) ? 1_000_000 : 0, price: 1,
  });
  const workerIndex = workforce.createWorkerIndex(state);
  await demandCoverage.audit(state, new Map(), {
    getStockRow, getRecipe: industry.getRecipe, stations: [withWorker, withoutWorker], factionScoped: false,
    activeJobs: [], workerIndex,
  }, 1_800_000_000_000);
  const supply = state.replacementDemands.D1.requirements[0].supply;
  assert.equal(supply.producerStationID, withWorker.stationID);
  assert.ok(supply.inputRequirements.length > 0);
  assert.ok(supply.inputRequirements.every((input) => input.missingQuantity > 0 && input.routableQuantity >= input.missingQuantity),
    "inputs are missing at the worker's station and routable from the pool");
  assert.equal(supply.supplyStatus, "awaiting_inputs");
  // With no worker anywhere there is no eligible producer, not a phantom one.
  const nobody = workforce.createWorkerIndex(freshState([]));
  state.replacementDemands.D1.requirements[0].supply = undefined;
  await demandCoverage.audit(state, new Map(), {
    getStockRow, getRecipe: industry.getRecipe, stations: [withWorker, withoutWorker], factionScoped: false,
    activeJobs: [], workerIndex: nobody,
  }, 1_800_000_000_001);
  assert.equal(state.replacementDemands.D1.requirements[0].supply.producerStationID, 0);
  assert.equal(state.replacementDemands.D1.requirements[0].supply.blockingReason, "NO_ELIGIBLE_PRODUCER");
});

test("the new counters exist in a fresh economy state", () => {
  const state = stateStore.buildDefaultState();
  assert.equal(state.metrics.industryCandidatesSkippedNoWorker, 0);
  assert.equal(state.metrics.industryStationsSkippedNoWorker, 0);
});
