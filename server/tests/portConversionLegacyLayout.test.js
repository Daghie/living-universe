"use strict";
require("./helpers/isolatedGameStore");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { migrateSharedStore } = require("../src/gameStore/migrateSharedStore");
const { joinLegacyMining, joinLegacyStructures } = require("../src/gameStore/legacySharedLayout");
const { chunkRowKey, SEP, specFor, splitRecord } = require("../src/gameStore/rowSubsplit");
const { upgradeLegacySave } = require("../../tools/Maintenance/upgrade-legacy-save");
const { acquireRunLock, runLockPath } = require("../../tools/lu-update/backup");
const { clearState, writeState } = require("../../tools/lu-update/state");
const { SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");

const setupScript = require.resolve("../../tools/Maintenance/upgrade-legacy-save");

const mining = "miningRuntimeState";
const systems = "systems";
const sysID = "30000012";
const sysKey = systems + SEP + sysID;
const rock = { version: 1, entityID: 32, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s",
  yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 100, remainingQuantity: 90, originalRadius: 10 };
const miningRecord = { entities: { 32: rock }, virtualMiningTransactions: { "tx-1": { quantity: 3 } } };
const structure = { structureID: 1000000000001, typeID: 35833, solarSystemID: 30000144, ownerCorpID: 98000001, name: "Alpha" };

function saveRows(db, table, rows) {
  db.exec(`CREATE TABLE ${table} (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO ${table} VALUES (?,?)`);
  for (const [key, data] of rows) insert.run(key, JSON.stringify(data));
}

function fixture(t, { managed = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = managed ? path.join(root, "_local", "gameStore") : root;
  if (managed) fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "gamestore.sqlite");
  const db = new Database(file);
  try {
    db.exec("CREATE TABLE _migrations(table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
    const { remainder, chunks } = splitRecord(specFor(mining, systems), miningRecord);
    saveRows(db, mining, [[systems, {}], [sysKey, remainder],
      ...chunks.map(chunk => [chunkRowKey(systems, sysID, chunk.field, chunk.bucket), chunk.value])]);
    saveRows(db, "structures", [["structures", {}], ["structures" + SEP + structure.structureID, structure],
      ["_splitStorage", { storageSchemaVersion: 1, status: "complete", countsAuthoritative: true, structuresCount: 1 }]]);
  } finally { db.close(); }
  return { root, folder, file };
}

function assertConverted(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
    assert.deepEqual(JSON.parse(db.prepare(`SELECT json FROM ${mining} WHERE key=?`).get(sysKey).json), miningRecord);
    assert.deepEqual(JSON.parse(db.prepare("SELECT json FROM structures WHERE key='structures'").get().json), [structure]);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${mining} WHERE key LIKE ?`).get(sysKey + SEP + "%").n, 0);
  } finally { db.close(); }
}

test("direct conversion normalizes the verified staging copy and publishes the original structures and mining rows", async t => {
  const { folder, file } = fixture(t);
  const original = fs.readFileSync(file);
  const output = path.join(folder, "converted.sqlite");
  const result = await migrateSharedStore(file, output);
  assert.deepEqual(result.normalizedLegacyLayout, {
    structures: { structuresJoined: 1, rowsFolded: 1, emptyGroupRewritten: 0 },
    mining: { systemsJoined: 1, chunkRowsFolded: 2, idsMoved: 2 },
  });
  assertConverted(output);
  assert.deepEqual(fs.readFileSync(file), original);
});

test("Setup uses the same normalizers and retains a byte-exact legacy backup", async t => {
  const { folder, file } = fixture(t);
  const original = fs.readFileSync(file);
  const upgraded = await upgradeLegacySave(folder, { log() {} });
  assert.equal(upgraded.status, "upgraded");
  assertConverted(file);
  assert.deepEqual(fs.readFileSync(path.join(upgraded.backupDir, "gamestore.sqlite")), original);
  assert.equal((await upgradeLegacySave(folder, { log() {} })).status, "current");
});

function runSetup(folder, ...args) {
  const result = spawnSync(process.execPath, [setupScript, "--store-root", folder, ...args], { encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  return result;
}

test("LU update owner excludes native Setup through the direct store and a junction alias", t => {
  const { root, folder, file } = fixture(t, { managed: true });
  const original = fs.readFileSync(file);
  const alias = path.join(root, "store-alias");
  fs.symlinkSync(folder, alias, process.platform === "win32" ? "junction" : "dir");
  const owner = acquireRunLock(root, { command: "update" });
  assert(owner.ok);
  try {
    assert.equal(runSetup(folder, "--check").status, 3);
    for (const store of [folder, alias]) {
      const result = runSetup(store);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /Another backup, restore or update is running/);
      assert.deepEqual(fs.readdirSync(folder), [path.basename(file)]);
      assert.deepEqual(fs.readFileSync(file), original);
    }
  } finally { owner.release(); }
});

test("Setup excludes LU mutations before its own swap marker, then releases the run lock", async t => {
  const { root, folder, file } = fixture(t, { managed: true });
  const original = fs.readFileSync(file);
  const probe = `const lock = require(process.argv[1]).acquireRunLock(process.argv[2], { command: 'restore' });
    if (lock.ok) lock.release();
    process.stdout.write(JSON.stringify(lock.ok ? { ok: true } : lock.refusals[0]));`;
  const result = await upgradeLegacySave(folder, { log(line) {
    if (!line.startsWith("Converting ")) return;
    assert.equal(fs.existsSync(path.join(folder, "gamestore.setup-swap.json")), false);
    const child = spawnSync(process.execPath, ["-e", probe, require.resolve("../../tools/lu-update/backup"), root],
      { encoding: "utf8", timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).code, "RUN_IN_PROGRESS");
  } });
  assert.equal(result.status, "upgraded");
  assertConverted(file);
  assert.deepEqual(fs.readFileSync(path.join(result.backupDir, "gamestore.sqlite")), original);
  assert.equal(fs.existsSync(runLockPath(root)), false);
});

test("Setup leaves the live path absent and reports LU recovery for an interrupted restore", t => {
  const { root, folder, file } = fixture(t, { managed: true });
  const preserved = path.join(root, "old.sqlite");
  fs.renameSync(file, preserved);
  const original = fs.readFileSync(preserved);
  writeState(root, { op: "restore", phase: "swap", installRoot: root });
  try {
    for (const args of [["--check"], []]) {
      const result = runSetup(folder, ...args);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /LU.*restore.*did not finish/);
      assert.match(result.stderr, /lu-update\.js recover/);
      assert.deepEqual(fs.readdirSync(folder), []);
      assert.deepEqual(fs.readFileSync(preserved), original);
      assert.equal(fs.existsSync(runLockPath(root)), false);
    }
  } finally { clearState(root); }
});

test("a competing chunk refuses in the migration transaction and publishes nothing", async t => {
  const { folder, file } = fixture(t);
  const db = new Database(file);
  try {
    db.prepare(`UPDATE ${mining} SET json=? WHERE key=?`).run(JSON.stringify(miningRecord), sysKey);
  } finally { db.close(); }
  const original = fs.readFileSync(file);
  const output = path.join(folder, "converted.sqlite");
  await assert.rejects(migrateSharedStore(file, output), /chunks compete with unsplit/);
  assert.deepEqual(fs.readdirSync(folder), ["gamestore.sqlite"]);
  assert.deepEqual(fs.readFileSync(file), original);
});

test("the standalone normalizers refuse unknown or misplaced chunks and torn structures without writing", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const chunk = chunkRowKey(systems, sysID, "entities", "2");
  saveRows(db, mining, [[sysKey, { entities: { __rowSplit: 1 } }], [chunk, { 32: rock }]]);
  assert.throws(() => joinLegacyMining(db, { write: true }), /invalid chunk contents or bucket/);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${mining}`).get().n, 2);
  const unknown = chunkRowKey(systems, sysID, "elsewhere", "2");
  db.prepare(`UPDATE ${mining} SET key=? WHERE key=?`).run(unknown, chunk);
  assert.throws(() => joinLegacyMining(db, { write: true }), /unrecognized chunk key/);

  saveRows(db, "structures", [["structures", {}], ["_splitStorage", {
    status: "complete", countsAuthoritative: true, structuresCount: 1,
  }]]);
  assert.throws(() => joinLegacyStructures(db, { write: true }), /count disagrees/);
  assert.equal(db.prepare("SELECT json FROM structures WHERE key='structures'").get().json, "{}");
});
