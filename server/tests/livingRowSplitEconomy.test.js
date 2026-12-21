"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { tapJournal } = require("./helpers/journalTap");
const { isDeepStrictEqual } = require("node:util");

// The Living Economy's meta row held every map that is not an entity collection: a played world's was
// 495 KB and was rewritten, whole, by each of ~7,000 saves an hour (3.5 GB/h) because a counter moved.
// The big maps are rows of their own now, so a save that moves a counter writes the counter's row.
//
//   * bytes: one counter moved -> only the small meta row is written; one mining demand moved -> that
//     demand's row only; nothing moved -> the manifest only.
//   * round trip: save -> load gives the same state.
//   * old layout: the rows a build from before the split wrote (tests/fixtures/rowSplitOldLayout.json.gz,
//     produced by that build) load, convert on their first save, and load again identically.
//   * crash points: the conversion is one save; applying any prefix of its row changes, in three orders,
//     to the old image must load as the old state, the new state, or be refused -- never a state that
//     lost a map without saying so.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { createSplitStorage, ROW_SPLIT_REVISION } = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, readOldLayout, diskRows, changedBytes, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => database._closeSqliteForTests());

const ECONOMY = "livingEconomy";
const MOVED = ["reprocessingRuns", "miningDemands", "industryT1AccessGrants", "refineEarmarks",
  "miningDemandWatch", "stockInputWatch", "industryCareerCoverage", "procurement"];
const job = n => ({ jobID: `LEJ-${n}`, status: "delivered", kind: "outpost_freight", corporationID: 1000124, quantity: n });
const SAVE = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };

function playedState() {
  return world.buildEconomyState({ jobs: [job(1), job(2), job(3)], ...fixtures.economyOverlay() });
}

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  return diskRows(sqlite.getDatabasePath());
}

function economyRows(rows) {
  return Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(ECONOMY)));
}

function clearEconomy() {
  stateStore.removeState();
  for (const key of Object.keys(economyRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove("npcRuntimeState", "/" + key.split(SEP).join("/"));
  }
  flush();
}

test("a save that moved one counter writes the small meta row, not the maps", t => {
  clearEconomy();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  state.updatedAtMs += 1000;
  state.metrics.jobsCreated = (state.metrics.jobsCreated || 0) + 1;
  state.nextEventNumber += 1;
  const result = stateStore.writeState(state, SAVE);
  assert.equal(result.success, true);
  const written = changedBytes(before, flush(), ECONOMY);
  // Base: livingEconomyMetaV2 alone is ~520 KB. Layout 2: counters, metrics and the industry history
  // -- about 20 KB with this fixture. b29 L11: the clock, the event counter and the metrics are the
  // hot meta row and the metrics a row of their own, so the meta row is not written at all.
  t.diagnostic(`bytes written by a counter-only save: ${written.bytes}`);
  assert.ok(written.bytes < 8_000, `${written.bytes} bytes in ${written.keys.join(", ")}`);
  assert.deepEqual(written.keys.sort(), ["livingEconomyMetaHotV1", "livingEconomyMetricsV1", "livingEconomyStorageV2"]);
});

test("a save that moved one mining demand writes that demand's row", t => {
  clearEconomy();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  const before = flush();
  const demandID = Object.keys(state.miningDemands)[7];
  state.miningDemands[demandID].lastSeenAtMs += 5000;
  state.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), ECONOMY);
  assert.ok(written.keys.includes(`livingEconomyMiningDemandsV2${SEP}${demandID}`), written.keys.join(", "));
  assert.equal(written.keys.filter(key => key.startsWith(`livingEconomyMiningDemandsV2${SEP}`)).length, 1);
  t.diagnostic(`bytes written by a one-demand save: ${written.bytes}`);
  assert.ok(written.bytes < 24_000, `${written.bytes}`);
  assert.deepEqual(stateStore.readState({}).miningDemands[demandID], state.miningDemands[demandID]);
});

test("a save that moved nothing writes the manifest only", () => {
  clearEconomy();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  const before = flush();
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), ECONOMY);
  assert.deepEqual(written.keys, ["livingEconomyStorageV2"]);
  assert.ok(written.bytes < 1000, `${written.bytes}`);
});

test("entries removed or added in a split map are removed or added on disk", () => {
  clearEconomy();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  flush();
  const [removedID, keptID] = Object.keys(state.reprocessingRuns);
  delete state.reprocessingRuns[removedID];
  state.reprocessingRuns["LER-REPRO-999999"] = { ...state.reprocessingRuns[keptID], runID: "LER-REPRO-999999" };
  delete state.refineEarmarks[Object.keys(state.refineEarmarks)[0]];
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const disk = flush();
  assert.equal(`livingEconomyReprocessingRunsV2${SEP}${removedID}` in disk, false);
  assert.equal(`livingEconomyReprocessingRunsV2${SEP}LER-REPRO-999999` in disk, true);
  assert.deepEqual(stateStore.readState({}), expectedState(state));
});

test("round trip: the played-world fixture loads back as the state that was saved", () => {
  clearEconomy();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const loaded = stateStore.readState({});
  assert.deepEqual(loaded, expectedState(state));
  for (const key of MOVED) assert.ok(loaded[key] !== undefined, key);
  const meta = JSON.parse(flush()["livingEconomyMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} is still in the meta row`);
  assert.equal(meta.rowSplitRevision, ROW_SPLIT_REVISION);
});

function oldImage() {
  return economyRows(readOldLayout());
}

// What a load returns for the fixture. normalizeState leaves out `stationTrades`, which the loader
// always attaches (an empty collection), on the old layout and the new one alike.
function expectedState(state = playedState()) {
  return { stationTrades: {}, ...stateStore._testing.normalizeState(state) };
}

function loadImage(rows) {
  const storage = createSplitStorage({
    database: fakeDatabase(rows), tableName: "npcRuntimeState",
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
  });
  return storage.readSnapshot("/livingEconomy");
}

test("old layout: the rows an older build wrote load, convert on the first save and load again", () => {
  clearEconomy();
  const old = oldImage();
  const oldMeta = JSON.parse(old["livingEconomyMetaV2"]);
  for (const key of MOVED) assert.ok(key in oldMeta, `fixture: ${key} is in the old meta row`);
  assert.equal(JSON.parse(old["livingEconomyStorageV2"]).rowSplitRevision, undefined);
  assert.equal(JSON.parse(old["livingEconomyStorageV2"]).storageSchemaVersion, 2, "the older build wrote schema 2");
  installRows(database, old);
  assert.equal(flush()["livingEconomyMetaV2"], old["livingEconomyMetaV2"]);

  const loaded = stateStore.readState({});
  assert.equal(stateStore.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, expectedState());

  // The first save is the conversion: one full rewrite, flagged as a migration.
  const result = stateStore.writeState(loaded, SAVE);
  assert.equal(result.success, true);
  assert.equal(result.migration, true);
  assert.equal(result.fullRewrite, true);
  const converted = flush();
  const meta = JSON.parse(converted["livingEconomyMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} left in meta`);
  assert.equal(JSON.parse(converted["livingEconomyStorageV2"]).rowSplitRevision, ROW_SPLIT_REVISION);
  assert.equal(JSON.parse(converted["livingEconomyStorageV2"]).storageSchemaVersion, 5); // 5 since b29 L11 (event ring chunk rows)
  assert.ok(Buffer.byteLength(converted["livingEconomyMetaV2"]) < 24_000);
  assert.deepEqual(stateStore.readState({}), expectedState());
  assert.deepEqual(loadImage(economyRows(converted)).state, expectedState());

  // And it happens once: the next save is an ordinary one.
  const again = stateStore.writeState(loaded, SAVE);
  assert.equal(again.migration, false);
  assert.equal(again.fullRewrite, false);
});

function conversionOps() {
  const old = oldImage();
  clearEconomy();
  installRows(database, old);
  flush();
  const loaded = stateStore.readState({});
  assert.equal(stateStore.writeState(loaded, SAVE).migration, true);
  const converted = economyRows(flush());
  const upserts = Object.entries(converted).filter(([key, json]) => old[key] !== json);
  const deletes = Object.keys(old).filter(key => !(key in converted));
  return { old, converted, ops: [...upserts.map(([key, json]) => ({ key, json })), ...deletes.map(key => ({ key }))] };
}

function applyPrefix(old, ops) {
  const rows = { ...old };
  for (const op of ops) {
    if (op.json === undefined) delete rows[op.key];
    else rows[op.key] = op.json;
  }
  return rows;
}

function seededOrder(items, seed) {
  const out = [...items];
  let state = seed;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const pick = state % (index + 1);
    [out[index], out[pick]] = [out[pick], out[index]];
  }
  return out;
}

test("every crash point of the conversion loads the old state, the new state, or is refused", t => {
  const { old, converted, ops } = conversionOps();
  assert.ok(ops.length > 700, `conversion changes ${ops.length} rows`);
  // The flush that journals the conversion is one SQLite transaction: its two ends are the only
  // images a restart can see. Everything between is what a torn application would leave.
  assert.deepEqual(loadImage(old).state, expectedState());
  assert.equal(loadImage(old).source, "v2");
  assert.deepEqual(loadImage(converted).state, expectedState());
  assert.equal(loadImage(converted).source, "v2");

  const outcomes = { exact: 0, refused: 0, wrong: [] };
  const stride = Math.max(1, Math.floor(ops.length / 160));
  for (const [label, order] of [["forward", ops], ["reverse", [...ops].reverse()], ["shuffled", seededOrder(ops, 7)]]) {
    const points = new Set([1, ops.length - 1]);
    for (let count = 0; count <= order.length; count += stride) points.add(count);
    for (const count of points) {
      const result = loadImage(applyPrefix(old, order.slice(0, count)));
      // Every outcome is the exact state or a refusal; never the legacy copy or defaults (which a
      // later save would write over the real rows).
      if (result.source === "refused") outcomes.refused += 1;
      else if (result.source === "v2" && isDeepStrictEqual(result.state, expectedState())) outcomes.exact += 1;
      else outcomes.wrong.push(`${label}@${count}:${result.source}:${result.reason}`);
    }
  }
  t.diagnostic(`crash points: ${outcomes.exact} loaded exactly, ${outcomes.refused} refused, ${outcomes.wrong.length} wrong; ${ops.length} row changes`);
  assert.deepEqual(outcomes.wrong, [], "a torn conversion must never load as a state that lost data");
  assert.ok(outcomes.exact > 0);
});

function spyLog() {
  const lines = { info: [], warn: [], error: [] };
  return { lines, info: message => lines.info.push(message), warn: message => lines.warn.push(message),
    error: message => lines.error.push(message) };
}

function newStorage(log) {
  return createSplitStorage({ database, tableName: "npcRuntimeState",
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState, log });
}

test("the conversion is logged once, one line per row group, and not again on the next boot", () => {
  clearEconomy();
  installRows(database, oldImage());
  flush();
  const firstBoot = spyLog();
  const first = newStorage(firstBoot);
  const loaded = first.readSnapshot("/livingEconomy");
  assert.equal(loaded.source, "v2");
  assert.equal(first.writeState(loaded.state, SAVE, "/livingEconomy").success, true);
  const groups = firstBoot.lines.info.map(line => /Row split \(layout \d+\): ([\w.]+):/.exec(line)?.[1]);
  assert.deepEqual(groups.sort(), ["careerCoverage", "factionMarkets.tradeWars.campaigns", "industryT1AccessGrants",
    "meta", "miningDemandWatch", "miningDemands", "procurement", "refineEarmarks", "reprocessingRuns", "stockInputWatch"]);
  const demands = firstBoot.lines.info.find(line => line.includes(" miningDemands:") || line.includes(": miningDemands:"));
  assert.match(demands, /\d+ bytes in the older rows -> 218 row\(s\), \d+ bytes; conversion save took \d+ ms\./);
  assert.deepEqual(firstBoot.lines.warn, []);
  flush();

  // The next boot: a new storage over the converted rows, a load and an ordinary save.
  const nextBoot = spyLog();
  const second = newStorage(nextBoot);
  const reloaded = second.readSnapshot("/livingEconomy");
  assert.equal(reloaded.source, "v2");
  assert.equal(second.writeState(reloaded.state, SAVE, "/livingEconomy").success, true);
  assert.deepEqual(nextBoot.lines.info, []);
  assert.deepEqual(nextBoot.lines.warn, []);
});

test("an older build (schema 2 only) refuses the converted save instead of loading it short", () => {
  const { converted } = conversionOps();
  assert.equal(JSON.parse(converted["livingEconomyStorageV2"]).storageSchemaVersion, 5); // 5 since b29 L11 (event ring chunk rows)
  // The older build, as far as loading goes: the same engine at schema 2 with only the collections it knew.
  const { createSplitStorage: engine } = require("../src/gameStore/splitStorage");
  const { COLLECTION_SPECS, V2_PATHS } = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
  const olderBuild = engine({
    database: fakeDatabase(converted), tableName: "npcRuntimeState", label: "Living Economy",
    errorNamespace: "LIVING_ECONOMY_STORAGE", batchTokenPrefix: "LEV2", storageSchemaVersion: 2, rowKeySeparator: SEP,
    paths: V2_PATHS, collectionSpecs: COLLECTION_SPECS.filter(spec => spec.idField), flatRows: [],
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
    buildMeta: stateStore._testing.buildMeta, deltaFastPath: true,
  });
  const result = olderBuild.readSnapshot("/livingEconomy");
  // The engine stands in for the older build, so it answers as a build WITH the b29 newer-build guard
  // (refused, torn); the real older engine answered "manifest incomplete" and fell back to the legacy copy.
  assert.equal(result.source, "refused");
  assert.match(String(result.reason), /newer build/);
});

test("a manifest that got ahead of its meta row loads from the older rows and converts again", () => {
  const { old, converted } = conversionOps();
  const torn = { ...old, livingEconomyStorageV2: converted["livingEconomyStorageV2"] };
  const refusal = spyLog();
  const read = createSplitStorage({ database: fakeDatabase(torn), tableName: "npcRuntimeState",
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
    log: refusal }).readSnapshot("/livingEconomy");
  assert.equal(read.source, "v2", "the older meta row still holds everything: the world boots from it");
  assert.deepEqual(read.state, expectedState());
  assert.equal(refusal.lines.warn.length, 1);
  assert.match(refusal.lines.warn[0], /half-converted save \(new manifest, older meta row\)/);

  // ...and the next save converts again, logging the conversion.
  clearEconomy();
  installRows(database, torn);
  flush();
  const log = spyLog();
  const storage = newStorage(log);
  const loaded = storage.readSnapshot("/livingEconomy");
  const result = storage.writeState(loaded.state, SAVE, "/livingEconomy");
  assert.equal(result.success, true);
  assert.equal(result.migration, true, "the stale meta row forces a full rewrite");
  assert.equal(log.lines.info.length, 10); // 9 layout groups + the new factionMarkets.tradeWars.campaigns collection
  const meta = JSON.parse(flush()["livingEconomyMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} left in meta`);
  assert.deepEqual(stateStore.readState({}), expectedState());
  assert.equal(storage.writeState(loaded.state, SAVE, "/livingEconomy").migration, false);
});

test("shape B (a meta row ahead of its manifest) FAILS CLOSED: nothing loads, nothing is written", () => {
  const { old, converted } = conversionOps();
  clearEconomy();
  const torn = { ...old, livingEconomyMetaV2: converted["livingEconomyMetaV2"] };
  installRows(database, torn);
  const before = flush();
  const log = spyLog();
  const storage = newStorage(log);
  const read = storage.readSnapshot("/livingEconomy");
  assert.equal(read.source, "refused", "not the legacy copy and not defaults");
  assert.equal(read.state, null);
  assert.equal(log.lines.error.length, 1);
  assert.match(log.lines.error[0], /torn between two layouts \(row split revision mismatch\)/);
  assert.match(log.lines.error[0], /restore the game store \(gamestore\.sqlite and its -wal\/-shm\) from the backup/);
  storage.readSnapshot("/livingEconomy");
  assert.equal(log.lines.error.length, 1, "it says so once, not on every tick");
  assert.deepEqual(log.lines.warn, []);

  // The module that owns the economy refuses to start from it...
  assert.throws(() => stateStore.readState({}), { code: "LIVING_ECONOMY_ROW_SPLIT_TORN" });
  // ...a save is refused, whoever holds a state to write...
  for (const writer of [storage, { writeState: (state, options) => stateStore.writeState(state, options) }]) {
    const result = writer.writeState(expectedState(), { fullRewrite: true }, "/livingEconomy");
    assert.equal(result.success, false);
    assert.match(String(result.errorMsg), /ROW_SPLIT_TORN/);
  }
  // ...and a runtime that is ticked does not start and writes nothing.
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  assert.throws(() => runtime.tick({ flights: {} }, Date.now()), /ROW_SPLIT_TORN/);
  assert.deepEqual(flush(), before, "not one row changed");
});

test("the conversion is ONE journal batch: manifest, meta and every new row travel in one outbox operation", (t) => {
  const { old, converted } = conversionOps();
  clearEconomy();
  installRows(database, old);
  flush();
  const operations = [];
  // b22 A2: legacy journal INSERT or direct-lane submit, whichever carries the flush.
  tapJournal(t, (table, upserts, deletes) => {
    operations.push({ table, upserts: upserts.map(([key]) => key), deletes: [...deletes] });
  });
  try {
    const loaded = stateStore.readState({});
    assert.equal(stateStore.writeState(loaded, SAVE).migration, true);
    assert.equal(operations.length, 0, "the save itself journals nothing: rows are in the cache until the flush");
    assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  } finally {
    // the tap is removed by the test context
  }
  assert.equal(operations.length, 1, `one flush, one journal batch (got ${operations.length})`);
  const [operation] = operations;
  assert.equal(operation.table, "npcRuntimeState");
  const convertedRows = economyRows(converted);
  const expectedUpserts = Object.keys(convertedRows).filter(key => old[key] !== convertedRows[key]);
  const expectedDeletes = Object.keys(old).filter(key => !(key in convertedRows));
  assert.ok(operation.upserts.includes("livingEconomyStorageV2"));
  assert.ok(operation.upserts.includes("livingEconomyMetaV2"));
  assert.deepEqual([...operation.upserts].sort(), expectedUpserts.sort(), "every new row is in that one operation");
  assert.deepEqual([...operation.deletes].sort(), expectedDeletes.sort());
});

// b29 asm #1 (MJW:473): a save that fails its own check after the write is rolled back - here on the
// Living Economy store, whose event ring chunk rows are a collection and its header a flat row, both
// written through the journaled helpers. A header write the store reports done but never holds makes
// the header check refuse the save as torn. (The header, not a chunk row: the chunk collection is read
// back through its own row index, which keeps the value a reported-done write gave it.) The save is a
// full rewrite: on this store's delta fast path a delta trusts its per-row write results and is not
// re-read, so only full rewrites and migrations can fail the check after the write.
test("an economy save refused after its write is rolled back on disk, and the next save lands its event", () => {
  clearEconomy();
  const state = playedState();
  const event = n => ({ eventID: `LEE-${String(n).padStart(8, "0")}`, kind: "job_delivered", jobID: `LEJ-${n}`, occurredAtMs: 1_000 + n });
  state.events = [event(1), event(2)];
  assert.equal(newStorage(null).writeState(state, { fullRewrite: true }, "/livingEconomy").success, true);
  const before = economyRows(flush());
  let dropped = false;
  const lines = [];
  const storage = createSplitStorage({ tableName: "npcRuntimeState", normalizeState: stateStore._testing.normalizeState,
    buildDefaultState: stateStore.buildDefaultState, log: { warn: line => lines.push(String(line)), info() {}, error() {} },
    database: { ...database, write(table, rowPath, value, options) {
      if (!dropped && rowPath === "/livingEconomyEventsV2") { dropped = true; return { success: true }; }
      return database.write(table, rowPath, value, options);
    } } });
  state.events = [...state.events, event(3)];
  const failed = storage.writeState(state, { ...SAVE, fullRewrite: true }, "/livingEconomy");
  assert.equal(failed.success, false);
  assert.equal(failed.errorMsg, "LIVING_ECONOMY_STORAGE_SNAPSHOT_INVALID");
  assert.match(failed.error.message, /event ring chunk rows do not match their header/);
  assert.equal(failed.rolledBack, true);
  assert.ok(dropped, "the header went through the split writer");
  assert.ok(lines.some(line => line.includes("rolled back")), lines.join("\n"));
  // The industry-history checkpoint also holds the table's flush until a save lands whole, so the disk
  // keeps the previous save either way; the next save (as a full rewrite) lands and releases it.
  assert.equal(stateStore.flushDurably().reason, "INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE");
  assert.deepEqual(economyRows(diskRows(sqlite.getDatabasePath())), before, "on disk: the previous save, row for row");
  const retried = storage.writeState(state, SAVE, "/livingEconomy");
  assert.equal(retried.success, true);
  flush();
  assert.deepEqual(newStorage(null).readSnapshot("/livingEconomy").state.events.map(e => e.eventID),
    ["LEE-00000001", "LEE-00000002", "LEE-00000003"]);
});

// IND-S3 (1.0.1): history rows that cannot be written must not stop the economy save.
test("a history row that cannot be written does not hold the economy save; the next save restores it", () => {
  clearEconomy();
  const state = playedState();
  assert.equal(newStorage(null).writeState(state, { fullRewrite: true }, "/livingEconomy").success, true);
  flush();
  let broken = true;
  const lines = [];
  const storage = createSplitStorage({ tableName: "npcRuntimeState", normalizeState: stateStore._testing.normalizeState,
    buildDefaultState: stateStore.buildDefaultState, log: { warn: line => lines.push(String(line)), info() {}, error() {} },
    database: { ...database, write(table, rowPath, value, options) {
      if (broken && String(rowPath).startsWith("/livingEconomyIndustryDailyV1:")) return { success: false, errorMsg: "TEST_HISTORY_ROW_REFUSED" };
      return database.write(table, rowPath, value, options);
    } } });
  const totalID = "1:500001:34:manufacturing";
  state.industryDailyTotals = { [totalID]: { totalID, factionID: 500001, typeID: 34, activity: "manufacturing", onlineDay: 1,
    jobs: 1, units: 7, successes: 0, failures: 0, copies: 0, copyRuns: 0 } };
  state.jobs["LEJ-4"] = job(4);
  const saved = storage.writeState(state, { ...SAVE, fullRewrite: true }, "/livingEconomy");
  assert.equal(saved.success, true, "the economy save lands");
  assert.equal(stateStore.flushDurably().success, true, "the table flush is not held");
  assert.ok(lines.filter(line => line.includes("INDUSTRY_HISTORY_WRITE_DEFERRED")).length === 1, lines.join("\n"));
  flush();
  assert.ok(newStorage(null).readSnapshot("/livingEconomy").state.jobs["LEJ-4"], "the new job is on disk");
  broken = false;
  assert.equal(storage.writeState(state, SAVE, "/livingEconomy").success, true);
  flush();
  assert.ok(newStorage(null).readSnapshot("/livingEconomy").state.industryDailyTotals[totalID], "history restored on disk");
});
