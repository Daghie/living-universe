"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");

// The population-sized round trip of the Living Universe row split, in a file of its own: it writes
// 5,000 pilot rows into a scratch store, and the rest of the row-split cases are happier (the native
// SQLite layer under a node:test child is, anyway) when they do not share a process with that.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { diskRows } = require("./helpers/rowImage");

test.after(() => {
  database.flushTableSync("npcRuntimeState");
  database._closeSqliteForTests();
});

const MOVED = ["corporateTerritories", "populationCoverage", "miningKitMigration", "familyAllocation",
  "populationMigration", "shipLossLog", "curseMiningSites", "pirateMiningSupply", "pirateHomeDeposits"];

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  return diskRows(sqlite.getDatabasePath());
}

function expectedState(state) {
  return stateStore._testing.normalizeState(state);
}

test("round trip: 5,000 actors, 31 corporations, 67 roaming groups, 375 mining slots load back identical", () => {
  const actors = Array.from({ length: 5000 }, (_, index) =>
    world.actor(`living_actor_${String(index + 1).padStart(4, "0")}`, { tripsCompleted: index % 9 }));
  const flights = [];
  for (let index = 0; index < 500; index += 1) {
    flights.push(world.flight(`living_flight_${String(index + 1).padStart(4, "0")}`, actors.slice(index * 10, index * 10 + 10)));
  }
  const state = world.buildUniverseState({ actors, flights, ...fixtures.universeOverlay(), ...fixtures.roamingOverlay() });
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const loaded = stateStore.readState();
  assert.equal(stateStore.getPersistenceStatus().source, "v2");
  assert.ok(isDeepStrictEqual(loaded, expectedState(state)), "the loaded state differs from the saved one");
  assert.equal(Object.keys(loaded.actors).length, 5000);
  assert.equal(loaded.corporateTerritories.corporations.length, 31);
  assert.equal(Object.keys(loaded.roamingConflict.groups).length, 67);
  assert.equal(Object.keys(loaded.curseMiningSites.slots).length, 375);
  const meta = JSON.parse(flush()["livingUniverseMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} is still in the meta row`);
});
