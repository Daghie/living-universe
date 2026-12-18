// Port 261126.2 (R7d, design A): on a shared-schema store `structures` is the stock whole-root array row in the RUNTIME as well
// as in the converter. R7c's ROW_GROUPS lists it as a group, so assembleFromRows read the array row as {} (all structures lost).
// Red on 3f2c32d2b: rowGroupsFor("structures") is ['structures'] on a shared store and the reload is {}. Legacy-layout stores keep the group.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("../src/gameStore/shared-schema/version");

const SEP = sqliteStore.ROW_KEY_SEP;
const ISO = "2026-11-28T00:00:00.000Z";
const root = (structures) => ({ _meta: { nextStructureID: 1000000000003, generatedAt: ISO, lastUpdatedAt: ISO }, structures });
const LIST = [
  { structureID: 1000000000001, typeID: 35833, solarSystemID: 30000144, ownerCorpID: 98000001, name: "Alpha" },
  { structureID: 1000000000002, typeID: 35832, solarSystemID: 30000142, ownerCorpID: 98000001, name: "Beta" },
];

function open(t, shared) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "structrt-"));
  const file = path.join(dir, "store.sqlite");
  const seed = new Database(file);
  if (shared) {
    seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
    for (const [name, schema] of TYPED_TABLES) { installRuntimeTable(seed, name, schema); if (name === "structures") break; }
  }
  seed.close();
  sqliteStore.init(file);
  t.after(() => { sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
}

function saveRoot(doc) {
  const rows = sqliteStore.explodeToRows("structures", doc);
  sqliteStore.applyDirectBatch("structures", Object.entries(rows).map(([k, v]) => [k, JSON.stringify(v)]), []);
}

test("shared-schema store: structures is not a row group; array root saves, reloads and re-saves equal", (t) => {
  open(t, true);
  assert.equal(sqliteStore.rowGroupsFor("structures"), null);
  saveRoot(root(LIST));
  const loaded = sqliteStore.loadExistingTableObject("structures");
  assert.deepStrictEqual(loaded, root(LIST));
  saveRoot(loaded);
  assert.deepStrictEqual(sqliteStore.loadExistingTableObject("structures"), root(LIST), "save + reload equal");
});

test("shared-schema store: zero structures round-trips as []", (t) => {
  open(t, true);
  saveRoot(root([]));
  assert.deepStrictEqual(sqliteStore.loadExistingTableObject("structures"), root([]));
});

test("legacy-layout store: the LU structures group and its entity rows are unchanged", (t) => {
  open(t, false);
  assert.deepStrictEqual(sqliteStore.rowGroupsFor("structures"), ["structures"]);
  const keyed = root({ 1000000000001: LIST[0], 1000000000002: LIST[1] });
  const rows = sqliteStore.explodeToRows("structures", keyed);
  assert.deepStrictEqual(rows.structures, {});
  assert.ok(Object.hasOwn(rows, `structures${SEP}1000000000001`));
  assert.deepStrictEqual(sqliteStore.assembleFromRows("structures", rows), keyed);
});
