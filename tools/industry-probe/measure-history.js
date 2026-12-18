"use strict";

// Persistence benchmark only: completions come from a detached replay and the
// copied economy is exported read-only by export-economy.js in its own process.
// The native writer owns a new attested scratch store.
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { bytes, historyReport, repeatedDayJobs } = require("./history-measure");
const { compactHistory } = require("./observe");
const [rootArgument, input, output, economyExport] = process.argv.slice(2);
assert.ok(rootArgument && input && output && economyExport, "usage: measure-history.js <source-root> <replay-continuation.json> <output.json> <economy-export.json>");
assert.equal(path.dirname(fs.realpathSync(economyExport)), path.dirname(fs.realpathSync(input)), "the benchmark reads only the export alongside its detached replay");
const root = fs.realpathSync(rootArgument);
require(path.join(root, "server/tests/helpers/testEnv"))({ livingEconomy: true });
const database = require(path.join(root, "server/src/gameStore"));
database.setMutationDetectorEnabled(false);
database.setTableAutoFlush("npcRuntimeState", false);
const stateStore = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomyState"));
const archive = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomyArchive"));
const NativeDatabase = require(require.resolve("better-sqlite3", { paths: [path.join(root, "server")] }));
let source = JSON.parse(fs.readFileSync(input, "utf8"));
const jobs = source.probe.jobs;
const epoch = source.epoch, now = source.now;
source = null;
assert.ok(jobs.length > 0, "the benchmark needs observed completions");
// Preserve the complete copied economy, including its telemetry and unrelated
// collections. Hold those rows constant while varying retained factory jobs.
function readCopiedEconomy() {
  const exported = JSON.parse(fs.readFileSync(economyExport, "utf8")), table = exported.table;
  assert.equal(exported.beforeSHA, exported.afterSHA);
  assert.ok(table.livingEconomyStorageV2, "the copied source has a native V2 manifest");
  const read = (_table, location) => {
    let value = table;
    for (const key of location.split("/").filter(Boolean)) value = value?.[key];
    return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: value };
  };
  const storage = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomySplitStorage")).createSplitStorage({
    database: { read, readPersisted: read }, tableName: "npcRuntimeState",
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState });
  const snapshot = storage.readSnapshot("/livingEconomy");
  assert.equal(snapshot.source, "v2", "the benchmark uses the complete valid V2 snapshot");
  return snapshot.state;
}
const state = readCopiedEconomy();
const sourceStateSize = { jsonBytes: bytes(state), telemetryBytes: bytes(state.telemetry),
  collectionCounts: Object.fromEntries(stateStore._testing.COLLECTION_SPECS.map(spec => [spec.stateKey,
    Object.keys(spec.container ? state[spec.container]?.[spec.containerKey] || {} : state[spec.stateKey] || {}).length])) };
const otherIndustryJobs = Object.fromEntries(Object.entries(state.industryJobs).filter(([, job]) => job.status !== "completed"));
sourceStateSize.noncompletedIndustryJobs = Object.keys(otherIndustryJobs).length;
const spec = archive.buildArchiveSpecs({ isUnresolvedEstateJob: () => false }).find(row => row.collection === "industryJobs");
const rawTemplates = jobs.map(job => {
  const record = structuredClone(job); delete record.factionID; delete record.atMs;
  return record;
});
const templates = rawTemplates.map(job => {
  const record = structuredClone(job);
  assert.equal(spec.isTerminal(record), true);
  archive.archiveRecord(record, spec, now);
  return record;
});
const summary = historyReport(jobs, epoch, now);
summary.thirtyDayMeasuredRateFixture.archivedJobJSONBytes = bytes(repeatedDayJobs(templates, epoch));
const samples = [];
let reader;
function savedSize() {
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  if (!reader) {
    reader = new NativeDatabase(database._sqliteDbPath, { readonly: true, fileMustExist: true });
    reader.pragma("query_only = ON"); reader.pragma("mmap_size = 0");
  }
  const prefix = "livingEconomyIndustryJobsV2\x1f";
  const rows = reader.prepare("SELECT count(*) AS rows, sum(length(CAST(key AS BLOB)) + length(CAST(json AS BLOB))) AS bytes FROM npcRuntimeState WHERE key >= ? AND key < ?")
    .get(prefix, "livingEconomyIndustryJobsV2\x20");
  const total = reader.prepare("SELECT sum(length(CAST(key AS BLOB)) + length(CAST(json AS BLOB))) AS bytes FROM npcRuntimeState").get();
  return { industryRows: rows.rows, industryRowBytes: rows.bytes, wholeTableRowBytes: total.bytes,
    sqliteFileBytes: fs.statSync(database._sqliteDbPath).size,
    walFileBytes: fs.existsSync(database._sqliteDbPath + "-wal") ? fs.statSync(database._sqliteDbPath + "-wal").size : 0 };
}
function timedSave(options) {
  const started = performance.now();
  const written = stateStore.writeState(state, { ...options, borrowReference: true, trustedNormalizedState: true, force: true });
  assert.equal(written.success, true, JSON.stringify(written));
  const beforeFlush = performance.now(), flush = stateStore.flushDurably();
  assert.equal(flush.success, true, JSON.stringify(flush));
  return { totalMs: performance.now() - started, writeMs: beforeFlush - started,
    flushMs: performance.now() - beforeFlush, rows: written.stats?.totalWrites || null,
    writeStats: written.stats || stateStore.getPersistenceStatus().lastWriteStats };
}
module.exports = (async () => {
  for (const [shape, fixture] of [["unarchived", rawTemplates], ["archived", templates]]) for (const retained of [500, 1_500, 2_500]) {
    state.industryJobs = structuredClone(otherIndustryJobs);
    for (let n = 0; n < retained; n++) {
      const jobID = `LEI-${String(50_000_000 + n).padStart(8, "0")}`;
      state.industryJobs[jobID] = { ...structuredClone(fixture[n % fixture.length]), jobID };
    }
    const fixtureSave = timedSave({ fullRewrite: true });
    const full = [], delta = [];
    for (let n = 0; n < 3; n++) {
      state.updatedAtMs++;
      full.push(timedSave({ fullRewrite: true }));
      await new Promise(resolve => setImmediate(resolve));
      const jobID = `LEI-${String(50_000_000 + n).padStart(8, "0")}`;
      state.industryJobs[jobID].completedAtMs++;
      state.updatedAtMs++;
      delta.push(timedSave({ fullRewrite: false, dirtyIndustryJobsIDs: [jobID], metaDirty: true,
        eventsDirty: false, clocksDirty: false, telemetryDirty: false, mineralPolicyDirty: false }));
      assert.equal(delta.at(-1).writeStats.collections.industryJobs.upserts, 1);
      savedSize();
      const storedJob = reader.prepare("SELECT json FROM npcRuntimeState WHERE key = ?")
        .get(`livingEconomyIndustryJobsV2\x1f${jobID}`);
      assert.equal(JSON.parse(storedJob.json).completedAtMs, state.industryJobs[jobID].completedAtMs,
        "the measured one-job delta must actually reach the saved row");
      await new Promise(resolve => setImmediate(resolve));
    }
    const persistedSize = savedSize();
    assert.equal(persistedSize.industryRows, retained + sourceStateSize.noncompletedIndustryJobs,
      "the size measurement preserves every noncompleted row as well as the retained history");
    samples.push({ shape, retained, jobJSONBytes: bytes(state.industryJobs), wholeStateJSONBytes: bytes(state), persistedSize, fixtureSave, full, delta });
  }
  // Separate the cost of retaining unchanged history from writing 1,000 newly
  // completed rows. Construct fixtures outside the timed native write/flush.
  const thousandRowGrowth = [];
  for (const [shape, fixture] of [["unarchived", rawTemplates], ["archived", templates]]) for (let trial = 0; trial < 3; trial++) {
    state.industryJobs = structuredClone(otherIndustryJobs);
    const jobID = n => `LEI-${String(60_000_000 + n).padStart(8, "0")}`;
    for (let n = 0; n < 500; n++) state.industryJobs[jobID(n)] = {
      ...structuredClone(fixture[n % fixture.length]), jobID: jobID(n) };
    timedSave({ fullRewrite: true });
    const before = savedSize(), added = [];
    for (let n = 500; n < 1_500; n++) {
      const id = jobID(n); added.push(id);
      state.industryJobs[id] = { ...structuredClone(fixture[n % fixture.length]), jobID: id };
    }
    state.updatedAtMs++;
    const save = timedSave({ fullRewrite: false, dirtyIndustryJobsIDs: added, metaDirty: true,
      eventsDirty: false, clocksDirty: false, telemetryDirty: false, mineralPolicyDirty: false });
    const after = savedSize();
    assert.equal(save.writeStats.collections.industryJobs.upserts, 1_000);
    assert.equal(after.industryRows - before.industryRows, 1_000, "each measured growth save durably adds exactly 1,000 jobs");
    thousandRowGrowth.push({ shape, trial: trial + 1, added: added.length,
      addedIndustryRowBytes: after.industryRowBytes - before.industryRowBytes,
      before, after, save });
    await new Promise(resolve => setImmediate(resolve));
  }
  // Repeated online days construct a measured-size future fixture. Native row
  // writes below use flat scratch-only keys so every summary has one dirty row.
  const repeated = repeatedDayJobs(jobs, epoch);
  const records = compactHistory(repeated, epoch);
  for (const [key, record] of Object.entries(records)) assert.equal(database.write("npcRuntimeState", `/probeIndustryDailyV1:${key}`, record, { force: true }).success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  const summaryPrefix = "probeIndustryDailyV1:";
  const summaryRowSize = reader.prepare("SELECT count(*) AS rows, sum(length(CAST(key AS BLOB)) + length(CAST(json AS BLOB))) AS bytes FROM npcRuntimeState WHERE key >= ? AND key < ?")
    .get(summaryPrefix, "probeIndustryDailyV1;");
  assert.equal(summaryRowSize.rows, Object.keys(records).length);
  const summaryWrites = [];
  const keys = Object.keys(records);
  for (let n = 0; n < Math.min(100, repeated.length); n++) {
    const key = keys[n % keys.length], record = records[key];
    const started = performance.now(); record.jobs++; record.units++;
    assert.equal(database.write("npcRuntimeState", `/probeIndustryDailyV1:${key}`, record, { force: true }).success, true);
    const beforeFlush = performance.now();
    const flush = stateStore.flushDurably();
    assert.equal(flush.success, true);
    summaryWrites.push({ updateMs: beforeFlush - started, flushMs: performance.now() - beforeFlush,
      totalMs: performance.now() - started, flush });
    await new Promise(resolve => setImmediate(resolve));
  }
  // The expiry index is derived once on load and maintained as buckets appear.
  // A new online day visits only the keys for its expired day.
  const byOnlineDay = new Map();
  for (const [key, record] of Object.entries(records)) {
    const keysForDay = byOnlineDay.get(record.onlineDay) || [];
    keysForDay.push(key); byOnlineDay.set(record.onlineDay, keysForDay);
  }
  const expiryStarted = performance.now();
  const expiring = byOnlineDay.get(1) || [];
  for (const key of expiring) assert.equal(database.remove("npcRuntimeState", `/probeIndustryDailyV1:${key}`, { force: true }).success, true);
  const beforeExpiryFlush = performance.now();
  assert.equal(stateStore.flushDurably().success, true);
  const expiry = { records: expiring.length, removeMs: beforeExpiryFlush - expiryStarted,
    flushMs: performance.now() - beforeExpiryFlush, totalMs: performance.now() - expiryStarted };
  const pulseBins = new Map();
  for (const job of jobs) {
    const pulse = Math.ceil((Number(job.completedAtMs || job.atMs) - epoch) / 120_000);
    const bin = pulseBins.get(pulse) || []; bin.push(job); pulseBins.set(pulse, bin);
  }
  const aggregateRecords = {}, aggregation = [];
  for (let pulse = 0; pulse <= 5_760; pulse++) {
    const started = performance.now(), bin = pulseBins.get(pulse) || [];
    for (const job of bin) {
      const day = Math.max(1, Math.ceil((Number(job.completedAtMs || job.atMs) - epoch) / 86_400_000));
      const key = `${job.factionID}:${job.productTypeID}:${job.activity}:${day}`;
      const row = aggregateRecords[key] ||= { factionID: job.factionID, typeID: job.productTypeID,
        activity: job.activity, onlineDay: day, jobs: 0, units: 0, successes: 0 };
      row.jobs++; row.units += Number(job.productQuantity) || 0; row.successes += Number(job.inventionSucceeded === true);
    }
    aggregation.push({ pulse, jobs: bin.length, ms: performance.now() - started });
  }
  assert.deepEqual(aggregateRecords, compactHistory(jobs, epoch), "incremental pulse summary conserves every completion and unit");
  assert.equal(database.flushAllSync().success, true);
  const result = { input, root, economyExport, sourceStateSize, store: database._sqliteDbPath, mutationDetector: database.isMutationDetectorEnabled(),
    summary, summaryRowSize, archivedTemplateBytes: bytes(templates), samples, thousandRowGrowth,
    summaryFlushPolicy: "native flushDurably, matching the retained-job benchmark", summaryWrites, expiry, aggregation };
  fs.writeFileSync(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ output, samples: samples.map(({ shape, retained, jobJSONBytes, wholeStateJSONBytes, persistedSize, full, delta }) => ({ shape, retained, jobJSONBytes, wholeStateJSONBytes, persistedSize, full, delta })), summary: result.summary }));
  reader.close(); database._shutdownPersistenceWorkerForTests(); database._closeSqliteForTests();
})().catch(error => { console.error(error); process.exitCode = 1; });
