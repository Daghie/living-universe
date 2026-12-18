"use strict";
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { convertTable } = require("../src/gameStore/migrateSharedStore");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { miningSchemas } = require("../src/gameStore/shared-schema/miningSchemas");
const { applySharedSchemaUpgrades } = require("../src/gameStore/shared-schema/upgrades");
const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
const careerSaveRetirement = require("../src/gameStore/careerSaveRetirement");

// convertTable's last argument is the career-retirement plan the conversion path now builds
// (careerSaveRetirement prepare). These rows are not career tables, so an empty plan keeps the
// row untouched while the shared signature gets a real plan.
function careerPlan() { return careerSaveRetirement.prepare(() => []); }

const sep = "\x1f";
const wrappers = [
  ["npcWrecks", "fitLosses"],
  ["npcWrecks", "fitSalvagePending"],
  ["npcRuntimeControllers", "assignedProjections"],
];

function legacy(t, name, rows) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE ${name}(key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO ${name}(key,json) VALUES (?,?)`);
  for (const [key, json] of rows) insert.run(key, json);
  return db;
}

test("v35 reports each recognized empty legacy wrapper and keeps the supported group", t => {
  for (const [table, key] of wrappers) {
    const rows = [[key, "{ \n\t }"]];
    if (table === "npcRuntimeControllers") rows.push(["controllers", "{}"]);
    const db = legacy(t, table, rows);
    installRuntimeTable(db, "npcEntities", TYPED_TABLES.get("npcEntities"));
    const removed = [];
    convertTable(db, table, TYPED_TABLES.get(table), [], [], removed, careerPlan());
    assert.deepEqual(removed, [{ table, key }]);
    assert.equal(db.prepare(`SELECT key FROM ${table} WHERE key=?`).get(key), undefined);
    if (table === "npcRuntimeControllers") assert.equal(db.prepare(`SELECT json FROM ${table} WHERE key='controllers'`).get()?.json, "{}");
  }
});

test("v35 refuses a nonempty or non-object legacy wrapper and its persisted descendants", t => {
  for (const [table, key] of wrappers) {
    for (const rows of [[[key, '{"amount":1}']], [[key, "[]"]], [[key, "{"]],
      [[key, "{}"], [key + sep + "42", '{"itemID":42}']], [[key + sep + "42", "{}"]]]) {
      const db = legacy(t, table, rows);
      const removed = [];
      assert.throws(() => convertTable(db, table, TYPED_TABLES.get(table), [], [], removed, careerPlan()), /obsolete group contains saved data/);
      assert.deepEqual(removed, []);
      assert.deepEqual(db.prepare(`SELECT key,json FROM ${table} ORDER BY key`).raw().all(), rows);
    }
  }
});

const oldCommit = { status: "completed", actorID: 2129000017, cycleMs: 2000,
  previousState: { remainingQuantity: 420 }, state: { remainingQuantity: 210 },
  cargo: { commandID: "issued:1", cargoID: 42, expectedRevision: 3 } };
const complete = { ...oldCommit, custodyVersion: 1, producerKey: "issued:1",
  custodyOwner: { corporationID: 98000002, opID: "98000002-4", characterID: 2129000017 },
  nativeOwnerInstanceID: "fixture:owner", extractionFingerprint: '{"operation":"issued:1"}', custodyAcknowledged: true };

function cargoCommit(db, key) {
  return JSON.parse(db.prepare("SELECT json FROM miningCargoCommits WHERE key=?").get(key).json);
}

test("legacy conversion keeps all custody fields and their exact types", t => {
  const rows = [["old", JSON.stringify(oldCommit)], ["acknowledged", JSON.stringify(complete)],
    ["explicit", JSON.stringify({ ...complete, custodyOwner: null, custodyAcknowledged: false })]];
  const db = legacy(t, "miningCargoCommits", rows);
  assert.equal(convertTable(db, "miningCargoCommits", TYPED_TABLES.get("miningCargoCommits"), [], [], [], careerPlan()), rows.length);
  for (const [key, json] of rows) assert.deepEqual(cargoCommit(db, key), JSON.parse(json));
});

test("an existing v35 root gains custody columns without changing old presence bits", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.pragma("foreign_keys = ON");
  db.exec(miningSchemas.miningCargoCommits());
  db.prepare("INSERT INTO miningCargoCommits(key,json) VALUES (?,?)").run("old", JSON.stringify(oldCommit));

  // Recreate the shipped v35 column set while keeping its persisted rows and masks.
  const views = db.prepare("SELECT type,name FROM sqlite_schema WHERE type IN ('view','trigger') ORDER BY rowid DESC").all();
  for (const { type, name } of views) db.exec(`DROP ${type} IF EXISTS "${name}"`);
  for (const column of ["custody_version", "producer_key", "custody_owner_json", "native_owner_instance_id",
    "extraction_fingerprint", "custody_acknowledged"]) db.exec(`ALTER TABLE mining_cargo_commits DROP COLUMN ${column}`);

  assert.equal(applySharedSchemaUpgrades(db, Database).miningCargoCustodyColumns, true);
  assert.deepEqual(cargoCommit(db, "old"), oldCommit);
  db.prepare("INSERT INTO miningCargoCommits(key,json) VALUES (?,?)").run("new", JSON.stringify(complete));
  assert.deepEqual(cargoCommit(db, "new"), complete);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.equal(applySharedSchemaUpgrades(db, Database).miningCargoCustodyColumns, false);
  assert.deepEqual(cargoCommit(db, "new"), complete);
});
