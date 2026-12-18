"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { tempDir, abs, WORLD } = require("./helpers/luUpdateP5Fakes");
const { readOldLayout, SEP } = require("./helpers/rowImage");
const { explodeToRows, NPC_ROW_GROUPS } = require("../../tools/lu-monitor/gamestoreRows");
const { ROOT_PATH, buildDefaultState, createStorage } = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const { readSavedPopulationTraits } = require("../../tools/lu-update/savedPopulation");

function worldPath(t) {
  return abs(tempDir(t, "lu-saved-population-"), WORLD);
}

function openWorld(file, rows = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE npcRuntimeState (key TEXT PRIMARY KEY, json TEXT)");
  const write = db.prepare("INSERT INTO npcRuntimeState VALUES (?, ?)");
  for (const [key, value] of Object.entries(rows)) write.run(key, value);
  return db;
}

function restoreWorld(t, rows) {
  const file = worldPath(t);
  openWorld(file, rows).close();
  return file;
}

// Use the actual split writer's layout with a fixture repository, then the
// documented SQLite row encoding. Opening a fixture must not load GameStore.
function splitRows() {
  const state = {
    ...buildDefaultState(), populationRevision: 21, updatedAtMs: 10,
    corporateTerritories: { version: 1 },
    actors: { alpha: { actorID: "alpha", flightID: "wing", currentSystemID: 42, pilotSkills: { piloting: 2 } } },
    flights: { wing: { flightID: "wing", currentSystemID: 42, plannedSystemIDs: [42, 43] } },
  };
  const tree = {};
  function address(path) {
    const [group, item] = path.slice(1).split("/");
    return item ? { parent: tree[group] ??= {}, key: item } : { parent: tree, key: group };
  }
  const repo = {
    read(table, path) {
      const { parent, key } = address(path);
      return Object.hasOwn(parent, key) ? { success: true, data: parent[key] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(table, path, value) {
      const { parent, key } = address(path);
      parent[key] = value;
      return { success: true };
    },
    remove(table, path) {
      const { parent, key } = address(path);
      delete parent[key];
      return { success: true };
    },
  };
  assert.equal(createStorage(repo).writeState(state, { fullRewrite: true }, ROOT_PATH).success, true);
  const rows = explodeToRows(tree, NPC_ROW_GROUPS);
  return Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, JSON.stringify(value)]));
}

function legacy(updatedAtMs = 20) {
  return JSON.stringify({
    schemaVersion: 1, populationRevision: 17, updatedAtMs,
    actors: { alpha: { actorID: "alpha" } }, flights: {}, encounters: {},
  });
}

test("saved population inspection distinguishes first boot from an existing world without population rows", (t) => {
  const file = worldPath(t);
  assert.deepEqual(readSavedPopulationTraits(file), { ok: true, worldExists: false, population: null });
  assert.equal(fs.existsSync(file), false);

  const db = openWorld(file, { livingEconomyStorageV2: '{"status":"complete"}' });
  db.close();
  assert.deepEqual(readSavedPopulationTraits(file), { ok: true, worldExists: true, population: null });
});

test("current sharded population reports actual saved traits and preserves the SQLite copy", (t) => {
  const file = restoreWorld(t, splitRows());
  const before = fs.readFileSync(file);
  assert.deepEqual(readSavedPopulationTraits(file), {
    ok: true, worldExists: true,
    population: {
      source: "split", stateSchemaVersion: 1, populationRevision: 21, territoryVersion: 1,
      snapshotUpdatedAtMs: 10, actorCount: 1, flightCount: 1, storageSchemaVersion: 6,
      rowSplitRevision: 2, generation: 1,
    },
  });
  assert.deepEqual(fs.readFileSync(file), before);
});

test("the real older row-layout fixture reads its territory plan from the saved meta row", (t) => {
  const rows = Object.fromEntries(Object.entries(readOldLayout()).filter(([key]) => key.startsWith("livingUniverse")));
  const result = readSavedPopulationTraits(restoreWorld(t, rows));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.population, {
    source: "split", stateSchemaVersion: 1, populationRevision: 21, territoryVersion: 1,
    snapshotUpdatedAtMs: 1793268952475, actorCount: 2, flightCount: 0, storageSchemaVersion: 2,
    rowSplitRevision: null, generation: 1,
  });
});

test("a modeled legacy population reports its revision even without a territory plan", (t) => {
  const result = readSavedPopulationTraits(restoreWorld(t, { livingUniverse: legacy() }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.population, {
    source: "legacy", stateSchemaVersion: 1, populationRevision: 17, territoryVersion: null,
    snapshotUpdatedAtMs: 20, actorCount: 1, flightCount: 0, storageSchemaVersion: null,
    rowSplitRevision: null, generation: null,
  });
});

test("only a legacy population newer than the complete split snapshot takes precedence", (t) => {
  for (const [legacyTime, expectedSource] of [[9, "split"], [10, "split"], [11, "legacy"]]) {
    const world = restoreWorld(t, { ...splitRows(), livingUniverse: legacy(legacyTime) });
    const result = readSavedPopulationTraits(world);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.population.source, expectedSource);
    assert.equal(result.population.populationRevision, expectedSource === "legacy" ? 17 : 21);
  }
});

test("packed group entries merge with sharded children and a malformed child cannot use an old parent", (t) => {
  const rows = splitRows();
  const child = `livingUniverseActorsV2${SEP}alpha`;
  rows.livingUniverseActorsV2 = '{"alpha":{"actorID":"wrong-id"}}';
  assert.equal(readSavedPopulationTraits(restoreWorld(t, rows)).ok, true);
  rows.livingUniverseActorsV2 = '{"alpha":{"actorID":"alpha"}}';
  rows[child] = "null";
  const result = readSavedPopulationTraits(restoreWorld(t, rows));
  assert.equal(result.code, "POPULATION_STATE_INVALID");
  assert.match(result.message, /actors\.alpha/);
});

test("incomplete or unsupported split rows are refused rather than treated as empty or falling back", (t) => {
  const cases = [
    ["orphan rows", (rows) => { delete rows.livingUniverseStorageV2; }, /manifest incomplete/],
    ["missing territory row", (rows) => { delete rows.livingUniverseTerritoriesV2; }, /territories row missing/],
    ["missing cold row", (rows) => { delete rows[`livingUniverseActorsColdV1${SEP}alpha`]; }, /cold row missing/],
    ["newer storage schema", (rows) => {
      rows.livingUniverseStorageV2 = JSON.stringify({ ...JSON.parse(rows.livingUniverseStorageV2), storageSchemaVersion: 7 });
    }, /newer build/],
    ["invalid saved territory version", (rows) => {
      rows.livingUniverseTerritoriesV2 = '{"corporateTerritories":{"version":"1"}}';
    }, /territory plan/],
  ];
  for (const [name, corrupt, expected] of cases) {
    const rows = { ...splitRows(), livingUniverse: legacy() };
    corrupt(rows);
    const result = readSavedPopulationTraits(restoreWorld(t, rows));
    assert.equal(result.code, "POPULATION_STATE_INVALID", name);
    assert.match(result.message, expected, name);
    assert.equal(result.population, null, name);
  }
});

test("an unknown livingUniverse saved row is refused rather than ignored", (t) => {
  const rows = { ...splitRows(), livingUniverse: legacy(), livingUniverseMysteryV9: '{"x":1}' };
  const result = readSavedPopulationTraits(restoreWorld(t, rows));
  assert.equal(result.code, "POPULATION_STATE_INVALID");
  assert.match(result.message, /Unrecognized saved population row livingUniverseMysteryV9/);
  assert.equal(result.population, null);
});

test("malformed nonempty legacy state and malformed SQLite cannot masquerade as first boot", (t) => {
  const wrongLegacy = JSON.stringify({ ...JSON.parse(legacy()), actors: [] });
  assert.equal(readSavedPopulationTraits(restoreWorld(t, { livingUniverse: wrongLegacy })).code, "POPULATION_STATE_INVALID");
  const file = restoreWorld(t, {});
  fs.writeFileSync(file, "not a database");
  const result = readSavedPopulationTraits(file);
  assert.equal(result.worldExists, true);
  assert.equal(result.code, "WORLD_POPULATION_UNREADABLE");
});

test("a missing main database with surviving sidecars is refused", (t) => {
  const file = worldPath(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + "-wal", "unresolved previous save");
  const result = readSavedPopulationTraits(file);
  assert.equal(result.ok, false);
  assert.match(result.message, /sidecars.*missing/);
});

test("an incompatible saved population table is not an empty population", (t) => {
  const file = restoreWorld(t, {});
  const db = new DatabaseSync(file);
  try {
    db.exec("DROP TABLE npcRuntimeState; CREATE VIEW npcRuntimeState AS SELECT 'livingUniverse' AS key, NULL AS json");
  } finally {
    db.close();
  }
  const result = readSavedPopulationTraits(file);
  assert.equal(result.worldExists, true);
  assert.equal(result.code, "POPULATION_STATE_INVALID");
  assert.match(result.message, /not a SQLite table/);
});

test("pending application writes in SQLite WAL block inspection until the outbox is resolved", (t) => {
  const file = worldPath(t);
  const db = openWorld(file, splitRows());
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    db.exec("CREATE TABLE _persistence_outbox (state TEXT); INSERT INTO _persistence_outbox VALUES ('pending')");
    assert.ok(fs.statSync(file + "-wal").size > 0);
    const result = readSavedPopulationTraits(file);
    assert.equal(result.code, "WORLD_OUTBOX_PENDING");
    assert.equal(result.population, null);

    db.exec("UPDATE _persistence_outbox SET state = 'applied'");
    const reread = readSavedPopulationTraits(file);
    assert.equal(reread.ok, true, JSON.stringify(reread));
    assert.equal(reread.population.populationRevision, 21);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// EveJS 261126.2 shared schema (v35): npcRuntimeState is a stock-typed table, so in a converted
// world its legacy name is a VIEW over typed tables (nested records, INSTEAD OF triggers). The
// fixtures below install the stock SQL for that view into a node:sqlite file and write the rows
// through the view, exactly as the stock store does; the tool must read the saved population
// back through it and still refuse every other shape.

const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { npcEntitiesSchema, npcRuntimeSchema } = require("../src/gameStore/shared-schema/npcRuntimeSchemas");

function sharedWorld(t, rows, { version = SCHEMA_VERSION, applicationId = APPLICATION_ID } = {}) {
  const file = worldPath(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(npcEntitiesSchema());
    db.exec(npcRuntimeSchema());
    const write = db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES (?, ?)");
    for (const [key, value] of Object.entries(rows)) write.run(key, value);
    db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${version};`);
  } finally {
    db.close();
  }
  return file;
}

test("shared-schema world: the saved population is read through the npcRuntimeState view, equal to the legacy read", (t) => {
  const rows = splitRows();
  const legacyResult = readSavedPopulationTraits(restoreWorld(t, rows));
  const file = sharedWorld(t, rows);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = 'npcRuntimeState'").get().type, "view",
    "the fixture really holds the stock view, not a table");
  db.close();
  const before = fs.readFileSync(file);
  const result = readSavedPopulationTraits(file);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.population.source, "split");
  assert.equal(result.population.populationRevision, 21);
  assert.equal(result.population.actorCount, 1);
  assert.deepEqual(result, legacyResult);
  assert.deepEqual(fs.readFileSync(file), before, "inspection never writes");
});

test("shared-schema world: a legacy blob saved through the view reads as a legacy population", (t) => {
  const result = readSavedPopulationTraits(sharedWorld(t, { livingUniverse: legacy() }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.population.source, "legacy");
  assert.equal(result.population.populationRevision, 17);
});

test("shared-schema world without population rows is an existing world with no population", (t) => {
  assert.deepEqual(readSavedPopulationTraits(sharedWorld(t, {})), { ok: true, worldExists: true, population: null });
});

test("a view is accepted only in a shared-schema store; the shared markers must match this release", (t) => {
  // a view where the store carries no shared-schema marker: still refused (the old rule)
  const plain = sharedWorld(t, splitRows(), { applicationId: 0, version: 0 });
  const refused = readSavedPopulationTraits(plain);
  assert.equal(refused.code, "POPULATION_STATE_INVALID");
  assert.match(refused.message, /not a SQLite table/);
  // a shared store of another schema version is refused, not guessed at
  const other = readSavedPopulationTraits(sharedWorld(t, splitRows(), { version: SCHEMA_VERSION + 1 }));
  assert.equal(other.code, "POPULATION_STATE_INVALID");
  assert.match(other.message, new RegExp(`version ${SCHEMA_VERSION + 1}`));
  // a shared store whose npcRuntimeState is still a plain table: the conversion did not finish
  const half = restoreWorld(t, splitRows());
  const db = new DatabaseSync(half);
  db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`);
  db.close();
  const unfinished = readSavedPopulationTraits(half);
  assert.equal(unfinished.code, "POPULATION_STATE_INVALID");
  assert.match(unfinished.message, /not a SQLite view/);
});
