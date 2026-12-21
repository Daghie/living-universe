"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const codec = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const tool = require("../../tools/lu-update/populationCompatibility");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const SEP = codec.ROW_KEY_SEPARATOR;

function world(revision = 21) {
  return { ...codec.buildDefaultState(), populationRevision: revision, populationSize: 1,
    createdAtMs: 5, updatedAtMs: 10, corporateTerritories: { version: 1, rules: {}, corporations: [] },
    actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300,
      pilotSkills: { 3380: 3 }, miningFits: { old: [11, 12] }, droneBay: [{ typeID: 5, quantity: 2 }],
      unknownPilotProgress: { completed: 17 }, miningHold: { ore: [{ typeID: 34, quantity: 19 }] } } },
    flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit",
      dynamicRouteSpec: { routeID: "freight", systemIDs: [300, 301] },
      unknownJobProgress: { workID: "job-99", done: 0.4 } } },
    extensionProgress: { futureVersion: 99, owner: 98000101, history: [1, 2, 3] },
  };
}
function fixture(t, state = world()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-pop-codec-"));
  const file = path.join(root, "world.sqlite");
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE npcRuntimeState(key TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE characters(key TEXT PRIMARY KEY,json TEXT NOT NULL)');
  const put = (key, value) => db.prepare('INSERT OR REPLACE INTO npcRuntimeState VALUES (?,?)').run(key, JSON.stringify(value));
  if (state) put("livingUniverse", state);
  db.prepare('INSERT INTO characters VALUES (?,?)').run("pilot", JSON.stringify({ id: 1, wallet: 777, corpID: 98000101 }));
  // Unknown roots must remain protected and must not even be JSON-parsed.
  db.prepare('INSERT INTO npcRuntimeState VALUES (?,?)').run("livingUniverseUnclaimedFutureV9", "opaque-unparsed-value");
  db.prepare('INSERT INTO npcRuntimeState VALUES (?,?)').run("livingEconomyJobsV2" + SEP + "job-99", "also-not-json");
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, file, db, put };
}
function rows(db) { return db.prepare('SELECT key,json FROM npcRuntimeState ORDER BY key').all().map(row => [row.key, row.json]); }
function hash(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function current(t, state = world()) {
  const f = fixture(t, state);
  const before = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(before.ok, true, before.reason);
  const saved = tool.writePopulationSnapshot({ db: f.db, state: before.state });
  assert.equal(saved.ok, true, saved.reason);
  return f;
}
function olderInlineFormat(t, version) {
  const f = current(t);
  const state = tool.readPopulationSnapshot({ db: f.db }).state;
  const get = key => JSON.parse(f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json);
  // Old records carried their cold fields and system directly in their main row.
  f.put("livingUniverseActorsV2" + SEP + "a", state.actors.a);
  f.put("livingUniverseFlightsV2" + SEP + "f", state.flights.f);
  f.db.prepare('DELETE FROM npcRuntimeState WHERE key LIKE ? OR key LIKE ?')
    .run("livingUniverseActorsColdV1%", "livingUniverseFlightsColdV1%");
  if (version === 2) {
    const meta = { ...state };
    for (const key of ["actors", "flights", "encounters", "retirements", "offgridKills", "roamingConflict", "pendingRoamingContacts"]) delete meta[key];
    f.put("livingUniverseMetaV2", meta);
    f.put("livingUniverseRoamingV2", { storageSchemaVersion: 2, roamingConflict: null, pendingRoamingContacts: [] });
    for (const key of Object.values(codec.V2_PATHS).map(value => value.slice(1))) {
      if (!["livingUniverseStorageV2", "livingUniverseMetaV2", "livingUniverseRoamingV2", "livingUniverseActorsV2", "livingUniverseFlightsV2", "livingUniverseEncountersV2"].includes(key)) {
        f.db.prepare('DELETE FROM npcRuntimeState WHERE key=? OR (key>=? AND key<?)').run(key, key + SEP, key + " ");
      }
    }
    f.put("livingUniverseStorageV2", { storageSchemaVersion: 2, status: "complete", generation: 1,
      snapshotUpdatedAtMs: 10, countsAuthoritative: true, actorCount: 1, flightCount: 1, encounterCount: 0 });
  } else {
    for (const key of Object.values(codec.V2_PATHS).map(value => value.slice(1))) {
      const row = f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key);
      if (!row) continue;
      const value = JSON.parse(row.json);
      if (value.storageSchemaVersion !== undefined) { value.storageSchemaVersion = version; f.put(key, value); }
    }
  }
  const manifest = get("livingUniverseStorageV2");
  assert.equal(manifest.storageSchemaVersion, version);
  return f;
}

test("frozen codec and tool imports never load gameStore, worldData or config", () => {
  const file = path.resolve(__dirname, "../../tools/lu-update/populationCompatibility.js");
  const child = spawnSync(process.execPath, ["-e", `
    const Module=require('node:module'),load=Module._load;
    Module._load=function(name,...rest){if(/tableRepository|worldData|utils[\\\\/]logger|config[\\\\/]index/.test(name))throw Error('runtime import '+name);return load.call(this,name,...rest)};
    require(process.argv[1]);
    if(Object.keys(require.cache).some(k=>/[\\\\/]gameStore[\\\\/]index.js$/.test(k)))throw Error('gameStore loaded');
  `, file], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
});

test("legacy world converts through the real V6 codec without dropping unknown progress, player rows or legacy bytes", t => {
  const f = fixture(t), before = tool.readPopulationSnapshot({ db: f.db });
  const original = new Map(rows(f.db));
  assert.equal(before.contract.storageSchemaVersion, 1);
  const after = tool.writePopulationSnapshot({ db: f.db, state: before.state });
  assert.equal(after.contract.storageSchemaVersion, 6);
  assert.equal(after.contract.rowSplitRevision, 2);
  assert.equal(after.preservationHash, before.preservationHash);
  assert.deepEqual(after.state, before.state);
  assert.deepEqual(after.state.actors.a.pilotSkills, { 3380: 3 });
  assert.deepEqual(after.state.flights.f.dynamicRouteSpec.systemIDs, [300, 301]);
  const stored = new Map(rows(f.db));
  for (const key of ["livingUniverse", "livingUniverseUnclaimedFutureV9", "livingEconomyJobsV2" + SEP + "job-99"]) assert.equal(stored.get(key), original.get(key));
  assert.ok(!after.ownedRowKeys.includes("livingUniverse"));
  assert.ok(!after.ownedRowKeys.includes("livingUniverseUnclaimedFutureV9"));
  assert.equal(f.db.prepare('SELECT json FROM characters WHERE key=?').get("pilot").json, '{"id":1,"wallet":777,"corpID":98000101}');
});

for (const version of [2, 3, 4, 5]) {
  test(`compatible format${version} becomes6 with identical logical state and no second connection`, t => {
    const f = olderInlineFormat(t, version);
    const before = tool.readPopulationSnapshot({ db: f.db });
    assert.equal(before.ok, true, before.reason);
    assert.equal(before.source, "v2");
    assert.equal(before.contract.storageSchemaVersion, version);
    const after = tool.writePopulationSnapshot(f.db, { state: before.state });
    assert.equal(after.contract.storageSchemaVersion, 6);
    assert.equal(after.preservationHash, before.preservationHash);
  });
}

test("legacy/split timestamp authority is identical to runtime selection", t => {
  const f = current(t);
  f.put("livingUniverse", { ...world(), updatedAtMs: 11, extensionProgress: { selected: "legacy" } });
  assert.equal(tool.readPopulationSnapshot({ db: f.db }).source, "legacy");
  f.put("livingUniverse", { ...world(), updatedAtMs: 9, extensionProgress: { selected: "old" } });
  assert.equal(tool.readPopulationSnapshot({ db: f.db }).source, "v2");
  const header = JSON.parse(f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get("livingUniverseStorageV2").json);
  f.put("livingUniverseStorageV2", { ...header, status: "building" });
  // B9 PF1/PL-02 (COORD FINAL DECISION, b101): a legacy blob OLDER than the split rows must never stand in for
  // them when the save was cut off ("building" + rows). Refusing is the intended new behaviour, not a weakening.
  assert.equal(tool.readPopulationSnapshot({ db: f.db }).source, "refused", "unfinished split with rows refuses (PL-02)");
});

for (const damage of ["layout", "cold", "mirror", "newer"]) {
  test(`a ${damage} tear refuses rather than falling back to an older legacy world`, t => {
    const f = current(t);
    const get = key => JSON.parse(f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json);
    if (damage === "layout") f.put("livingUniverseMetaV2", { ...get("livingUniverseMetaV2"), rowSplitRevision: 1 });
    if (damage === "cold") f.db.prepare('DELETE FROM npcRuntimeState WHERE key=?').run("livingUniverseActorsColdV1" + SEP + "a");
    if (damage === "mirror") f.put("livingUniverseActorsV2" + SEP + "a", { ...get("livingUniverseActorsV2" + SEP + "a"), flightID: "missing" });
    if (damage === "newer") f.put("livingUniverseStorageV2", { ...get("livingUniverseStorageV2"), storageSchemaVersion: 7 });
    const before = rows(f.db), result = tool.readPopulationSnapshot({ db: f.db });
    assert.equal(result.ok, false);
    assert.equal(result.empty, false);
    assert.deepEqual(rows(f.db), before);
  });
}

test("opaque fields in flat/manifest rows survive even though the runtime does not interpret them", t => {
  const f = current(t);
  for (const key of ["livingUniverseStorageV2", "livingUniversePopulationV2", "livingUniverseTerritoriesV2"]) {
    const row = JSON.parse(f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json);
    f.put(key, { ...row, unknownLaterFeature: { progress: 0.8, owner: "corp-9" } });
  }
  const before = tool.readPopulationSnapshot({ db: f.db });
  const after = tool.writePopulationSnapshot({ db: f.db, state: before.state });
  assert.equal(after.preservationHash, before.preservationHash);
  assert.deepEqual(after.opaque, before.opaque);
});

test("the installed shared schema preserves the saved population and opaque rows through the typed view", t => {
  const Database = require("better-sqlite3");
  const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-pop-codec-typed-"));
  const file = path.join(root, "world.sqlite");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const schema = new Database(file);
  try { installSharedSchema(schema); }
  finally { schema.close(); }

  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA application_id").get().application_id, APPLICATION_ID);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
    assert.equal(db.prepare("SELECT type FROM sqlite_schema WHERE name='npcRuntimeState'").get().type, "view");
    const put = db.prepare('INSERT INTO npcRuntimeState (key,json) VALUES (?,?)');
    const get = db.prepare('SELECT json FROM npcRuntimeState WHERE key=?');
    const original = world();
    const unknownKey = "livingEconomyJobsV2" + SEP + "job-99";
    put.run("livingUniverse", JSON.stringify(original));
    put.run(unknownKey, JSON.stringify({ workID: "job-99", progress: 0.4 }));
    const unknownBefore = get.get(unknownKey).json;
    const legacy = tool.readPopulationSnapshot({ db });
    assert.equal(legacy.ok, true, legacy.reason);
    assert.equal(legacy.empty, false);
    const split = tool.writePopulationSnapshot({ db, state: legacy.state });
    assert.equal(split.source, "v2");
    assert.equal(split.preservationHash, legacy.preservationHash);

    const opaque = { progress: 0.8, owner: "corp-9" };
    const opaqueKeys = ["livingUniverseStorageV2", "livingUniversePopulationV2", "livingUniverseTerritoriesV2"];
    for (const key of opaqueKeys) {
      const saved = JSON.parse(get.get(key).json);
      put.run(key, JSON.stringify({ ...saved, unknownLaterFeature: opaque }));
    }
    const sealed = hash(file);
    const before = tool.readPopulationSnapshot({ dbPath: file });
    assert.equal(before.ok, true, before.reason);
    assert.equal(hash(file), sealed, "read-only path inspection keeps the database bytes");
    assert.equal(before.source, "v2");
    assert.equal(before.empty, false);
    assert.equal(before.present, true);
    assert.deepEqual(before.state.actors, original.actors);
    assert.deepEqual(before.state.flights, original.flights);
    assert.deepEqual(before.state.extensionProgress, original.extensionProgress);
    for (const key of opaqueKeys) assert.deepEqual(before.opaque[key], { unknownLaterFeature: opaque });

    // At level 0 this real typed world still needs the numbered baseline receipt.
    // Its population already uses the desired layout, so its physical rows must stay put.
    const upgrade = require("../../tools/lu-update/worldUpgrade");
    const codeRoot = path.resolve(__dirname, "../..");
    const firstMigration = upgrade.migrate({ dbPath: file, codeRoot });
    assert.deepEqual(firstMigration.ran.map(step => step.id), ["0001-world-continuity-baseline"]);
    assert.equal(firstMigration.evidence[0].proof.allowedChanges.some(change => change.table.startsWith("npc_")), false);
    assert.deepEqual(upgrade.migrate({ dbPath: file, codeRoot }).ran, []);

    const after = tool.writePopulationSnapshot({ db, state: before.state });
    assert.equal(after.written, false);
    assert.equal(after.preservationHash, before.preservationHash);
    assert.deepEqual(after.opaque, before.opaque);
    assert.deepEqual(after.state, before.state);
    assert.equal(get.get(unknownKey).json, unknownBefore);

    db.exec('SAVEPOINT wrong_population_relation; DROP VIEW npcRuntimeState; CREATE TABLE npcRuntimeState(key TEXT PRIMARY KEY,json TEXT NOT NULL)');
    const wrongRow = JSON.stringify(original);
    db.prepare('INSERT INTO npcRuntimeState VALUES (?,?)').run("livingUniverse", wrongRow);
    const wrong = tool.readPopulationSnapshot({ db });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, "LU_POPULATION_UNREADABLE");
    assert.equal(wrong.empty, false);
    assert.match(wrong.reason, /supported SQLite storage format/);
    assert.throws(() => tool.writePopulationSnapshot({ db, state: before.state }), /supported SQLite storage format/);
    assert.deepEqual(rows(db), [["livingUniverse", wrongRow]]);
    db.exec("ROLLBACK TO wrong_population_relation; RELEASE wrong_population_relation");
    assert.equal(tool.readPopulationSnapshot({ db }).preservationHash, before.preservationHash);
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

test("unsafe numeric identifiers refuse before decode/hash/write while normal fractional progress remains legal", t => {
  const f = current(t);
  const key = "livingUniversePopulationV2";
  const value = f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json;
  f.db.prepare('UPDATE npcRuntimeState SET json=? WHERE key=?').run(value.replace(/}$/, ',"unsafeID":9007199254740993}'), key);
  const original = rows(f.db);
  const result = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(result.ok, false);
  assert.match(result.message, /Unsafe integer/);
  assert.deepEqual(rows(f.db), original);
  f.db.prepare('UPDATE npcRuntimeState SET json=? WHERE key=?').run(value.replace(/}$/, ',"fraction":0.125}'), key);
  assert.equal(tool.readPopulationSnapshot({ db: f.db }).ok, true);
});

// Doubles beyond 2^53 are written by JSON.stringify as the shortest decimal that reads back as the same double
// (galactic-scale metres, 1e21 sentinels). Reading them loses nothing; a 64-bit id written as a number does.
const JS_WRITTEN_BIG = Object.freeze({ x: -88510792599980580, y: 42369443966878880, far: 1e21, edge: 9007199254740992 });
function bigWorld() {
  const state = world();
  state.actors.a.unknownPilotProgress = { ...state.actors.a.unknownPilotProgress, ...JS_WRITTEN_BIG };
  state.flights.f.unknownJobProgress = { ...state.flights.f.unknownJobProgress, legs: [JS_WRITTEN_BIG.x, 3, JS_WRITTEN_BIG.far] };
  state.extensionProgress = { ...state.extensionProgress, big: JS_WRITTEN_BIG.y };
  return state;
}

test("large doubles written by JS read back losslessly: accepted, converted and preserved digit for digit", t => {
  const f = fixture(t, bigWorld());
  const before = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(before.ok, true, before.reason);
  assert.equal(before.state.actors.a.unknownPilotProgress.x, JS_WRITTEN_BIG.x);
  assert.equal(before.state.flights.f.unknownJobProgress.legs[2], 1e21);
  const after = tool.writePopulationSnapshot({ db: f.db, state: before.state });
  assert.equal(after.contract.storageSchemaVersion, 6);
  assert.equal(after.preservationHash, before.preservationHash);
  assert.deepEqual(after.state.actors.a.unknownPilotProgress, { completed: 17, ...JS_WRITTEN_BIG });
  const text = f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get("livingUniverseActorsV2" + SEP + "a").json;
  assert.ok(text.includes('"x":-88510792599980580') && text.includes('"far":1e+21'), text);
  // The same literals in the spellings another JSON writer (SQLite json_quote) uses are the same doubles.
  f.put("livingUniverseActorsV2" + SEP + "a", JSON.parse(text));
  f.db.prepare('UPDATE npcRuntimeState SET json=replace(json,\'"far":1e+21\',\'"far":1.0e+21\') WHERE key=?').run("livingUniverseActorsV2" + SEP + "a");
  assert.equal(tool.readPopulationSnapshot({ db: f.db }).ok, true);
});

test("installed typed view: large doubles JS wrote survive the view (real 1e21 -> 1.0e+21) and the tool reads and converts them", t => {
  const Database = require("better-sqlite3");
  const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-pop-codec-typed-big-"));
  const file = path.join(root, "world.sqlite");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const schema = new Database(file);
  try { installSharedSchema(schema); } finally { schema.close(); }
  const db = new DatabaseSync(file);
  try {
    db.prepare('INSERT INTO npcRuntimeState (key,json) VALUES (?,?)').run("livingUniverse", JSON.stringify(bigWorld()));
    const before = tool.readPopulationSnapshot({ db });
    assert.equal(before.ok, true, before.reason);
    const after = tool.writePopulationSnapshot({ db, state: before.state });
    assert.equal(after.preservationHash, before.preservationHash);
    // Read back through the view's own JSON rendering: 1e21 is a REAL there and must still be the same double.
    const back = tool.readPopulationSnapshot({ db });
    assert.equal(back.ok, true, back.reason);
    assert.equal(back.state.actors.a.unknownPilotProgress.far, 1e21);
    assert.equal(back.state.actors.a.unknownPilotProgress.x, JS_WRITTEN_BIG.x);
    // A 64-bit id written as a number is still refused through the same view.
    const key = "livingUniverseActorsV2" + SEP + "a";
    const row = db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json;
    db.prepare('INSERT INTO npcRuntimeState (key,json) VALUES (?,?)').run(key, row.replace('"completed":17', '"completed":9007199254740993'));
    const lossy = tool.readPopulationSnapshot({ db });
    assert.equal(lossy.ok, false);
    assert.ok(lossy.message.includes("row livingUniverseActorsV2/a at $.unknownPilotProgress.completed"), lossy.message);
  } finally { db.close(); }
});

test("a literal with more digits than its double holds is refused naming the row key and the JSON path", t => {
  const f = current(t, bigWorld());
  const actorKey = "livingUniverseActorsV2" + SEP + "a";
  const patch = (key, from, to) => {
    const json = f.db.prepare('SELECT json FROM npcRuntimeState WHERE key=?').get(key).json;
    assert.ok(json.includes(from), `${from} not in ${json}`);
    f.db.prepare('UPDATE npcRuntimeState SET json=? WHERE key=?').run(json.replace(from, to), key);
  };
  for (const [from, to, location] of [
    ['"completed":17', '"completed":9007199254740993', `row livingUniverseActorsV2/a at $.unknownPilotProgress.completed`],
    ['"completed":9007199254740993', '"completed":9223372036854775807', `row livingUniverseActorsV2/a at $.unknownPilotProgress.completed`],
    ['"completed":9223372036854775807', '"completed":17', null],
  ]) {
    patch(actorKey, from, to);
    const result = tool.readPopulationSnapshot({ db: f.db });
    if (!location) { assert.equal(result.ok, true, result.reason); continue; }
    assert.equal(result.ok, false);
    assert.match(result.message, /Unsafe integer/);
    assert.ok(result.message.includes(location), result.message);
  }
  patch("livingUniverseFlightsV2" + SEP + "f", '"legs":[', '"legs":[1,9007199254740993,');
  const result = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(result.ok, false);
  assert.ok(result.message.includes("row livingUniverseFlightsV2/f at $.unknownJobProgress.legs[1]"), result.message);
  assert.ok(result.message.includes("9007199254740993"), result.message);
});

test("only grouped roots own descendant rows; unexpected flat children stay raw-protected", t => {
  const f = current(t);
  const key = "livingUniverseMetaV2" + SEP + "future";
  f.db.prepare('INSERT INTO npcRuntimeState VALUES (?,?)').run(key, "not-json");
  const snapshot = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(snapshot.ok, true, snapshot.reason);
  assert.ok(!snapshot.ownedRowKeys.includes(key));
  assert.ok(tool.MUTABLE_ROW_PREFIXES.includes("livingUniverseActorsV2" + SEP));
  assert.ok(!tool.MUTABLE_ROW_PREFIXES.includes("livingUniverseMetaV2" + SEP));
});

test("invalid legacy collections refuse without normalizing their contents to empty", t => {
  const f = fixture(t, { ...world(), actors: [{ actorID: "a", skills: [7] }] });
  const before = rows(f.db), result = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(result.ok, false);
  assert.equal(result.empty, false);
  assert.deepEqual(rows(f.db), before);
});

test("strict decoding rejects malformed nested ledgers and coercible saved counters", t => {
  const f = fixture(t);
  for (const invalid of [{ curseMiningSites: { slots: [] } }, { pirateMiningSupply: [1] },
    { roamingConflict: { groups: "lost" } }, { nextEncounterNumber: "2" },
    { stockGrantCapacityHighWater: -1 }, { coveragePolicyApplied: "true" }]) {
    f.put("livingUniverse", { ...world(), ...invalid });
    const original = rows(f.db);
    assert.equal(tool.readPopulationSnapshot({ db: f.db }).ok, false, JSON.stringify(invalid));
    assert.deepEqual(rows(f.db), original);
  }
});

test("an omitted legacy ledger defaults while an explicit null collection refuses", t => {
  const sparse = { populationRevision: 21, populationSize: 1, updatedAtMs: 10,
    corporateTerritories: { version: 1 }, actors: { a: { actorID: "a" } } };
  const f = fixture(t, sparse);
  const current = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(current.ok, true, current.reason);
  assert.deepEqual(current.state.retirements, {});

  f.put("livingUniverse", { ...sparse, retirements: null });
  const original = rows(f.db);
  const refused = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /retirements is not an object/);
  assert.deepEqual(rows(f.db), original);
});

test("runtime normalization receives its explicitly injected territory compactor", t => {
  const f = fixture(t);
  let calls = 0;
  const compactTerritories = territories => { calls++; return { ...territories, compacted: true }; };
  const normalize = state => codec.normalizeState(state, compactTerritories);
  const storage = codec.createStorage(tool.createPopulationSqliteAdapter(f.db), null, normalize);
  const saved = storage.readSnapshot(codec.ROOT_PATH);
  // Legacy selection returns the raw blob; runtime's readState applies its own
  // normalization to that source, while split assembly invokes the injected one.
  tool.writePopulationSnapshot({ db: f.db, state: saved.state });
  const split = codec.createStorage(tool.createPopulationSqliteAdapter(f.db), null, normalize).readSnapshot(codec.ROOT_PATH);
  assert.equal(split.source, "v2");
  assert.equal(split.state.corporateTerritories.compacted, true);
  assert.equal(calls, 1);
});

test("missing population beside completed corporation stock is never classified fresh", t => {
  const f = fixture(t, null);
  f.db.exec('CREATE TABLE livingCorporationStock(key TEXT PRIMARY KEY,json TEXT NOT NULL)');
  f.db.prepare('INSERT INTO livingCorporationStock VALUES (?,?)').run("meta", '{"schemaVersion":1,"genesisAtMs":5}');
  const result = tool.readPopulationSnapshot({ db: f.db });
  assert.equal(result.ok, false);
  assert.equal(result.code, "LU_POPULATION_MISSING_WITH_STOCK");
  assert.equal(result.empty, false);
});

test("missing and truly empty worlds stay absent without writing a database", t => {
  const f = fixture(t, null);
  const absent = path.join(f.root, "does-not-exist.sqlite");
  assert.equal(tool.readPopulationSnapshot({ dbPath: absent }).source, "missing");
  assert.equal(fs.existsSync(absent), false);
  const before = hash(f.file), result = tool.readPopulationSnapshot({ dbPath: f.file });
  assert.equal(result.ok, true);
  assert.equal(result.empty, true);
  assert.equal(hash(f.file), before);
});

test("unsupported gameplay17 remains unchanged; storage conversion is not a fake population migration", t => {
  const f = fixture(t, { ...world(17), corporateTerritories: null });
  const before = hash(f.file), result = tool.checkPopulationCompatibility({ dbPath: f.file, enabled: true, codeRoot: path.resolve(__dirname, "../..") });
  assert.equal(result.ok, false);
  assert.equal(result.code, "LU_POPULATION_INCOMPATIBLE");
  assert.equal(result.saved.populationRevision, 17);
  assert.equal(hash(f.file), before);
  const old = tool.readPopulationSnapshot({ db: f.db });
  assert.throws(() => tool.writePopulationSnapshot({ db: f.db, state: old.state }), /Unsupported population gameplay contract/);
  assert.equal(hash(f.file), before);
});

test("disabled LU can keep malformed dormant rows without opening the runtime", t => {
  const f = fixture(t, null);
  f.put("livingUniverse", ["malformed dormant population"]);
  assert.equal(tool.checkPopulationCompatibility({ dbPath: f.file, enabled: false }).reason, "population-disabled");
});

test("writer savepoint leaves its caller's transaction open and a rollback restores all original rows", t => {
  const f = fixture(t), original = rows(f.db);
  f.db.exec("BEGIN IMMEDIATE");
  tool.writePopulationSnapshot({ db: f.db, state: tool.readPopulationSnapshot({ db: f.db }).state });
  assert.equal(f.db.isTransaction, true);
  f.db.exec("ROLLBACK");
  assert.deepEqual(rows(f.db), original);
});

test("a format conversion cannot overwrite progress or disguise a gameplay revision change", t => {
  const f = fixture(t), original = rows(f.db), saved = tool.readPopulationSnapshot({ db: f.db });
  assert.throws(() => tool.writePopulationSnapshot({ db: f.db, state: { ...saved.state, extensionProgress: {} } }), /may not change logical/);
  assert.deepEqual(rows(f.db), original);
  f.put("livingUniverse", { ...world(17), corporateTerritories: null });
  const old = tool.readPopulationSnapshot({ db: f.db });
  const olderRows = rows(f.db);
  assert.throws(() => tool.writePopulationSnapshot({ db: f.db, state: { ...old.state, populationRevision: 21, corporateTerritories: { version: 1 } } }), /may not change logical/);
  assert.deepEqual(rows(f.db), olderRows);
});

test("an interrupted write rolls its partial rows back instead of leaving a false complete manifest", t => {
  const f = fixture(t), original = rows(f.db), state = tool.readPopulationSnapshot({ db: f.db }).state;
  f.db.exec(`CREATE TRIGGER inject_abort BEFORE INSERT ON npcRuntimeState WHEN NEW.key='livingUniverseFlightsV2${SEP}f'
    BEGIN SELECT RAISE(ABORT,'injected migration interruption'); END`);
  assert.throws(() => tool.writePopulationSnapshot({ db: f.db, state }), /injected migration interruption/);
  assert.deepEqual(rows(f.db), original);
});
