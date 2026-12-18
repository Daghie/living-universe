"use strict";

// Port 261126.2: LU rows of industryJobs / industryBlueprintState / structures through the stock converter's typed views.
// Rows are produced by LU's OWN writers (createRuntimeStore -> rootSplitStorage over an in-memory database, then
// sqliteStore.explodeToRows = the rows LU stores); no world data. Findings (G1 sweep 28 Nov):
//   * `_splitStorage` manifest row (rootSplitStorage MANIFEST) -> "Unrecognized <table> record key" on all three
//     tables. Seam: shared-schema/luSplitManifest.js root (typed document, one line per schema).
//   * structures: LU legacyArray store = skeleton `structures` {} + `structures<SEP><id>` rows; stock wants ONE array
//     row -> "Invalid structure_collection field or shape". Seam: tools/xeve-port/join-structure-rows.js (legacy copy)
//     + typedArrayRootStore.js (runtime on a typed table writes the stock whole-root array).
// Bites: manifest seam removed -> refused (x3); structures without the join step -> refused; join tool refuses torn /
// mismatching rows and changes nothing; typed table -> array write, untyped -> LU entity-row writes.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVT_MUTANT || "";
const SCHEMA_FILE = { industryJobs: "industryJobSchema.js", industryBlueprintState: "industryStateSchemas.js", structures: "structureSchema.js", industryRuntime: "industryStateSchemas.js", planetRuntimeState: "planetRuntimeSchema.js" };

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function fakeDatabase(rootInit = {}) {
  let root = clone(rootInit);
  const writes = [];
  const segs = (p) => p.split("/").filter(Boolean);
  const walk = (p) => segs(p).reduce((node, key) => (node && typeof node === "object" ? node[key] : undefined), root);
  return {
    get root() { return root; },
    writes,
    read: (table, p) => {
      const value = p === "/" ? root : walk(p);
      return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: clone(value) };
    },
    write: (table, p, value) => {
      writes.push({ path: p, isArray: Array.isArray(value) });
      if (p === "/") { root = clone(value); return { success: true }; }
      const keys = segs(p);
      let node = root;
      for (const key of keys.slice(0, -1)) { node[key] = node[key] && typeof node[key] === "object" ? node[key] : {}; node = node[key]; }
      node[keys[keys.length - 1]] = clone(value);
      return { success: true };
    },
    remove: (table, p) => {
      const keys = segs(p);
      const parent = keys.length === 1 ? root : walk(`/${keys.slice(0, -1).join("/")}`);
      if (parent) delete parent[keys[keys.length - 1]];
      return { success: true };
    },
  };
}

const ISO = "2026-11-28T00:00:00.000Z";
const FIXTURES = {
  industryJobs: () => ({
    _meta: { version: 1, nextJobID: 3, generatedAt: ISO, lastUpdatedAt: ISO },
    jobs: {
      1: { jobID: 1, activityID: 1, status: 1, blueprintID: 1001, blueprintTypeID: 11, installerID: 90000001, ownerID: 90000001, runs: 2, productTypeID: 587 },
      2: { jobID: 2, activityID: 5, status: 2, blueprintID: 1002, blueprintTypeID: 12, installerID: 90000001, ownerID: 90000001, runs: 1, productTypeID: 11 },
    },
  }),
  industryBlueprintState: () => ({
    _meta: { version: 1, generatedAt: ISO, lastUpdatedAt: ISO },
    records: {
      1001: { itemID: 1001, typeID: 11, original: true, runsRemaining: -1, materialEfficiency: 0, timeEfficiency: 0 },
      1002: { itemID: 1002, typeID: 12, original: false, runsRemaining: 5, materialEfficiency: 2, timeEfficiency: 4 },
    },
  }),
  industryRuntime: () => ({
    _meta: { version: 1, nextMonitorID: 2, generatedAt: ISO, lastUpdatedAt: ISO },
    monitors: { 1: { monitorID: 1, activityID: 1, blueprintID: 1001, createdAt: 1764300000000 } },
  }),
  planetRuntimeState: () => ({
    schemaVersion: 1, nextIDs: { pinID: 3, routeID: 2, launchID: 2 },
    resourcesByPlanetID: {}, coloniesByKey: {}, launchesByID: {}, acceptedNetworkEditsByKey: {},
    networkEditReceiptsByKey: {}, customsOperationReceipts: {},
  }),
  structures: () => ({
    _meta: { nextStructureID: 1000000000003, generatedAt: ISO, lastUpdatedAt: ISO },
    structures: [
      { structureID: 1000000000002, typeID: 35832, solarSystemID: 30000142, ownerCorpID: 98000001, name: "Beta" },
      { structureID: 1000000000001, typeID: 35833, solarSystemID: 30000144, ownerCorpID: 98000001, name: "Alpha" },
    ],
  }),
};

// The rows LU itself stores for a table after one save through its runtime store.
function luRows(table) {
  const { createRuntimeStore } = require("../src/gameStore/runtimeStoreDeclarations");
  const { explodeToRows } = require("../src/gameStore/sqliteStore");
  const database = fakeDatabase(FIXTURES[table]());
  const store = createRuntimeStore(database, table);
  const result = store.writeState(store.readState());
  if (!result || result.success !== true) throw new Error(`LU store write failed: ${result && result.errorMsg}`);
  return Object.entries(explodeToRows(table, database.root));
}

function convert(table, rows) {
  const Database = require("better-sqlite3");
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVT_TMP, "t-")), "s.sqlite"));
  db.pragma("foreign_keys = ON");
  // structures refers to inventory/killmail views: install in stock order up to it.
  if (table === "structures") {
    const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
    for (const [name, file] of TYPED_TABLES) { installRuntimeTable(db, name, file); if (name === "structures") break; }
  } else installRuntimeTable(db, table, SCHEMA_FILE[table]);
  const insert = db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`);
  for (const [key, doc] of rows) {
    try { insert.run(key, JSON.stringify(doc)); } catch (error) { throw new Error(`Cannot convert ${table}[${key.replace(SEP, "|")}]: ${error.message}`); }
  }
  const back = new Map(db.prepare(`SELECT key, json FROM "${table}"`).all().map(r => [r.key, JSON.parse(r.json)]));
  db.close();
  return { back, equal: back.size === rows.length && rows.every(([key, doc]) => { try { assert.deepStrictEqual(back.get(key), doc); return true; } catch { return false; } }) };
}

function legacyDb(table, rows) {
  const Database = require("better-sqlite3");
  const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVT_TMP, "l-")), "legacy.sqlite"));
  db.exec(`CREATE TABLE "${table}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`);
  for (const [key, doc] of rows) insert.run(key, JSON.stringify(doc));
  return db;
}

const CASES = {
  manifest(table) {
    const rows = luRows(table);
    const manifest = rows.find(([key]) => key === "_splitStorage");
    const result = convert(table, table === "structures" ? joined(rows).rows : rows);
    return { rows: rows.length, manifest: Boolean(manifest), equal: result.equal };
  },
  structuresNoJoin() { return convert("structures", luRows("structures")); },
  join() {
    const { join } = require("../../tools/xeve-port/join-structure-rows");
    const rows = luRows("structures");
    const db = legacyDb("structures", rows);
    const check = join(db, { write: false });
    const untouched = db.prepare('SELECT count(*) AS n FROM "structures"').get().n === rows.length;
    const done = join(db, { write: true });
    const after = db.prepare('SELECT key, json FROM "structures" ORDER BY key').all();
    const again = join(db, { write: true });
    const group = JSON.parse(after.find(r => r.key === "structures").json);
    db.close();
    return { check, untouched, done, again, keys: after.map(r => r.key), ids: group.map(r => r.structureID) };
  },
  joinTorn() {
    const { join } = require("../../tools/xeve-port/join-structure-rows");
    const rows = luRows("structures").filter(([key]) => key !== "structures");
    const db = legacyDb("structures", rows);
    const out = {};
    try { join(db, { write: true }); } catch (error) { out.error = error.message; }
    out.rowsAfter = db.prepare('SELECT count(*) AS n FROM "structures"').get().n;
    out.rowsBefore = rows.length;
    const rows2 = luRows("structures").map(([key, doc]) => key.startsWith(`structures${SEP}`) && key.endsWith("1") ? [key, { ...doc, structureID: 7 }] : [key, doc]);
    const db2 = legacyDb("structures", rows2);
    try { join(db2, { write: true }); } catch (error) { out.mismatch = error.message; }
    out.rows2After = db2.prepare('SELECT count(*) AS n FROM "structures"').get().n;
    out.rows2Before = rows2.length;
    out.protected = require("../../tools/xeve-port/join-structure-rows").refuseProtected("/srv/drive3/EveJS LU/x.sqlite");
    return out;
  },
  zeroStructures() {
    const { join } = require("../../tools/xeve-port/join-structure-rows");
    const database = fakeDatabase({ _meta: { nextStructureID: 1000000000001, generatedAt: ISO, lastUpdatedAt: ISO }, structures: [] });
    const { createRuntimeStore } = require("../src/gameStore/runtimeStoreDeclarations");
    const { explodeToRows } = require("../src/gameStore/sqliteStore");
    const store = createRuntimeStore(database, "structures");
    store.writeState(store.readState());
    const rows = Object.entries(explodeToRows("structures", database.root));
    const skeleton = rows.find(([key]) => key === "structures")[1];
    const db = legacyDb("structures", rows);
    const done = join(db, { write: true });
    const again = join(db, { write: true });
    const after = JSON.parse(db.prepare('SELECT json FROM "structures" WHERE key = ?').get("structures").json);
    const fixed = db.prepare('SELECT key, json FROM "structures"').all().map(r => [r.key, JSON.parse(r.json)]);
    db.close();
    let refusedUntouched = "";
    try { convert("structures", rows); } catch (error) { refusedUntouched = error.message; }
    return { skeleton, done, again, after, equal: convert("structures", fixed).equal, refusedUntouched };
  },
  incomplete(which) {
    const { join } = require("../../tools/xeve-port/join-structure-rows");
    const rows = luRows("structures").map(([key, doc]) => key === "_splitStorage" ? [key, { ...doc, status: "writing" }] : [key, doc]);
    if (which === "tool") {
      const db = legacyDb("structures", rows);
      const out = {};
      try { join(db, { write: true }); } catch (error) { out.error = error.message; }
      out.rowsAfter = db.prepare('SELECT count(*) AS n FROM "structures"').get().n;
      out.rowsBefore = rows.length;
      return out;
    }
    const sqliteStore = require("../src/gameStore/sqliteStore");
    sqliteStore.isSharedSchemaTable = () => true;
    const { createRuntimeStore } = require("../src/gameStore/runtimeStoreDeclarations");
    const database = fakeDatabase({ ...FIXTURES.structures(), _splitStorage: { status: "writing", storageSchemaVersion: 1 } });
    const out = {};
    try { createRuntimeStore(database, "structures").readState(); } catch (error) { out.error = error.message; }
    return out;
  },
  typedStore(typed) {
    const sqliteStore = require("../src/gameStore/sqliteStore");
    sqliteStore.isSharedSchemaTable = () => typed === "true";
    const { createRuntimeStore } = require("../src/gameStore/runtimeStoreDeclarations");
    const database = fakeDatabase(FIXTURES.structures());
    const store = createRuntimeStore(database, "structures");
    const state = store.readState();
    const keyed = Object.keys(state.structures);
    const result = store.writeState(state);
    return { ok: result.success === true, keyed, writes: database.writes, rootAfter: database.root };
  },
};

function joined(rows) {
  const { join } = require("../../tools/xeve-port/join-structure-rows");
  const db = legacyDb("structures", rows);
  join(db, { write: true });
  const out = db.prepare('SELECT key, json FROM "structures" ORDER BY rowid').all().map(r => [r.key, JSON.parse(r.json)]);
  db.close();
  return { rows: out };
}

if (process.env.PORT_CONVT_CHILD === "1") {
  const out = {};
  try {
    if (MUTANT === "no-manifest") {
      const seam = require("../src/gameStore/shared-schema/luSplitManifest");
      seam.splitManifestRoots = () => [];
    }
    const [name, arg] = (process.env.PORT_CONVT_CASE || "").split(":");
    Object.assign(out, CASES[name](arg));
    if (name === "manifest") out.table = arg;
  } catch (error) { out.error = error.message.slice(0, 400); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvis-"));
  const run = (kase, mutant = "") => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_CONVT_CHILD: "1", PORT_CONVT_MUTANT: mutant, PORT_CONVT_TMP: tmp, PORT_CONVT_CASE: kase }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  for (const table of ["industryJobs", "industryBlueprintState", "industryRuntime", "planetRuntimeState", "structures"]) {
    test(`${table}: rows written by LU (incl. the _splitStorage manifest) convert row for row`, () => {
      const verdict = run(`manifest:${table}`);
      assert.equal(verdict.error, undefined, verdict.error);
      assert.equal(verdict.manifest, true, "fixture really holds the LU manifest row");
      assert.equal(verdict.equal, true, "rows differ after conversion");
    });
    test(`bite: ${table} without the manifest seam is refused`, () => {
      const verdict = run(`manifest:${table}`, "no-manifest");
      assert.match(verdict.error || "", new RegExp(`Unrecognized ${table} record key`));
    });
  }
  test("bite: structures entity rows without the join step are refused", () => {
    const verdict = run("structuresNoJoin");
    assert.match(verdict.error || "", /Invalid structure_collection field or shape|Unrecognized structures record key/);
  });
  test("join-structure-rows folds entity rows into one array row, ascending id, idempotent", () => {
    const v = run("join");
    assert.equal(v.error, undefined, v.error);
    assert.deepEqual(v.check, { structuresJoined: 2, rowsFolded: 2, emptyGroupRewritten: 0 });
    assert.equal(v.untouched, true, "--check writes nothing");
    assert.deepEqual(v.done, { structuresJoined: 2, rowsFolded: 2, emptyGroupRewritten: 0 });
    assert.deepEqual(v.again, { structuresJoined: 0, rowsFolded: 0, emptyGroupRewritten: 0 });
    assert.deepEqual(v.ids, [1000000000001, 1000000000002]);
    assert.ok(!v.keys.some(key => key.startsWith(`structures${SEP}`)));
  });
  test("bite: join-structure-rows aborts unchanged on torn rows and id mismatch, refuses protected folders", () => {
    const v = run("joinTorn");
    assert.match(v.error, /\btorn\b/i);
    assert.equal(v.rowsAfter, v.rowsBefore);
    assert.match(v.mismatch, /differ/);
    assert.equal(v.rows2After, v.rows2Before);
    assert.equal(v.protected, true);
  });
  test("zero structures: the empty {} group row becomes [] and converts; second run is a no-op", () => {
    const v = run("zeroStructures");
    assert.equal(v.error, undefined, v.error);
    assert.deepEqual(v.skeleton, {}, "LU really stores {} for an empty split group");
    assert.deepEqual(v.done, { structuresJoined: 0, rowsFolded: 0, emptyGroupRewritten: 1 });
    assert.deepEqual(v.again, { structuresJoined: 0, rowsFolded: 0, emptyGroupRewritten: 0 });
    assert.deepEqual(v.after, []);
    assert.equal(v.equal, true);
    assert.match(v.refusedUntouched, /Invalid structure_collection field or shape/, "bite: the untouched {} copy is refused");
  });
  test("bite: an incomplete _splitStorage manifest aborts the join unchanged and fails the typed read", () => {
    const tool = run("incomplete:tool");
    assert.match(tool.error, /\bincomplete legacy structure split save\b/i);
    assert.equal(tool.rowsAfter, tool.rowsBefore);
    assert.match(run("incomplete:store").error, /incomplete split save/);
  });
  test("typed structures table: runtime store writes the stock whole-root array, caller still sees ids", () => {
    const v = run("typedStore:true");
    assert.equal(v.error, undefined, v.error);
    assert.equal(v.ok, true);
    assert.deepEqual([...v.keyed].sort(), ["1000000000001", "1000000000002"]);
    assert.deepEqual(v.writes.map(w => [w.path, w.isArray]), [["/", false]]);
    assert.equal(Array.isArray(v.rootAfter.structures), true);
  });
  test("bite: untyped table keeps LU's entity-row writes (typed branch is what changes the shape)", () => {
    const v = run("typedStore:false");
    assert.equal(v.error, undefined, v.error);
    assert.ok(v.writes.some(w => w.path.startsWith("/structures")), JSON.stringify(v.writes));
    assert.equal(Array.isArray(v.rootAfter.structures), false, "LU split layout keeps the keyed object");
  });
}
