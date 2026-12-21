"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b101 PF1 + PL-02: a population save that throws after its "building" manifest must not leave that
// manifest in the store cache (the flush commits it, a stop keeps it), and a start that finds a
// "building" manifest with rows behind it must refuse -- never load defaults or the legacy blob over them.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, diskRows, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const MANIFEST_KEY = "livingUniverseStorageV2";
const ROOT = universeState.ROOT_PATH;
const only = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith("livingUniverse")));
function flush() {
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
function stateWith(n, trips = 0) {
  const actors = Array.from({ length: n }, (_, i) => world.actor(`living_actor_000${i + 1}`, { tripsCompleted: trips }));
  return world.buildUniverseState({ actors, ...fixtures.universeOverlay() });
}
function savedGoodWorld() {
  clear();
  assert.equal(universeState.writeState(stateWith(2), { fullRewrite: true }).success, true);
  return flush();
}

test("row a: a save that throws mid-write leaves the previous manifest in the cache, not 'building'", () => {
  const good = savedGoodWorld();
  const before = JSON.parse(good[MANIFEST_KEY]);
  assert.equal(before.status, "complete");
  const realWrite = database.write;
  let calls = 0;
  database.write = function patched(...args) {
    calls += 1;
    if (calls === 4) throw new Error("lease lapsed between two rows");
    return realWrite.apply(this, args);
  };
  let result;
  try { result = universeState.writeState(stateWith(3), { fullRewrite: true }); } finally { database.write = realWrite; }
  assert.equal(result.success, false, "the save failed");
  assert.ok(calls >= 4, "the throw landed after the building manifest write");
  const after = flush();
  const manifest = JSON.parse(after[MANIFEST_KEY]);
  assert.equal(manifest.status, "complete", "the flush must not commit a 'building' manifest");
  assert.equal(manifest.generation, before.generation, "the previous save stands");
  assert.deepEqual(after, good, "every population row is the previous good one");
  assert.equal(universeState.readState().actors ? Object.keys(universeState.readState().actors).length : 2, 2);
});

test("row b: 'building' manifest + rows on disk refuses the start, and a later save attempt writes nothing", () => {
  const good = savedGoodWorld();
  const cut = { ...JSON.parse(good[MANIFEST_KEY]), status: "building" };
  installRows(database, { ...good, [MANIFEST_KEY]: JSON.stringify(cut) });
  const before = flush();
  assert.equal(JSON.parse(before[MANIFEST_KEY]).status, "building");
  assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
  assert.equal(universeState.getPersistenceStatus().source, "refused");
  const write = universeState.writeState(stateWith(1), { fullRewrite: true });
  assert.equal(write.success, false, "a default world must not be saved over the real rows");
  assert.deepEqual(flush(), before, "not one population row changed");
});

test("row c: the same with a legacy root blob present never loads the blob over the rows", () => {
  const good = savedGoodWorld();
  const cut = { ...JSON.parse(good[MANIFEST_KEY]), status: "building" };
  // The blob first: writing the root group replaces its siblings in this store, rows are laid over it.
  clear();
  assert.equal(database.write(TABLE, ROOT, { ...stateWith(1), updatedAtMs: 1 }, { force: true }).success, true);
  installRows(database, { ...good, [MANIFEST_KEY]: JSON.stringify(cut) });
  const before = flush();
  assert.ok(before[MANIFEST_KEY] && Object.keys(before).length > 3, "rows are on disk");
  assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
  assert.equal(universeState.writeState(stateWith(1), { fullRewrite: true }).success, false);
  assert.deepEqual(flush(), before, "rows and blob untouched");
  database.remove(TABLE, ROOT);
});

test("row d: a fresh install (no manifest, no rows) still builds the default world", () => {
  clear();
  assert.doesNotThrow(() => universeState.readState());
  assert.equal(universeState.getPersistenceStatus().source, "default");
});

test("row e: a process that loaded fine heals a 'building' manifest + rows with its next full rewrite", () => {
  const good = savedGoodWorld();
  universeState.readState(); // clean load: this process did not refuse
  installRows(database, { ...good, [MANIFEST_KEY]: JSON.stringify({ ...JSON.parse(good[MANIFEST_KEY]), status: "building" }) });
  assert.equal(JSON.parse(flush()[MANIFEST_KEY]).status, "building");
  const write = universeState.writeState(stateWith(2), { fullRewrite: true });
  assert.equal(write.success, true, `heal write refused: ${write.errorMsg}`);
  assert.equal(JSON.parse(flush()[MANIFEST_KEY]).status, "complete");
});

test("row f: a 'building' manifest WITHOUT rows (first save cut off) is a fresh install, not refused", () => {
  clear();
  installRows(database, { [MANIFEST_KEY]: JSON.stringify({ storageSchemaVersion: 6, status: "building", generation: 1, snapshotUpdatedAtMs: 1 }) });
  flush();
  assert.doesNotThrow(() => universeState.readState());
  assert.equal(universeState.getPersistenceStatus().source, "default");
});

test("row g: a throw AND failed row restores never leave a 'complete' manifest over mixed rows (F2)", () => {
  const good = savedGoodWorld();
  universeState.readState();
  const realWrite = database.write;
  let calls = 0, phase = "save";
  database.write = function patched(table, p, ...rest) {
    calls += 1;
    if (phase === "save" && calls === 4) { phase = "rollback"; throw new Error("one-shot row failure"); }
    if (phase === "rollback" && table === TABLE && p !== "/" + MANIFEST_KEY) return { success: false, errorMsg: "WRITE_ERROR" };
    return realWrite.call(this, table, p, ...rest);
  };
  let result;
  try { result = universeState.writeState(stateWith(2, 9), { fullRewrite: true }); } finally { database.write = realWrite; }
  assert.equal(result.success, false);
  assert.equal(result.rolledBack, false, "the partial rollback is reported as not rolled back");
  const after = flush();
  const changed = Object.keys(after).filter(k => after[k] !== good[k]);
  assert.ok(changed.length > 0, "the rows really are mixed (the fixture bites)");
  assert.equal(JSON.parse(after[MANIFEST_KEY]).status, "building", "the manifest stays non-complete");
  assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
});

test("row h: a lapsed lease (every later write throws) leaves 'building'; the next load refuses loudly", () => {
  savedGoodWorld();
  universeState.readState();
  const realWrite = database.write;
  let calls = 0;
  database.write = function patched(...args) {
    calls += 1;
    if (calls >= 3) throw new Error("persistence owner lease expired");
    return realWrite.apply(this, args);
  };
  let result;
  try { result = universeState.writeState(stateWith(3), { fullRewrite: true }); } finally { database.write = realWrite; }
  assert.equal(result.rolledBack, false);
  assert.equal(JSON.parse(flush()[MANIFEST_KEY]).status, "building");
  assert.throws(() => universeState.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
});
