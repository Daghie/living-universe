"use strict";
require("./helpers/testEnv")({ livingUniverse: true, livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");

// perf-minerows (1 Nov 2026): the split mining rows (gameStore/rowSubsplit.js) cannot be read by a build
// from before them -- it would see empty belts and refill them. A table of plain rows has no version a
// build checks, so the world carries the stamp where builds DO check: the storage schema of the Living
// Universe and Living Economy snapshots, 3 -> 4 (the rows themselves are unchanged). A build that knows
// only 3 refuses a 4 ("manifest incomplete") and does not start on the world; a world stamped 3 (bundle 17)
// loads as it is and its first save restamps it 4.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const { createSplitStorage } = require("../src/gameStore/splitStorage");
const economyState = require("../src/space/npc/ambientTraffic/livingEconomyState");
const economyStorage = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, diskRows, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const expectedEconomy = state => ({ stationTrades: {}, ...economyState._testing.normalizeState(state) });
const SAVE_ECONOMY = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };

function flush(durably) {
  assert.equal(durably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return diskRows(sqlite.getDatabasePath());
}
const only = (rows, prefix) => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(prefix)));

// The same rows, the way a bundle 17 build stamped them.
function stampedAs(rows, version) {
  return Object.fromEntries(Object.entries(rows).map(([key, json]) => {
    const value = JSON.parse(json);
    if (value && typeof value === "object" && "storageSchemaVersion" in value) value.storageSchemaVersion = version;
    return [key, JSON.stringify(value)];
  }));
}

function clear(prefix, remove) {
  remove();
  for (const key of Object.keys(only(diskRows(sqlite.getDatabasePath()), prefix))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  assert.equal(database.flushTableSync(TABLE).success, true);
}

// b29 L11: the economy is stamped 5 now (the event ring is chunk rows); a 5 is a world with the split
// mining rows too, so the guard holds: a build that knows only 3 refuses it, a world stamped 3 restamps.
test("the Living Economy snapshot is stamped 5 (>= 4); a build that knows only 3 refuses it; a world stamped 3 loads and restamps", () => {
  clear("livingEconomy", () => economyState.removeState());
  const state = world.buildEconomyState({ jobs: [], ...fixtures.economyOverlay() });
  assert.equal(economyState.writeState(state, { fullRewrite: true }).success, true);
  const rows = only(flush(() => economyState.flushDurably()), "livingEconomy");
  assert.equal(JSON.parse(rows["livingEconomyStorageV2"]).storageSchemaVersion, 5);
  assert.equal(economyStorage.STORAGE_SCHEMA_VERSION, 5);

  // the build before this change: the same engine at 3, which knew [2] as its older layout
  const olderBuild = createSplitStorage({
    database: fakeDatabase(rows), tableName: TABLE, label: "Living Economy",
    errorNamespace: "LIVING_ECONOMY_STORAGE", batchTokenPrefix: "LEV2", storageSchemaVersion: 3,
    legacyStorageSchemaVersions: [2], rowKeySeparator: SEP, paths: economyStorage.V2_PATHS,
    collectionSpecs: economyStorage.COLLECTION_SPECS.filter(spec => spec.idField), flatRows: [],
    normalizeState: economyState._testing.normalizeState, buildDefaultState: economyState.buildDefaultState,
    buildMeta: economyState._testing.buildMeta, deltaFastPath: true,
  });
  const refused = olderBuild.readSnapshot("/livingEconomy");
  // The engine stands in for the older build, so it answers as a build WITH the b29 newer-build guard
  // (refused, torn); the real older engine answered "manifest incomplete" and fell back to the legacy copy.
  assert.equal(refused.source, "refused");
  assert.match(String(refused.reason), /newer build/);

  // a world as bundle 17 left it
  clear("livingEconomy", () => economyState.removeState());
  installRows(database, stampedAs(rows, 3));
  assert.equal(database.flushTableSync(TABLE).success, true);
  const loaded = economyState.readState({});
  assert.equal(economyState.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, expectedEconomy(state));
  assert.equal(economyState.writeState(loaded, SAVE_ECONOMY).success, true);
  const restamped = only(flush(() => economyState.flushDurably()), "livingEconomy");
  assert.equal(JSON.parse(restamped["livingEconomyStorageV2"]).storageSchemaVersion, 5);
  assert.deepEqual(economyState.readState({}), expectedEconomy(state));
});

test("the Living Universe snapshot is stamped 4; a build that knows only 3 refuses it; a world stamped 3 loads and restamps", () => {
  clear("livingUniverse", () => universeState.removeState());
  const actors = [1, 2].map(n => world.actor(`living_actor_000${n}`));
  const state = world.buildUniverseState({ actors, ...fixtures.universeOverlay(), ...fixtures.roamingOverlay() });
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const rows = only(flush(() => universeState.flushDurably()), "livingUniverse");
  // 5 since b29 L11 step 2c (cold actor/flight rows), 6 since lever A (actor system mirror); still >= the
  // perf-minerows stamp 4.
  assert.equal(JSON.parse(rows["livingUniverseStorageV2"]).storageSchemaVersion, 6);
  assert.equal(universeState.STORAGE_SCHEMA_VERSION, 6);

  const olderBuild = createSplitStorage({
    database: fakeDatabase(rows), tableName: TABLE, label: "Living Universe",
    errorNamespace: "LIVING_UNIVERSE_STORAGE", batchTokenPrefix: "LUV2", storageSchemaVersion: 3,
    legacyStorageSchemaVersions: [2], rowKeySeparator: SEP, paths: universeState._testing.V2_PATHS,
    collectionSpecs: universeState._testing.COLLECTION_SPECS.filter(spec => spec.idField), flatRows: [],
    normalizeState: universeState._testing.normalizeState, buildDefaultState: universeState.buildDefaultState,
    buildMeta: universeState._testing.buildMetaV2, deltaFastPath: false,
  });
  const refused = olderBuild.readSnapshot("/livingUniverse");
  // The engine stands in for the older build, so it answers as a build WITH the b29 newer-build guard
  // (refused, torn); the real older engine answered "manifest incomplete" and fell back to the legacy copy.
  assert.equal(refused.source, "refused");
  assert.match(String(refused.reason), /newer build/);

  clear("livingUniverse", () => universeState.removeState());
  installRows(database, stampedAs(rows, 3));
  assert.equal(database.flushTableSync(TABLE).success, true);
  const loaded = universeState.readState();
  assert.equal(universeState.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, universeState._testing.normalizeState(state));
  assert.equal(universeState.writeState(loaded, { fullRewrite: false, metaDirty: true, dirtyActorIDs: [], dirtyFlightIDs: [] }).success, true);
  const restamped = only(flush(() => universeState.flushDurably()), "livingUniverse");
  assert.equal(JSON.parse(restamped["livingUniverseStorageV2"]).storageSchemaVersion, 6);
  assert.deepEqual(universeState.readState(), universeState._testing.normalizeState(state));
});
