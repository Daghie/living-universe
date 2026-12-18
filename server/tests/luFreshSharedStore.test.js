"use strict";

// r3 fresh-world guard. Stock startup (server/index.js prepareSharedStore, CreateDatabase) creates
// an EMPTY typed gamestore.sqlite before LU's start guard runs, so a new world is an untouched
// file, not a missing one. These rows use this tree's real guard, contract and shared schema on
// disposable stores in the temp dir; no gameStore runtime, played world or install is opened.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const Database = require("better-sqlite3");
const guard = require("../../tools/lu-update/guard");
const levels = require("../../tools/lu-update/worldLevel");
const worldUpgrade = require("../../tools/lu-update/worldUpgrade");
const luUpdateGuard = require("../src/_secondary/luUpdateGuard");
const { installSharedSchema } = require("../src/gameStore/shared-schema/install");

const ROOT = path.resolve(__dirname, "..", "..");

function newStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fresh-shared-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "gamestore.sqlite");
  // The same call stock startup makes for a missing store.
  const db = new Database(file);
  try { db.pragma("foreign_keys = ON"); installSharedSchema(db); } finally { db.close(); }
  return file;
}
function edit(file, apply) {
  const db = new DatabaseSync(file);
  try { return apply(db); } finally { db.close(); }
}
function hash(file) { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function check(file) { return guard.checkServerStart({ installRoot: ROOT, worldPath: file }); }
// Put one row into whichever typed table accepts a synthesized one: any data at all makes a world "played".
function insertOneRow(file) {
  return edit(file, (db) => {
    db.exec("PRAGMA foreign_keys=OFF");
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    for (const { name } of tables) {
      const cols = db.prepare(`PRAGMA table_info("${name}")`).all().filter((c) => !c.pk || c.type.toUpperCase() !== "INTEGER");
      const sql = `INSERT INTO "${name}" (${cols.map((c) => `"${c.name}"`).join(",")}) VALUES (${cols.map((c) => (/INT|REAL|NUM/i.test(c.type) ? "0" : "'x'")).join(",")})`;
      try { db.exec(sql); return name; } catch { /* CHECK / NOT NULL: next table */ }
    }
    throw new Error("no table accepted a synthesized row");
  });
}
function refusal(f) { try { f(); } catch (error) { return error; } return null; }

test("an untouched stock-created typed store is a new world: guard says fresh, writes nothing", (t) => {
  const file = newStore(t), before = hash(file);
  assert.equal(levels.sharedSchemaOf(ROOT).schemaVersion > 0, true, "this tree writes a shared schema");
  const result = check(file);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.fresh, true);
  assert.equal(hash(file), before, "the early guard never repairs, stamps, migrates or resets a save");
});

test("first boot on the untouched store: enforceAtStart stamps the current level and identity; the next start is normal", (t) => {
  const file = newStore(t), exits = [], written = [];
  const started = luUpdateGuard.enforceAtStart(path.dirname(file), { installRoot: ROOT, exit: (c) => exits.push(c), write: (s) => written.push(s) });
  assert.deepEqual(exits, [], written.join(""));
  assert.equal(started.ok, true);
  assert.equal(started.initializedWorld.ok, true);
  const level = levels.checkWorldLevel({ dbPath: file });
  assert.equal(level.ok, true, level.message);
  assert.equal(level.worldLevel, level.codeLevel, "stamped at the release's level, not behind");
  assert.ok(level.worldLevel > 0);
  const again = check(file);
  assert.equal(again.ok, true, again.message);
  assert.equal(again.fresh, undefined, "a stamped world is an existing world from now on");
  assert.match(String(started.initializedWorld.worldId), /^[0-9a-f-]{36}$/);
});

test("a typed store holding any row is a played world: refused, never fresh, never stamped", (t) => {
  const file = newStore(t);
  const table = insertOneRow(file);
  const result = check(file);
  assert.equal(result.ok, false, `row in ${table}`);
  assert.equal(result.reason, "migration-required");
  assert.equal(result.fresh, undefined);
  assert.match(result.message, /behind this release's world-data level/);
  const error = refusal(() => worldUpgrade.initializeFreshWorld({ dbPath: file, codeRoot: ROOT }));
  assert.equal(error && error.code, "LU_WORLD_NOT_FRESH", "the initializer rechecks under its fence");
  const before = hash(file), exits = [];
  luUpdateGuard.enforceAtStart(path.dirname(file), { installRoot: ROOT, exit: (c) => exits.push(c), write: () => {} });
  assert.deepEqual(exits, [1]);
  assert.equal(hash(file), before, "a refused start changes nothing");
});

test("an existing LU-stamped world behind the code level is refused even when its tables are empty", (t) => {
  const file = newStore(t);
  edit(file, (db) => db.exec("CREATE TABLE _lu_world_level (id INTEGER PRIMARY KEY,level INTEGER NOT NULL,updated_at TEXT NOT NULL);" +
    "INSERT INTO _lu_world_level VALUES (1,0,'now')"));
  const before = hash(file), result = check(file);
  assert.equal(result.ok, false);
  assert.equal(result.fresh, undefined);
  assert.equal(hash(file), before);
});

test("an empty file, a wrong-schema store and a stock store without tables are not new worlds", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-fresh-shared-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const empty = path.join(dir, "empty.sqlite");
  fs.closeSync(fs.openSync(empty, "w"));
  const wrong = path.join(dir, "wrong.sqlite");
  edit(wrong, (db) => db.exec("CREATE TABLE a (x)"));
  const staleVersion = newStore(t);
  const known = levels.sharedSchemaOf(ROOT);
  edit(staleVersion, (db) => db.exec(`PRAGMA user_version=${known.schemaVersion - 1}`));
  for (const file of [empty, wrong, staleVersion]) {
    assert.equal(levels.isPristineSharedStore(new DatabaseSync(file, { readOnly: true }), ROOT), false, file);
    const result = check(file);
    assert.equal(result.fresh, undefined, file);
  }
});
