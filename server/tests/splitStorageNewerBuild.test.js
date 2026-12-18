"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 L11 (R4 point 5), on a second store: a Living Universe save stamped by a NEWER build is refused
// and never written over. Before, it read as "manifest incomplete", the population loaded the legacy
// copy or defaults, and its next save rewrote the newer rows. The economy case is in
// livingEconomyEventChunks.test.js.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, diskRows, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const MANIFEST = "livingUniverseStorageV2";
const only = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith("livingUniverse")));
function flush() {
  assert.equal(universeState.flushDurably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return only(diskRows(sqlite.getDatabasePath()));
}
function clear() {
  universeState.removeState();
  for (const key of Object.keys(only(diskRows(sqlite.getDatabasePath())))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  assert.equal(database.flushTableSync(TABLE).success, true);
}

test("a population save stamped by a newer build is refused and nothing is written over it", () => {
  clear();
  const actors = [1, 2].map(n => world.actor(`living_actor_000${n}`));
  const state = world.buildUniverseState({ actors, ...fixtures.universeOverlay() });
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  const rows = flush();
  const manifest = JSON.parse(rows[MANIFEST]);
  assert.equal(manifest.storageSchemaVersion, universeState.STORAGE_SCHEMA_VERSION);
  clear();
  installRows(database, { ...rows, [MANIFEST]: JSON.stringify({ ...manifest, storageSchemaVersion: manifest.storageSchemaVersion + 1 }) });
  const before = flush();
  assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
  assert.equal(universeState.getPersistenceStatus().source, "refused");
  const write = universeState.writeState(state, { fullRewrite: true });
  assert.equal(write.success, false);
  assert.equal(write.torn, true);
  assert.deepEqual(flush(), before, "not one Living Universe row changed");
});
