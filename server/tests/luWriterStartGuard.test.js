"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const store = require("../src/gameStore/sqliteStore");
const guard = require("../src/_secondary/luWriterStartGuard");

const OWNERS = `CREATE TABLE _persistence_owners (owner_role TEXT PRIMARY KEY,epoch INTEGER NOT NULL,
  instance_id TEXT NOT NULL,active INTEGER NOT NULL,exclusive INTEGER NOT NULL,lease_expires_at INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,released_at TEXT)`;

function fixture(t) {
  store.close();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-writer-admission-"));
  const file = path.join(root, "data", "world.sqlite");
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, file };
}
function raw(f, sql = "") {
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  const db = new Database(f.file);
  try { db.exec(`CREATE TABLE business (key TEXT PRIMARY KEY,json TEXT NOT NULL); INSERT INTO business VALUES ('player','"progress"')`); if (sql) db.exec(sql); }
  finally { db.close(); }
}
function edit(file, apply) {
  const db = new Database(file);
  try { return apply(db); } finally { db.close(); }
}
function journal(f, text = '{"op":"restore"}') {
  const file = path.join(f.root, guard.JOURNAL_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  return file;
}
function bytes(file) {
  return Object.fromEntries(["", "-wal"].map(suffix => [suffix,
    fs.existsSync(file + suffix) ? crypto.createHash("sha256").update(fs.readFileSync(file + suffix)).digest("hex") : null]));
}

test("the writer admission helper imports only core filesystem/path dependencies", () => {
  const result = spawnSync(process.execPath, ["-e", `
    const Module=require('node:module'),load=Module._load;
    Module._load=function(name,...args){if(!['node:fs','node:path',process.argv[1]].includes(name))throw Error('unexpected '+name);return load.call(this,name,...args)};
    require(process.argv[1]);
  `, require.resolve("../src/_secondary/luWriterStartGuard")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("a present journal refuses before a new SQLite file or data directory is created", (t) => {
  const f = fixture(t); journal(f);
  assert.throws(() => store.init(f.file, { backgroundCheckpoint: false }), { code: "LU_UPDATE_IN_PROGRESS" });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(fs.existsSync(path.dirname(f.file)), false);
});

for (const text of ['{"op":"restore"}', "{ malformed"]) {
  test(`a process initialized before journal publication cannot acquire even after old maintenance expires: ${text}`, (t) => {
    const f = fixture(t); raw(f);
    const connection = store.init(f.file, { backgroundCheckpoint: false });
    edit(f.file, (db) => db.prepare("INSERT INTO _persistence_owners VALUES ('maintenance',1,'old',1,1,1,'old',NULL)").run());
    journal(f, text);
    const before = bytes(f.file), inspect = guard.assertLuWriterStartAllowed;
    let insideTransaction = false;
    t.mock.method(guard, "assertLuWriterStartAllowed", (options) => {
      insideTransaction = connection.inTransaction;
      return inspect(options);
    });
    assert.throws(() => store.acquirePersistenceOwner("world", "stalled-node", { forceExclusive: true }), { code: "LU_UPDATE_IN_PROGRESS" });
    assert.equal(insideTransaction, true, "the decisive admission check is under BEGIN IMMEDIATE");
    assert.deepEqual(bytes(f.file), before, "database and WAL bytes remain unchanged");
  });
}

test("a restored DB without the prior owner rows still refuses a stalled writer", (t) => {
  const f = fixture(t); raw(f);
  store.init(f.file, { backgroundCheckpoint: false });
  edit(f.file, (db) => db.exec("DELETE FROM _persistence_owners"));
  journal(f);
  const before = bytes(f.file);
  assert.throws(() => store.acquirePersistenceOwner("world", "resumed"), { code: "LU_UPDATE_IN_PROGRESS" });
  assert.deepEqual(bytes(f.file), before);
});

test("a journal published while SQLite init waits is rechecked inside the DDL transaction", (t) => {
  const f = fixture(t); raw(f);
  const original = Database.prototype.transaction;
  let entered = 0;
  t.mock.method(Database.prototype, "transaction", function(callback) {
    return original.call(this, function(...args) {
      if (++entered === 2) journal(f); // admission completed, DDL writer lock obtained
      return callback.apply(this, args);
    });
  });
  assert.throws(() => store.init(f.file, { backgroundCheckpoint: false }), { code: "LU_UPDATE_IN_PROGRESS" });
  assert.equal(entered, 2);
  edit(f.file, (db) => {
    const metadata = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('_migrations','_persistence_owners','_persistence_outbox')").all();
    assert.deepEqual(metadata, [], "neither the migration marker nor persistence schemas were created");
  });
});

test("shared-schema upgrades run under the same startup transaction as the journal check", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.file), { recursive: true });
  edit(f.file, (db) => require("../src/gameStore/shared-schema/install").installSharedSchema(db));
  const upgrades = require("../src/gameStore/shared-schema/upgrades");
  const apply = upgrades.applySharedSchemaUpgrades;
  let called = false;
  t.mock.method(upgrades, "applySharedSchemaUpgrades", (connection, Driver) => {
    assert.equal(connection.inTransaction, true);
    called = true;
    return apply(connection, Driver);
  });
  const connection = store.init(f.file, { backgroundCheckpoint: false });
  assert.equal(called, true);
  assert.equal(connection.pragma("quick_check", { simple: true }), "ok");
});

test("live exclusive maintenance blocks init before WAL or schema changes", (t) => {
  const f = fixture(t); raw(f, OWNERS);
  edit(f.file, (db) => db.prepare("INSERT INTO _persistence_owners VALUES ('maintenance',1,'updater',1,1,?,'now',NULL)").run(Date.now() + 600000));
  const before = bytes(f.file);
  assert.throws(() => store.init(f.file, { backgroundCheckpoint: false }), { code: "PERSISTENCE_OWNER_CONFLICT" });
  assert.deepEqual(bytes(f.file), before);
  edit(f.file, (db) => assert.equal(db.pragma("journal_mode", { simple: true }), "delete"));
});

test("maintenance acquired after initial admission is checked again before schema DDL", (t) => {
  const f = fixture(t); raw(f, OWNERS);
  const original = Database.prototype.transaction;
  let entered = 0;
  t.mock.method(Database.prototype, "transaction", function(callback) {
    const connection = this;
    return original.call(this, function(...args) {
      if (++entered === 2) connection.prepare("INSERT INTO _persistence_owners VALUES ('maintenance',1,'arrived',1,1,?,'now',NULL)").run(Date.now() + 600000);
      return callback.apply(this, args);
    });
  });
  assert.throws(() => store.init(f.file, { backgroundCheckpoint: false }), { code: "PERSISTENCE_OWNER_CONFLICT" });
  edit(f.file, (db) => {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='_migrations'").get(), undefined);
    assert.equal(db.prepare("SELECT count(*) AS n FROM _persistence_owners").get().n, 0, "the failed DDL transaction rolled back");
  });
});

test("normal shared worker roles initialize and claim without an update journal", (t) => {
  const f = fixture(t); raw(f, OWNERS);
  edit(f.file, (db) => db.prepare("INSERT INTO _persistence_owners VALUES ('world',1,'world-peer',1,0,?,'now',NULL)").run(Date.now() + 600000));
  store.init(f.file, { backgroundCheckpoint: false });
  const owner = store.acquirePersistenceOwner("scheduler", "shared-worker");
  assert.equal(owner.ownerRole, "scheduler");
  assert.deepEqual(store.loadExistingTableObject("business"), { player: "progress" });
});

test("expired-owner reclaim cannot resurrect a writer across a journal or another maintenance owner", (t) => {
  const f = fixture(t); raw(f);
  store.init(f.file, { backgroundCheckpoint: false });
  const owner = store.acquirePersistenceOwner("world", "old-world");
  edit(f.file, (db) => db.exec("UPDATE _persistence_owners SET lease_expires_at=1 WHERE owner_role='world'"));
  const file = journal(f), before = bytes(f.file);
  assert.throws(() => store.reclaimPersistenceOwnerIfUnclaimed(owner), { code: "LU_UPDATE_IN_PROGRESS" });
  assert.deepEqual(bytes(f.file), before);
  fs.unlinkSync(file);
  edit(f.file, (db) => db.prepare("INSERT INTO _persistence_owners VALUES ('maintenance',1,'updater',1,1,?,'now',NULL)").run(Date.now() + 600000));
  const fenced = bytes(f.file);
  assert.throws(() => store.reclaimPersistenceOwnerIfUnclaimed(owner), { code: "PERSISTENCE_OWNER_CONFLICT" });
  assert.deepEqual(bytes(f.file), fenced);
});

test("readonly SQLite opens remain available during an unfinished update", (t) => {
  const f = fixture(t); raw(f); journal(f, "{ malformed");
  const before = bytes(f.file);
  store.init(f.file, { readOnly: true });
  assert.deepEqual(store.loadExistingTableObject("business"), { player: "progress" });
  store.close();
  assert.deepEqual(bytes(f.file), before);
});

test("writer admission checks the actual install journal even for an external database", (t) => {
  const install = fixture(t), external = fixture(t); raw(external); journal(install);
  assert.throws(() => guard.assertLuWriterStartAllowed({ dbPath: external.file, installRoot: install.root }), { code: "LU_UPDATE_IN_PROGRESS" });
});

for (const where of ["lexical", "canonical"]) {
  test(`writer admission checks ${where} ancestors of a linked database path`, (t) => {
    const alias = fixture(t), actual = fixture(t); raw(actual);
    const link = path.join(alias.root, "linked-data");
    fs.symlinkSync(path.dirname(actual.file), link, process.platform === "win32" ? "junction" : "dir");
    journal(where === "lexical" ? alias : actual);
    assert.throws(() => guard.assertLuWriterStartAllowed({ dbPath: path.join(link, path.basename(actual.file)), installRoot: alias.root }), { code: "LU_UPDATE_IN_PROGRESS" });
  });
}

test("an uninspectable journal path fails closed", (t) => {
  const f = fixture(t); raw(f);
  const target = path.join(f.root, guard.JOURNAL_REL), original = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (file === target) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return original(file, ...args);
  });
  assert.throws(() => guard.assertLuWriterStartAllowed({ dbPath: f.file, installRoot: f.root }), { code: "LU_WRITER_START_UNREADABLE" });
});

test("a directory at the journal path is an unfinished operation, not an absent file", (t) => {
  const f = fixture(t); raw(f);
  fs.mkdirSync(path.join(f.root, guard.JOURNAL_REL), { recursive: true });
  assert.throws(() => guard.assertLuWriterStartAllowed({ dbPath: f.file, installRoot: f.root }), { code: "LU_UPDATE_IN_PROGRESS" });
});

test("steady journaled writes and ordinary lease renewal do not poll filesystem admission", (t) => {
  const f = fixture(t); raw(f);
  store.init(f.file, { backgroundCheckpoint: false });
  const owner = store.acquirePersistenceOwner("world", "running");
  t.mock.method(guard, "assertLuWriterStartAllowed", () => assert.fail("steady writes must not repeat startup filesystem checks"));
  const operation = store.enqueuePersistenceOperation("npcRuntimeState", [["saved", '{"progress":1}']], [], owner);
  store.applyPersistenceOperation(operation.operationId, "npcRuntimeState", owner);
  store.acknowledgePersistenceOperation(operation.operationId, "npcRuntimeState", owner);
  store.renewPersistenceOwner(owner);
});
