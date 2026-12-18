// Port 261126.2 (R7d): the converter's row-group loop meets the 4b-joined `structures` array row.
// R7c's sqliteStore lists structures as a row group, so convertTable demanded an object wrapper and threw
// "Expected an object in structures[structures]" on the array row join-structure-rows.js leaves (G1-A 28 Nov 21:06).
// Red on 3f2c32d2b (export only), green with the converter using the shared-layout group map (rowGroupsForLayout(table, true)).
"use strict";

require("./helpers/isolatedGameStore");

const assert = require("node:assert/strict");
const test = require("node:test");
const Database = require("better-sqlite3");

const ISO = "2026-11-28T00:00:00.000Z";

function legacyStructuresDb(wrapperJson) {
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  // structures refers to inventory/killmail views: install the typed tables before it, then a legacy structures table.
  for (const [name, file] of TYPED_TABLES) { if (name === "structures") break; installRuntimeTable(db, name, file); }
  db.exec('CREATE TABLE "structures" (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
  db.prepare('INSERT INTO "structures"(key, json) VALUES (?, ?)').run("_meta", JSON.stringify({ nextStructureID: 1000000000003, generatedAt: ISO, lastUpdatedAt: ISO }));
  db.prepare('INSERT INTO "structures"(key, json) VALUES (?, ?)').run("structures", wrapperJson);
  return db;
}

function convertWithCareerPlan(db, table, schemaFile) {
  const { convertTable } = require("../src/gameStore/migrateSharedStore");
  const careerSaveRetirement = require("../src/gameStore/careerSaveRetirement");
  return convertTable(db, table, schemaFile, [], [], [], careerSaveRetirement.prepare(() => []));
}

const JOINED = JSON.stringify([
  { structureID: 1000000000001, typeID: 35833, solarSystemID: 30000144, ownerCorpID: 98000001, name: "Alpha" },
]);

test("convertTable: the 4b-joined structures array row converts (R7c row-group list must not reject it)", () => {
  const { convertTable } = require("../src/gameStore/migrateSharedStore");
  const db = legacyStructuresDb(JOINED);
  const n = convertWithCareerPlan(db, "structures", "structureSchema.js");
  assert.equal(n, 2, "_meta row + the one whole-root structures row");
  assert.equal(JSON.parse(db.prepare('SELECT json FROM "structures" WHERE key = ?').get("structures").json).length, 1);
});

test("convertTable: a zero-structure [] row (4b emptyGroupRewritten) converts too", () => {
  const { convertTable } = require("../src/gameStore/migrateSharedStore");
  assert.equal(convertWithCareerPlan(legacyStructuresDb("[]"), "structures", "structureSchema.js"), 2);
});

// R28 row (a): what LU itself leaves in a legacy store (skeleton `{}` + one row per structure + the split manifest) -> 4b -> converter.
function luSplitDb() {
  const db = legacyStructuresDb("{}");
  const insert = db.prepare('INSERT INTO "structures"(key, json) VALUES (?, ?)');
  insert.run(`structures\u001f1000000000001`, JSON.stringify({ structureID: 1000000000001, typeID: 35833, solarSystemID: 30000144, ownerCorpID: 98000001, name: "Alpha" }));
  insert.run("_splitStorage", JSON.stringify({ status: "complete", storageSchemaVersion: 1 }));
  return db;
}

test("legacy split structure + manifest: through the 4b join the converter takes it; WITHOUT the join it is refused (bite)", () => {
  const { convertTable } = require("../src/gameStore/migrateSharedStore");
  const { join } = require("../../tools/xeve-port/join-structure-rows");
  assert.throws(() => convertWithCareerPlan(luSplitDb(), "structures", "structureSchema.js"), /Invalid structure_collection field or shape|Unrecognized structures record key|Cannot convert structures/);
  const db = luSplitDb();
  join(db, { write: true });
  assert.equal(convertWithCareerPlan(db, "structures", "structureSchema.js"), 3, "_meta + _splitStorage + the whole-root structures row");
});

// R28 row (e): the converter splits by the shared layout's map; the runtime uses that same map on the shared store it opens.
test("converter group map === runtime group map on a shared store, for every typed table", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "groupmap-"));
  const file = path.join(dir, "store.sqlite");
  const seed = new Database(file);
  seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`);
  seed.close();
  sqliteStore.init(file);
  t.after(() => { sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.ok(TYPED_TABLES.size > 100, "TYPED_TABLES is a Map");
  for (const [table] of TYPED_TABLES) {
    assert.deepStrictEqual(sqliteStore.rowGroupsForLayout(table, true), sqliteStore.rowGroupsFor(table), table);
  }
  assert.equal(sqliteStore.rowGroupsFor("structures"), null);
});
