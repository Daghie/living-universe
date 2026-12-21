"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { createSplitStorage } = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const { createIndustryHistory } = require("../src/_secondary/industryHistory");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const NOW = 1_800_000_000_000;
const CORPORATION = 98190102;
const FACTION = 500001;

test.after(() => database._closeSqliteForTests());

function flushForReader() {
  assert.equal(stateStore.flushDurably().success, true);
  // Production's accepted outbox handoff is already durable. This raw read-only
  // reader does not recover the outbox, so also await its physical table image.
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
}

// A separate process reconstructs the actual saved rows, opens SQLite read-only
// and then retries the same completion through a newly constructed owner.
function coldRead(replayJobID = "") {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA mmap_size=0;');
    const rows = new Map(db.prepare('SELECT key,json FROM npcRuntimeState ORDER BY key').all().map(r=>[r.key,JSON.parse(r.json)]));
    db.close();
    // b29 L11: industryHistory is a row of its own (livingEconomyIndustryHistoryV1), no longer in meta.
    const state = { ...rows.get('livingEconomyMetaV2'), ...(rows.get('livingEconomyIndustryHistoryV1') || {}),
      industryJobs: {}, industryDailyTotals: {} };
    for(const [key,row] of rows) {
      if(key.startsWith('livingEconomyIndustryJobsV2\\x1f')) state.industryJobs[row.jobID] = row;
      if(key.startsWith('livingEconomyIndustryDailyV1:')) state.industryDailyTotals[row.totalID] = row;
    }
    const { createIndustryHistory } = require(process.argv[2]);
    const { DeadlineQueue } = require(process.argv[3]);
    const owner = createIndustryHistory({ getFactionID: () => 500001,
      getOnlineMs: () => state.industryHistory?.onlineMs || 0, createQueue: () => new DeadlineQueue() });
    let counted = null;
    if(process.argv[4]) counted = owner.completed(state, state.industryJobs[process.argv[4]] ||
      { jobID: process.argv[4], corporationID: 98190102, productTypeID: 34, productQuantity: 7 }, ${NOW});
    process.stdout.write(JSON.stringify({state,counted}));
  `;
  const child = spawnSync(process.execPath, ["-e", script, sqlite.getDatabasePath(),
    require.resolve("../src/_secondary/industryHistory"), require.resolve("../src/space/liveEvents/deadlineQueue"),
    replayJobID], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function mutations() {
  const dirty = {}, removed = {};
  return {
    changed: (group, id) => (dirty[group] ||= new Set()).add(id),
    removed: (group, id) => (removed[group] ||= new Set()).add(id), meta: () => {},
    batch: () => Object.fromEntries([
      ...Object.entries(dirty).map(([group, ids]) => [`dirty${group[0].toUpperCase()}${group.slice(1)}IDs`, [...ids]]),
      ...Object.entries(removed).map(([group, ids]) => [`removed${group[0].toUpperCase()}${group.slice(1)}IDs`, [...ids]]),
    ]),
  };
}

test("native manufacturing, copying and invention checkpoint their receipts and totals together", async t => {
  const state = stateStore.buildDefaultState();
  const station = { stationID: 60000001, systemID: 30000001 };
  const good = { typeID: 34, name: "Tritanium" };
  t.mock.method(catalog, "getStation", () => station);
  t.mock.method(catalog, "getGood", () => good);
  database.write("livingCorporationStock", "/factionUsageClock", { revision: 2, onlineMs: 1234 });
  const job = (number, overrides) => ({ jobID: `LEI-${String(number).padStart(8, "0")}`,
    status: "running", activity: "manufacturing", corporationID: CORPORATION,
    stationID: station.stationID, systemID: station.systemID, pilotID: "worker", pilotName: "Worker",
    productTypeID: 34, productTypeName: "Tritanium", productQuantity: 7,
    outputValueISK: 30, runs: 1, endsAtMs: NOW - 1, inputs: [{ typeID: 35, quantity: 10 }], ...overrides });
  state.industryBlueprints.original = { blueprintAssetID: "original", original: true,
    blueprintTypeID: 100, productTypeID: 34, corporationID: CORPORATION, stationID: station.stationID };
  const jobs = [job(1), job(2, { activity: "copying", blueprintAssetID: "original", productQuantity: 0, copyRuns: 10 }),
    job(3, { activity: "invention", productQuantity: 0, inventionChance: 1,
      inventionCopy: { runs: 10, materialEfficiency: 2, timeEfficiency: 4 } }),
    job(4, { activity: "invention", productQuantity: 0, inventionChance: 0 })];
  state.industryJobs = Object.fromEntries(jobs.map(row => [row.jobID, row]));
  state.industryPilots.worker = { pilotID: "worker" };
  state.nextIndustryJobNumber = 5;
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  flushForReader();
  const marks = mutations();
  const deps = { adjustStock: async () => ({ success: true }), historyMutations: marks };
  for (const row of jobs) assert.equal(await industry._testing.completeJob(state, row, new Map(), deps, NOW), true);
  state.updatedAtMs = NOW;
  // This is the named-row path used by a source fence inside the same pulse,
  // before the ordinary final checkpoint. It must already include every total.
  assert.equal(stateStore.writeState(state, { fullRewrite: false, ...marks.batch() }).success, true);
  flushForReader();
  const restored = coldRead(jobs[0].jobID);
  assert.equal(restored.counted, false);
  assert.equal(Object.keys(restored.state.industryDailyTotals).length, 3);
  assert.deepEqual(Object.values(restored.state.industryDailyTotals).map(row =>
    [row.activity, row.jobs, row.units, row.successes, row.failures, row.copies, row.copyRuns]),
  [["copying", 1, 0, 0, 0, 1, 10], ["invention", 2, 0, 1, 1, 1, 10], ["manufacturing", 1, 7, 0, 0, 0, 0]]);
  assert.deepEqual(restored.state.industryHistory.awaiting, {});
  for (const row of Object.values(restored.state.industryJobs)) {
    assert.equal(row.status, "completed");
    assert.equal(row.pilotName, "Worker");
    assert.deepEqual(row.inputs, [{ typeID: 35, quantity: 10 }]);
    assert.equal(row.completedOnlineMs, 1234);
  }
  const normalized = stateStore.readState();
  assert.deepEqual(normalized.industryDailyTotals, restored.state.industryDailyTotals);
  assert.deepEqual(normalized.industryHistory, restored.state.industryHistory);
});

function refusingWriter(isRefused) {
  const port = { ...database, write(table, rowPath, value, options) {
    if (isRefused() && rowPath.startsWith("/livingEconomyIndustryDailyV1:")) {
      return { success: false, errorMsg: "INJECTED_TOTAL_WRITE_FAILURE" };
    }
    return database.write(table, rowPath, value, options);
  } };
  return createSplitStorage({ database: port, tableName: "npcRuntimeState",
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState });
}

// IND-S3 (1.0.1): a refused history row no longer refuses the whole save. The job row lands, the totals are
// deferred, and the retry counts the job once.
test("a refused total row is deferred: the job saves, the retry counts once", () => {
  const state = stateStore.buildDefaultState();
  const history = createIndustryHistory({ getFactionID: () => FACTION, getOnlineMs: () => 1234,
    createQueue: () => new DeadlineQueue() });
  const row = { jobID: "LEI-00000001", status: "running", activity: "manufacturing",
    corporationID: CORPORATION, productTypeID: 34, productQuantity: 7 };
  state.industryJobs[row.jobID] = row;
  state.nextIndustryJobNumber = 2;
  history.ensure(state, NOW);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  flushForReader();
  const marks = mutations();
  assert.equal(history.completed(state, row, NOW, marks), true);
  row.status = "completed"; row.completedAtMs = NOW; state.updatedAtMs = NOW;
  let fail = true;
  const writer = refusingWriter(() => fail);
  assert.equal(writer.writeState(state, { fullRewrite: false, ...marks.batch() }).success, true,
    "the economy save lands without the refused history row");
  assert.equal(database.flushTableSync("npcRuntimeState").success, true, "the table flush is not held");
  const deferred = coldRead();
  assert.equal(deferred.state.industryJobs[row.jobID].status, "completed", "the job row is on disk");
  assert.deepEqual(deferred.state.industryDailyTotals, {}, "the total is deferred");
  assert.equal(coldRead(row.jobID).counted, false, "the receipt landed: a restart never counts the job again");
  fail = false;
  assert.equal(writer.writeState(state, { fullRewrite: false, ...marks.batch() }).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  const resumed = coldRead(row.jobID);
  assert.equal(resumed.counted, false);
  assert.equal(Object.values(resumed.state.industryDailyTotals).length, 1);
  assert.equal(Object.values(resumed.state.industryDailyTotals)[0].jobs, 1, "counts once");
  assert.equal(resumed.state.industryJobs[row.jobID].status, "completed");
});

// IND-S3 review C2: the stripped retry is a full rewrite, which deletes every stored row its source lacks.
// It must keep the totals already stored, so a crash during a deferral loses at most the unsaved new day.
test("a deferral keeps the daily totals already stored", () => {
  const state = stateStore.buildDefaultState();
  const history = createIndustryHistory({ getFactionID: () => FACTION, getOnlineMs: () => 1234,
    createQueue: () => new DeadlineQueue() });
  const first = { jobID: "LEI-00000001", status: "running", activity: "manufacturing",
    corporationID: CORPORATION, productTypeID: 34, productQuantity: 7 };
  const second = { jobID: "LEI-00000002", status: "running", activity: "manufacturing",
    corporationID: CORPORATION, productTypeID: 35, productQuantity: 3 };
  state.industryJobs[first.jobID] = first; state.industryJobs[second.jobID] = second;
  state.nextIndustryJobNumber = 3;
  history.ensure(state, NOW);
  const firstMarks = mutations();
  assert.equal(history.completed(state, first, NOW, firstMarks), true);
  first.status = "completed"; first.completedAtMs = NOW;
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  flushForReader();
  const storedTotals = coldRead().state.industryDailyTotals;
  assert.equal(Object.keys(storedTotals).length, 1, "one total is stored before the fault");
  const marks = mutations();
  assert.equal(history.completed(state, second, NOW, marks), true);
  second.status = "completed"; second.completedAtMs = NOW; state.updatedAtMs = NOW;
  const writer = refusingWriter(() => true);
  assert.equal(writer.writeState(state, { fullRewrite: false, ...marks.batch() }).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  const crashed = coldRead();
  assert.equal(crashed.state.industryJobs[second.jobID].status, "completed");
  assert.deepEqual(crashed.state.industryDailyTotals, storedTotals, "the stored total survives the deferral");
});

test("expiry persists row removals and the receipt still protects a replay after restart", () => {
  const state = stateStore.buildDefaultState();
  let clock = 0;
  const history = createIndustryHistory({ getFactionID: () => FACTION, getOnlineMs: () => clock,
    createQueue: () => new DeadlineQueue() });
  const job = { jobID: "LEI-00000050", status: "running", activity: "manufacturing",
    corporationID: CORPORATION, productTypeID: 34, productQuantity: 7 };
  state.industryJobs[job.jobID] = job;
  state.nextIndustryJobNumber = 51;
  history.ensure(state, NOW);
  const marks = mutations();
  history.completed(state, job, NOW, marks);
  job.status = "completed"; job.completedAtMs = NOW;
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  flushForReader();
  clock = 30 * 86_400_000;
  const expiryMarks = mutations();
  assert.deepEqual(history.prune(state, NOW + 31 * 86_400_000, expiryMarks), { detail: 1, daily: 1 });
  assert.equal(stateStore.writeState(state, { fullRewrite: false, ...expiryMarks.batch() }).success, true);
  flushForReader();
  const restored = coldRead(job.jobID);
  assert.equal(restored.counted, false);
  assert.deepEqual(restored.state.industryJobs, {});
  assert.deepEqual(restored.state.industryDailyTotals, {});
  restored.state.nextIndustryJobNumber = 1;
  assert.equal(industry._testing.makeIndustryJobID(restored.state), "LEI-00000051",
    "the receipt's serial floor outlives expired rows");
});

test("a native terminal copy failure expires its full detail without counting an output", async () => {
  const state = stateStore.buildDefaultState();
  const job = { jobID: "LEI-00000099", status: "running", activity: "copying",
    corporationID: CORPORATION, productTypeID: 34, productQuantity: 0, copyRuns: 10,
    endsAtMs: NOW - 1, blueprintAssetID: "missing", inputs: [{ typeID: 35, quantity: 10 }] };
  state.industryJobs[job.jobID] = job;
  state.nextIndustryJobNumber = 100;
  assert.equal(await industry._testing.completeJob(state, job, new Map(), {}, NOW), false);
  assert.equal(job.status, "failed");
  assert.deepEqual(state.industryHistory.awaiting, {});
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  flushForReader();
  assert.deepEqual(coldRead().state.industryJobs[job.jobID].inputs, job.inputs);
  assert.deepEqual(industry.pruneHistory(state, NOW + 86_400_000), { detail: 0, daily: 0 });
  const marks = mutations();
  assert.deepEqual(industry.pruneHistory(state, NOW + 86_400_001, marks), { detail: 1, daily: 0 });
  state.updatedAtMs = NOW + 86_400_001;
  assert.equal(stateStore.writeState(state, { fullRewrite: false, ...marks.batch() }).success, true);
  flushForReader();
  const restored = coldRead(job.jobID);
  assert.equal(restored.counted, false);
  assert.deepEqual(restored.state.industryJobs, {});
  assert.deepEqual(restored.state.industryDailyTotals, {});
});
