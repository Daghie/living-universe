"use strict";

// Tiny disposable SQLite worlds; no gameStore/runtime or live install is opened.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const guard = require("../../tools/lu-update/guard");
const level = require("../../tools/lu-update/worldLevel");
const runState = require("../../tools/lu-update/state");
const fullTree = require("../../tools/lu-update/fullTree");
const population = require("../../tools/lu-update/populationCompatibility");
const codec = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";
const RUNTIME_REL = "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js";
const CONTRACT = { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6,
  legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 2 };
const STEP_REL = "tools/lu-update/migrations/0001-start-fixture.js";
const STEP_SOURCE = 'module.exports={level:1,description:"guard fixture baseline",check(){return true;},apply(){}};\n';

function install(t, contract = CONTRACT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-start-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (contract) {
    write(root, CONTRACT_REL, JSON.stringify(contract));
    write(root, STEP_REL, STEP_SOURCE);
  }
  return { root, file: path.join(root, "gamestore.sqlite") };
}
function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function edit(file, apply) {
  const db = new DatabaseSync(file);
  try { return apply(db); } finally { db.close(); }
}
function state(revision = 21) {
  return { ...codec.buildDefaultState(), populationRevision: revision, populationSize: 1,
    createdAtMs: 5, updatedAtMs: 10, corporateTerritories: { version: 1, rules: {}, corporations: [] },
    actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300,
      unknownProgress: { trained: 77 }, cargo: [{ typeID: 34, quantity: 19 }] } },
    flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit" } } };
}
function setLevel(db, value = 1) {
  db.exec("CREATE TABLE IF NOT EXISTS _lu_world_level (id INTEGER PRIMARY KEY,level INTEGER NOT NULL,updated_at TEXT NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO _lu_world_level VALUES (1,?,'now')").run(value);
  db.exec("CREATE TABLE IF NOT EXISTS _lu_world_steps (id TEXT PRIMARY KEY,level INTEGER NOT NULL,applied_at TEXT NOT NULL,content_hash TEXT)");
  db.prepare("INSERT OR REPLACE INTO _lu_world_steps VALUES ('0001-start-fixture',1,'now',?)")
    .run(crypto.createHash("sha256").update(STEP_SOURCE).digest("hex"));
}
// The start hook takes the code level from this repo's own steps and the registry from the install; in a real install
// both are one folder. This gives the made-up install the shipped steps, and its world their receipts.
function withShippedSteps(f) {
  const dir = path.join(f.root, "tools/lu-update/migrations"), steps = level.loadSteps();
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(level.MIGRATIONS_DIR, dir, "junction");
  edit(f.file, (db) => {
    setLevel(db, level.codeWorldDataLevel(steps));
    db.exec("DELETE FROM _lu_world_steps");
    for (const step of steps) db.prepare("INSERT INTO _lu_world_steps VALUES (?,?,'now',?)").run(step.id, step.level, step.contentHash);
  });
}
function saved(t, { current = true, revision = 21, worldLevel = 1 } = {}) {
  const f = install(t);
  edit(f.file, (db) => {
    db.exec("CREATE TABLE npcRuntimeState (key TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE characters (key TEXT PRIMARY KEY,json TEXT NOT NULL)");
    db.prepare("INSERT INTO characters VALUES ('pilot',?)").run('{"wallet":777,"corpID":98000101}');
    db.prepare("INSERT INTO npcRuntimeState VALUES ('livingUniverse',?)").run(JSON.stringify(state(revision)));
    if (current) population.writePopulationSnapshot({ db, state: population.readPopulationSnapshot({ db }).state });
    if (worldLevel !== null) setLevel(db, worldLevel);
  });
  return f;
}
function check(f, deps = {}) {
  return guard.checkServerStart({ installRoot: f.root, worldPath: f.file,
    deps: { checkWorldLevel: (args) => level.checkWorldLevel({ ...args, codeLevel: 1 }), ...deps } });
}
function hash(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function untouched(f, expected) {
  const before = hash(f.file), result = check(f);
  assert.equal(result.ok, expected, result.message);
  assert.equal(hash(f.file), before, "the early guard never repairs, stamps, migrates or resets a save");
  return result;
}

test("only a missing new-contract world is marked fresh, without creating the file", (t) => {
  const f = install(t), result = check(f);
  assert.equal(result.ok, true);
  assert.equal(result.fresh, true);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(guard.checkServerStart({ installRoot: f.root }).ok, false, "an unknown world path cannot prove freshness");
  const legacy = install(t, null), old = check(legacy);
  assert.equal(old.ok, true);
  assert.equal(old.fresh, undefined, "legacy/mock installations do not request initialization");
});

test("valid current saved population and level start without changing progress or files", (t) => {
  const f = saved(t), result = untouched(f, true);
  assert.equal(result.fresh, undefined);
  assert.equal(Object.keys(require.cache).some((file) => /[\\/]gameStore[\\/]index\.js$/.test(file)), false);
});

test("a claimed current level without its migration receipt cannot start", (t) => {
  const f = saved(t);
  edit(f.file, (db) => db.exec("DROP TABLE _lu_world_steps"));
  const result = untouched(f, false);
  assert.equal(result.reason, "world-unreadable");
  assert.match(result.message, /receipt|record|history/i);
});

test("a changed shipped migration body cannot satisfy an existing recorded hash", (t) => {
  const f = saved(t);
  write(f.root, STEP_REL, STEP_SOURCE + "// changed historical body\n");
  const result = untouched(f, false);
  assert.equal(result.reason, "world-unreadable");
  assert.match(result.message, /changed|hash|immutable/i);
});

test("the checked code level must match the actual shipped registry", (t) => {
  const f = saved(t);
  const result = check(f, { checkWorldLevel: () => ({ ok: true, worldLevel: 1, codeLevel: 2 }) });
  assert.equal(result.ok, false);
  assert.match(result.message, /shipped migration registry/);
});

test("a current-format level0 world requires core migrate even when launcher/version stamps claim success", (t) => {
  const f = saved(t, { worldLevel: null });
  write(f.root, "config/lu-version.json", '{"worldDataLevel":1,"populationRevision":21,"version":"1.0"}');
  write(f.root, "config/version.json", '{"version":"999.0"}');
  const result = untouched(f, false);
  assert.equal(result.reason, "migration-required");
  assert.match(result.message, /node tools\/lu-update\.js migrate/);
});

test("existing empty or player-only databases behind code level require migrate, never fresh genesis", (t) => {
  for (const sql of ["", "CREATE TABLE characters (id TEXT PRIMARY KEY); INSERT INTO characters VALUES ('keep')"]) {
    const f = install(t);
    edit(f.file, (db) => { if (sql) db.exec(sql); });
    const result = untouched(f, false);
    assert.equal(result.reason, "migration-required");
    assert.equal(result.fresh, undefined);
  }
});

test("compatible old population storage must use the named migration before manual start", (t) => {
  const f = saved(t, { current: false }), result = untouched(f, false);
  assert.equal(result.reason, "migration-required");
  assert.equal(result.saved.storageSchemaVersion, 1);
});

test("an actual unsupported population refuses despite correct data level and version stamps", (t) => {
  const f = saved(t, { current: false, revision: 17 });
  write(f.root, "config/lu-version.json", '{"worldDataLevel":1,"populationRevision":21}');
  const result = untouched(f, false);
  assert.equal(result.reason, "population-incompatible");
  assert.match(result.message, /population 17/);
  assert.match(result.message, /never resets/);
});

test("torn split storage refuses before runtime can fall back, coerce or rebuild it", (t) => {
  const f = saved(t);
  edit(f.file, (db) => {
    const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key='livingUniverseMetaV2'").get();
    db.prepare("UPDATE npcRuntimeState SET json=? WHERE key='livingUniverseMetaV2'").run(JSON.stringify({ ...JSON.parse(row.json), rowSplitRevision: 1 }));
  });
  assert.equal(untouched(f, false).reason, "population-unreadable");
});

test("malformed selected population rows cannot be treated as a new empty world", (t) => {
  const f = saved(t, { current: false });
  edit(f.file, (db) => db.exec("UPDATE npcRuntimeState SET json='{broken' WHERE key='livingUniverse'"));
  assert.equal(untouched(f, false).reason, "population-unreadable");
});

test("corporation stock custody beside a missing NPC population can never start fresh", (t) => {
  const f = install(t);
  edit(f.file, (db) => {
    setLevel(db);
    db.exec("CREATE TABLE livingCorporationStock (key TEXT PRIMARY KEY,json TEXT NOT NULL); INSERT INTO livingCorporationStock VALUES ('meta','{\"schemaVersion\":1,\"genesisAtMs\":5}')");
  });
  const result = untouched(f, false);
  assert.equal(result.reason, "population-unreadable");
  assert.equal(result.code, "LU_POPULATION_MISSING_WITH_STOCK");
});

test("newer worlds and malformed saved level rows fail closed", (t) => {
  const newer = saved(t, { worldLevel: 2 });
  assert.equal(untouched(newer, false).reason, "world-newer");
  for (const sql of [
    "UPDATE _lu_world_level SET level='bad'", "UPDATE _lu_world_level SET level=-1",
    "UPDATE _lu_world_level SET level=1.5", "UPDATE _lu_world_level SET id=2",
    "DELETE FROM _lu_world_level", "INSERT INTO _lu_world_level VALUES (2,1,'bad')",
  ]) {
    const f = saved(t);
    edit(f.file, (db) => db.exec(sql));
    assert.equal(untouched(f, false).reason, "world-unreadable", sql);
  }
});

test("missing, throwing and unreadable level checkers cannot bypass a published code contract", (t) => {
  const f = saved(t);
  for (const deps of [
    { checkWorldLevel: null }, { checkWorldLevel: () => { throw new Error("read failed"); } },
    { checkWorldLevel: () => ({ ok: false, reason: "unreadable", message: "unreadable" }) },
    { checkWorldLevel: () => ({ ok: true, worldLevel: NaN, codeLevel: 1 }) },
  ]) assert.equal(check(f, deps).ok, false);
});

test("state-check exceptions, unreadable files and malformed SQLite all fail closed", (t) => {
  const f = saved(t), original = runState.readState;
  t.mock.method(runState, "readState", () => { throw new Error("cannot inspect state"); });
  assert.equal(check(f).reason, "guard-unreadable");
  runState.readState = original;
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    if (file === f.file) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return stat(file, ...args);
  });
  assert.equal(check(f).reason, "world-unreadable");
  fs.statSync = stat;
  fs.writeFileSync(f.file, "not SQLite");
  assert.equal(untouched(f, false).reason, "world-unreadable");
});

test("legacy no-contract releases keep level-only behavior and never ignore inspection failures", (t) => {
  const f = saved(t, { current: false, revision: 17 });
  fs.unlinkSync(path.join(f.root, CONTRACT_REL));
  assert.equal(untouched(f, true).fresh, undefined);
  assert.equal(check(f, { checkWorldLevel: () => { throw new Error("legacy read error"); } }).ok, false);
});

test("the startup hook accepts an existing typed sovereignty claim and leaves it intact", (t) => {
  const Database = require("better-sqlite3");
  const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
  const { enforceAtStart } = require("../src/_secondary/luUpdateGuard");
  const f = install(t);
  const schema = new Database(f.file);
  try { installSharedSchema(schema); } finally { schema.close(); }
  const key = "systems\x1f30000142";
  const claim = { solarSystemID: 30000142, allianceID: 99000001, corporationID: 98000001,
    claimStructureID: 1900000001 };
  withShippedSteps(f);
  edit(f.file, (db) => {
    db.prepare("INSERT INTO sovereignty (key,json) VALUES (?,?)").run(key, JSON.stringify(claim));
    db.prepare("INSERT INTO npcRuntimeState (key,json) VALUES ('livingUniverse',?)").run(JSON.stringify(state()));
    population.writePopulationSnapshot({ db, state: population.readPopulationSnapshot({ db }).state });
  });
  const before = hash(f.file);
  const result = enforceAtStart(f.root, { installRoot: f.root, guardPath: require.resolve("../../tools/lu-update/guard"),
    exit: () => assert.fail("the existing world must start"), write: (message) => assert.fail(message) });
  assert.equal(result.ok, true, result.message);
  assert.equal(hash(f.file), before);
  edit(f.file, (db) => {
    assert.equal(db.prepare("SELECT type FROM sqlite_schema WHERE name='sovereignty'").get().type, "view");
    const savedClaim = db.prepare("SELECT json FROM sovereignty WHERE key=?").get(key);
    assert.deepEqual(JSON.parse(savedClaim.json), claim);
  });
});

test("the startup guard leaves existing legacy claims and structures intact", (t) => {
  const f = saved(t);
  edit(f.file, (db) => {
    db.exec("CREATE TABLE sovereignty (key TEXT PRIMARY KEY,json TEXT NOT NULL); " +
      "CREATE TABLE structures (key TEXT PRIMARY KEY,json TEXT NOT NULL)");
    db.prepare("INSERT INTO sovereignty VALUES (?,?)").run("systems\x1f30000142",
      JSON.stringify({ solarSystemID: 30000142, allianceID: 99000001, claimStructureID: 1900000001 }));
    db.prepare("INSERT INTO structures VALUES ('owned',?)").run(
      JSON.stringify({ corpID: 98000101, structureID: 1900000001, typeID: 32226 }));
  });
  untouched(f, true);
});

test("full-tree revision reader prefers authoritative JSON and uses source literals only for old releases", (t) => {
  const f = install(t);
  write(f.root, RUNTIME_REL, "const POPULATION_REVISION = 17;\n");
  assert.equal(fullTree.populationRevision(f.root), 21);
  for (const text of ["{broken", "null", '{"populationRevision":"21"}', '{"populationRevision":9007199254740993}']) {
    write(f.root, CONTRACT_REL, text);
    assert.throws(() => fullTree.populationRevision(f.root));
    assert.equal(check(f).ok, false, "a missing world cannot excuse malformed code authority");
  }
  fs.unlinkSync(path.join(f.root, CONTRACT_REL));
  assert.equal(fullTree.populationRevision(f.root), 17);
  fs.unlinkSync(path.join(f.root, RUNTIME_REL));
  assert.equal(fullTree.populationRevision(f.root), null);
});

test("unreadable authoritative JSON is never treated as an old-release fallback", (t) => {
  const f = install(t), read = fs.readFileSync;
  write(f.root, RUNTIME_REL, "const POPULATION_REVISION = 17;\n");
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === path.join(f.root, CONTRACT_REL)) throw Object.assign(new Error("cannot read contract"), { code: "EACCES" });
    return read(file, ...args);
  });
  assert.throws(() => fullTree.populationRevision(f.root), { code: "EACCES" });
  assert.equal(check(f).ok, false);
});
