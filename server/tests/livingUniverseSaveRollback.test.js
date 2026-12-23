"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 asm #1 (MJW:473): a Living Universe save that failed its own check after the write left its rows
// and its complete manifest in the store; the store read as torn and refused every later save and the
// next start. Against the real store and the rows on disk:
//   * a save refused after its write is rolled back - on disk the previous save, row for row - and the
//     change it carried lands with the next good save;
//   * a crash in the middle of the rollback leaves the disk at the previous save, still loadable: the
//     failed write and its rollback run in one synchronous call, and gameStore flushes only from a timer,
//     so no half of either reaches the disk.
// The refusal is injected as a cold-row write the store reports done but never holds (the check then
// finds the actor's main row naming a cold revision that is not there: torn).

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const { SEP, diskRows, fakeDatabase } = require("./helpers/rowImage");

const TABLE = "npcRuntimeState", ROOT = "/livingUniverse";
const COLD = "/livingUniverseActorsColdV1/living_actor_11";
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
function seeded() {
  clear();
  const actors = [1, 2, 3].map(n => world.actor(`living_actor_1${n}`, { flightID: "flight_0001", currentSystemID: 30000142 }));
  const state = world.buildUniverseState({ actors, flights: [world.flight("flight_0001", actors, { currentSystemID: 30000142 })] });
  state.updatedAtMs = 10_000;
  assert.equal(universeState.writeState(state, { fullRewrite: true }).success, true);
  return { state, before: flush() };
}
// gameStore, except that the cold row of living_actor_11 is reported written and not stored once, and
// (crashAt) the n-th write after the save's complete manifest - a rollback write - throws.
function injected({ crashAt = 0 } = {}) {
  let dropped = false, armed = false, afterManifest = 0;
  const warns = [];
  const db = { ...database,
    write(table, rowPath, value, options) {
      if (!dropped && rowPath === COLD) { dropped = true; return { success: true }; }
      if (armed && ++afterManifest === crashAt) throw new Error("process died during the rollback");
      const result = database.write(table, rowPath, value, options);
      if (dropped && rowPath === "/livingUniverseStorageV2" && value && value.status === "complete") armed = true;
      return result;
    } };
  const storage = universeState._testing.createStorage(db, { info() {}, warn: line => warns.push(String(line)), error() {} });
  return { storage, warns };
}
const changePilot = state => {
  state.updatedAtMs += 1000;
  state.actors.living_actor_11.pilotSkills = { ...(state.actors.living_actor_11.pilotSkills || {}), gunnery: 5 };
};

test("a save refused after its write is rolled back on disk, and its change lands with the next save", () => {
  const { state, before } = seeded();
  changePilot(state);
  const { storage, warns } = injected();
  const failed = storage.writeState(state, { fullRewrite: false, metaDirty: true, dirtyActorIDs: ["living_actor_11"] }, ROOT);
  assert.equal(failed.success, false);
  assert.equal(failed.errorMsg, "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID");
  assert.match(failed.error.message, /actors\.living_actor_11 cold row missing or out of step/);
  assert.equal(failed.error.torn, true);
  assert.equal(failed.rolledBack, true);
  assert.ok(warns.some(line => /rolled back \(\d+ row\(s\)\) and the previous save stands/.test(line)), warns.join("\n"));
  assert.deepEqual(flush(), before, "on disk: the previous save, row for row");
  assert.equal(universeState.readState().actors.living_actor_11.pilotSkills?.gunnery, undefined);

  // The caller kept its pending row (see livingUniversePersistFailure.test.js) and saves it again.
  const next = universeState.writeState(state, { fullRewrite: false, metaDirty: true, dirtyActorIDs: ["living_actor_11"] });
  assert.equal(next.success, true, next.errorMsg);
  flush();
  assert.equal(universeState.readState().actors.living_actor_11.pilotSkills.gunnery, 5, "the change is on disk");
});

test("a crash in the middle of the rollback leaves the disk at the previous save, and it loads", () => {
  const { state, before } = seeded();
  changePilot(state);
  const { storage, warns } = injected({ crashAt: 2 });
  // Since LU 1.0.1 (PF1) a throwing rollback is caught: the save reports "not rolled back".
  const failed = storage.writeState(state,
    { fullRewrite: false, metaDirty: true, dirtyActorIDs: ["living_actor_11"] }, ROOT);
  assert.equal(failed.success, false);
  assert.equal(failed.rolledBack, false, "half a rollback is not a rollback");
  assert.ok(warns.some(line => /Rolling back a failed save threw: process died during the rollback/.test(line)), warns.join("\n"));
  // What a restart finds is the disk: nothing of the failed save or of the half rollback was flushed.
  const disk = only(diskRows(sqlite.getDatabasePath()));
  assert.deepEqual(disk, before);
  const loaded = universeState._testing.createStorage(fakeDatabase(disk), null).readSnapshot(ROOT);
  assert.equal(loaded.source, "v2");
  assert.equal(loaded.state.actors.living_actor_11.pilotSkills?.gunnery, undefined);
  clear();     // the in-memory table holds the half rollback; the restart in this test is the disk image
});
