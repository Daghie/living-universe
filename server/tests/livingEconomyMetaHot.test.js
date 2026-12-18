"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 L11 step 2b: the Living Economy meta row (24 KB at 5,000 pilots) was rewritten by ~74 saves a
// minute because the save clock, the counters or the metrics moved. The clock, counters and cursors are
// a small hot row now (livingEconomyMetaHotV1); metrics, industryHistory, factionMarkets and the
// station-trading maps a row each; the meta row is written when a colder key changes.
//   * a save that moved only hot keys writes the hot row, not the meta row (the counter-only case in
//     livingRowSplitEconomy.test.js asserts the same against the played-world fixture);
//   * a save from before (hot keys in meta, no hot row) loads, and its next save moves them out;
//   * a meta row stamped for the hot row, without the hot row, is refused as torn (its counters
//     would otherwise read as defaults and the event IDs would restart);
//   * the manifest's snapshot stamp still follows the state's clock on a full rewrite.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const economyStorage = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, diskRows, changedBytes, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const ECONOMY = "livingEconomy";
const META = "livingEconomyMetaV2", HOT = "livingEconomyMetaHotV1", MANIFEST = "livingEconomyStorageV2";
const METRICS = "livingEconomyMetricsV1";
const SPLIT_ROWS = {
  [HOT]: ["updatedAtMs", "lastPulseAtMs", "nextEventNumber", "nextJobNumber"],
  [METRICS]: ["metrics"],
  livingEconomyIndustryHistoryV1: ["industryHistory"],
  livingEconomyFactionMarketsV1: ["factionMarkets"],
  livingEconomyStationTradingV1: ["stationTradingValuations"],
};
const HOT_KEYS = Object.values(SPLIT_ROWS).flat();
const SAVE = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };
const expected = state => ({ stationTrades: {}, ...stateStore._testing.normalizeState(state) });

function playedState() {
  const state = world.buildEconomyState({ ...fixtures.economyOverlay() });
  state.updatedAtMs = 50_000;
  state.lastPulseAtMs = 49_000;
  state.factionMarkets = { revision: 3, stations: { 60003760: { lastRestockAtMs: 1 } } };
  state.stationTradingValuations = { 34: { iskPerUnit: 5 } };
  state.industryHistory = state.industryHistory || { revision: 1, onlineMs: 1000 };
  return state;
}
function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return diskRows(sqlite.getDatabasePath());
}
const economyRows = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(ECONOMY)));
function clearEconomy() {
  stateStore.removeState();
  for (const key of Object.keys(economyRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  flush();
}
function loadImage(rows) {
  const storage = economyStorage.createSplitStorage({
    database: fakeDatabase(rows), tableName: TABLE, log: { warn() {}, info() {}, error() {} },
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
  });
  return storage.readSnapshot("/livingEconomy");
}

test("saves that move only the clock, the counters and the metrics never rewrite the meta row", t => {
  clearEconomy();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  let before = flush();
  const metaBytes = Buffer.byteLength(before[META]);
  for (let step = 0; step < 10; step += 1) {
    state.updatedAtMs += 2000;
    state.lastPulseAtMs = state.updatedAtMs;
    state.nextEventNumber += 1;
    state.metrics.jobsCreated = (state.metrics.jobsCreated || 0) + 1;
    state.metrics.unitsDelivered = (state.metrics.unitsDelivered || 0) + 7;
    assert.equal(stateStore.writeState(state, SAVE).success, true);
    const after = flush();
    const written = changedBytes(before, after, ECONOMY);
    assert.deepEqual(written.keys.sort(), [HOT, METRICS, MANIFEST].sort(), `step ${step}`);
    before = after;
  }
  for (const [row, keys] of Object.entries(SPLIT_ROWS)) {
    const stored = JSON.parse(before[row]);
    for (const key of keys) assert.ok(key in stored, `${key} is in ${row}`);
  }
  const meta = JSON.parse(before[META]);
  for (const key of HOT_KEYS) assert.equal(key in meta, false, `${key} left the meta row`);
  t.diagnostic(`meta row ${metaBytes} bytes, not rewritten; hot row ${Buffer.byteLength(before[HOT])} bytes a save`);
  assert.deepEqual(stateStore.readState({}), expected(state));
  assert.deepEqual(loadImage(economyRows(before)).state, expected(state));
  assert.equal(JSON.parse(before[MANIFEST]).snapshotUpdatedAtMs, state.updatedAtMs);
});

test("a cold key change still writes the meta row, and a full rewrite stamps the manifest with the state's clock", () => {
  clearEconomy();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const first = flush();
  assert.equal(JSON.parse(first[MANIFEST]).snapshotUpdatedAtMs, 50_000);
  state.localPricingPolicy = { revision: 7 };
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  assert.ok(changedBytes(first, flush(), ECONOMY).keys.includes(META));
  assert.deepEqual(stateStore.readState({}), expected(state));
});

// A save from before the hot row (b29 step 2a and older): the hot keys are in meta, no hot row.
function withoutHotRow(rows) {
  const out = { ...rows };
  const meta = JSON.parse(out[META]);
  delete meta.metaHotLayout;
  for (const row of Object.keys(SPLIT_ROWS)) {
    const stored = JSON.parse(out[row]);
    for (const [key, value] of Object.entries(stored)) if (key !== "storageSchemaVersion") meta[key] = value;
    delete out[row];
  }
  out[META] = JSON.stringify(meta);
  return out;
}

test("a save from before the hot row loads from its meta row, and its next save moves the keys out", () => {
  clearEconomy();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const old = withoutHotRow(economyRows(flush()));
  assert.deepEqual(loadImage(old).state, expected(state));
  clearEconomy();
  installRows(database, old);
  flush();
  const loaded = stateStore.readState({});
  assert.deepEqual(loaded, expected(state));
  loaded.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(loaded, SAVE).success, true);
  const converted = economyRows(flush());
  for (const row of Object.keys(SPLIT_ROWS)) assert.ok(row in converted, row);
  for (const key of HOT_KEYS) assert.equal(key in JSON.parse(converted[META]), false, key);
  assert.deepEqual(stateStore.readState({}), expected(loaded));
  assert.deepEqual(loadImage(converted).state, expected(loaded));
});

test("a meta row stamped for the split rows, without one of them, is refused as torn", () => {
  clearEconomy();
  const state = playedState();
  state.nextEventNumber = 777;
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = economyRows(flush());
  assert.equal(loadImage(rows).state.nextEventNumber, 777);
  for (const row of Object.keys(SPLIT_ROWS)) {
    const torn = { ...rows };
    delete torn[row];
    const result = loadImage(torn);
    assert.equal(result.source, "refused", row);
    assert.equal(result.torn, true, row);
    assert.match(String(result.reason), /row missing/, row);
  }
});
