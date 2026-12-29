"use strict";

// World-data level and the ordered world migration runner (b23 update framework, spec s6, P4).
//
// The level is one integer per LU release, kept inside the world in `_lu_world_level` (one row).
// A world without that table is level 0. Steps live in tools/lu-update/migrations/NNNN-name.js:
//
//   module.exports = { level: 1, description: "...", check(db) {...}, apply(db) {...} };
//
// `check` is read-only and returns true / { ok: true } or { ok: false, reason }. `apply` runs in
// one transaction together with the record of the step in `_lu_world_steps`. Steps run in file
// order, only those above the world's level and up to the target, and each at most once.
// Start-time feature migrations stay where they are; a step is written only when start-time is not
// safe enough.
//
// The code's level is the highest step level shipped here. checkWorldLevel() is what the
// server-start guard (package P3) calls: a world above the code's level must not start.
//
// Only node:sqlite (built into Node), never better-sqlite3: this runs while node_modules may be
// half swapped. Reads open the world with readOnly: true.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { runStep } = require("./migrationTransaction");

const MIGRATIONS_DIR = path.join(__dirname, "migrations");
const WORLD_LEVEL_TABLE = "_lu_world_level";
const WORLD_STEPS_TABLE = "_lu_world_steps";
const STEP_FILE = /^(\d{4})-[A-Za-z0-9][A-Za-z0-9_-]*\.js$/;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Ordered step list from a folder. A missing folder has no steps.
function loadSteps(dir = MIGRATIONS_DIR) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const steps = [];
  const seen = new Map();
  for (const name of names.filter((n) => n.endsWith(".js")).sort()) {
    const match = STEP_FILE.exec(name);
    if (!match) throw fail("LU_MIGRATION_NAME", `Migration file ${name} must be named NNNN-name.js.`);
    const order = match[1];
    if (seen.has(order)) throw fail("LU_MIGRATION_NAME", `Migration files ${seen.get(order)} and ${name} share number ${order}.`);
    seen.set(order, name);
    const mod = require(path.join(dir, name));
    const id = name.slice(0, -3);
    if (!Number.isInteger(mod.level) || mod.level < 1) throw fail("LU_MIGRATION_LEVEL", `Migration ${id}: level must be a whole number, 1 or more.`);
    if (typeof mod.description !== "string" || !mod.description.trim()) throw fail("LU_MIGRATION_SHAPE", `Migration ${id} has no description.`);
    if (typeof mod.check !== "function" || typeof mod.apply !== "function") throw fail("LU_MIGRATION_SHAPE", `Migration ${id} needs check(db) and apply(db).`);
    if (mod.schemaTransitions !== undefined && (!Array.isArray(mod.schemaTransitions) || mod.schemaTransitions.length)) {
      throw fail("LU_SQL_SCHEMA_MIGRATION_UNSUPPORTED", `Migration ${id} declares a SQL schema change. This release has no end-to-end preservation proof for SQL schema changes.`);
    }
    const contentHash = require("./fileHash").sha256FileStream(path.join(dir, name));
    steps.push({ id, order: Number(order), level: mod.level, description: mod.description, check: mod.check, apply: mod.apply,
      contentHash, contract: mod.contract || null, preservation: mod.preservation || null });
  }
  for (let i = 1; i < steps.length; i += 1) {
    if (steps[i].level < steps[i - 1].level) {
      throw fail("LU_MIGRATION_LEVEL", `Migration ${steps[i].id} has level ${steps[i].level}, below ${steps[i - 1].id} (level ${steps[i - 1].level}); levels may not fall.`);
    }
  }
  return steps;
}

function codeWorldDataLevel(steps = loadSteps()) {
  return steps.reduce((max, s) => Math.max(max, s.level), 0);
}

// World FORMAT is a second axis next to the level: EveJS 261126.2 saves a "shared schema" store
// (SQLite application_id + user_version, typed tables, the old table names kept as views) and
// older builds do not refuse it - they reset it quietly. So a package that does not know the
// store's schema version must never be installed on it, and the server-start guard must refuse
// it. The version a tree knows is read from its shared-schema/version.js as text (no require:
// the tree may be a package that is not ours to execute).
const SHARED_VERSION_FILE = path.join("server", "src", "gameStore", "shared-schema", "version.js");

// { applicationId, schemaVersion } the tree at `root` writes; schemaVersion 0 = legacy store only.
function sharedSchemaOf(root) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, SHARED_VERSION_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { applicationId: null, schemaVersion: 0 };
    throw error;
  }
  const version = /\bSCHEMA_VERSION\s*=\s*(\d+)\s*;/.exec(text);
  const application = /\bAPPLICATION_ID\s*=\s*(0x[0-9a-fA-F]+|\d+)\s*;/.exec(text);
  if (!version || !application) throw fail("LU_SHARED_SCHEMA_UNREADABLE", `${SHARED_VERSION_FILE} in ${root} has no readable SCHEMA_VERSION / APPLICATION_ID.`);
  return { applicationId: Number(application[1]), schemaVersion: Number(version[1]) };
}

// { exists, shared, applicationId, userVersion } of a world file. Read-only; a missing world is
// { exists: false, shared: false }. "shared" = the application id is the shared-schema one.
function readWorldFormat(dbPath, sharedApplicationId) {
  if (!fs.existsSync(dbPath)) return { exists: false, shared: false, applicationId: 0, userVersion: 0 };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const applicationId = db.prepare("PRAGMA application_id").get().application_id;
    const userVersion = db.prepare("PRAGMA user_version").get().user_version;
    return { exists: true, shared: applicationId === sharedApplicationId, applicationId, userVersion };
  } finally {
    db.close();
  }
}

// null when the world may meet this tree; else { code, message }. `tree` = the code that would run
// the world (the install for the server-start guard, the package for an update).
function checkWorldFormat({ dbPath, tree }) {
  const known = sharedSchemaOf(tree);
  // Without a shared-schema version file the tree is a legacy build; the id to look for is the
  // one stock EveJS 261126.2 introduced.
  const world = readWorldFormat(dbPath, known.applicationId === null ? 0x45564744 : known.applicationId);
  if (!world.exists || !world.shared) return null;
  if (world.userVersion > known.schemaVersion) {
    return {
      code: "WORLD_FORMAT_NEWER",
      message: known.schemaVersion === 0
        ? `The world is a shared-schema save (schema ${world.userVersion}, EveJS 261126.2 or later); this version only knows the older save format and would reset it. Nothing was changed.`
        : `The world is a shared-schema save of schema ${world.userVersion}, but this version understands only up to schema ${known.schemaVersion}. Nothing was changed.`,
    };
  }
  return null;
}

// True only for a shared-schema store that stock startup (or CreateDatabase) has just created and
// nothing has written to: this tree's shared application id and schema version, no LU bookkeeping
// table, at least one table, and zero rows in every table. Such a file holds no save to preserve,
// so it is a new world exactly like a missing file. Anything else (an empty file, another schema,
// an LU stamp, one row anywhere) is not pristine and keeps the migrate-first rules. Read-only.
function isPristineSharedStore(db, tree) {
  const known = sharedSchemaOf(tree);
  if (!known.schemaVersion || known.applicationId === null) return false;
  if (db.prepare("PRAGMA application_id").get().application_id !== known.applicationId) return false;
  if (db.prepare("PRAGMA user_version").get().user_version !== known.schemaVersion) return false;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  if (!tables.length || tables.some(({ name }) => name.startsWith("_lu_"))) return false;
  // The maintenance fence's own lease row (_persistence_owners) is not world data.
  return tables.every(({ name }) => name === "_persistence_owners" || !db.prepare(`SELECT 1 FROM "${name.replace(/"/g, '""')}" LIMIT 1`).get());
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function readLevelFrom(db) {
  let level = 0;
  if (hasTable(db, WORLD_LEVEL_TABLE)) {
    const query = db.prepare(`SELECT id,level,updated_at FROM ${WORLD_LEVEL_TABLE} LIMIT 2`);
    query.setReadBigInts(true);
    const rows = query.all();
    if (rows.length !== 1 || rows[0].id !== 1n || typeof rows[0].level !== "bigint" || rows[0].level < 0n ||
        rows[0].level > BigInt(Number.MAX_SAFE_INTEGER) || typeof rows[0].updated_at !== "string") {
      throw fail("LU_WORLD_LEVEL_INVALID", "The world-data level must contain exactly one valid id=1 level row.");
    }
    level = Number(rows[0].level);
  }
  const appliedSteps = hasTable(db, WORLD_STEPS_TABLE)
    ? db.prepare(`SELECT id FROM ${WORLD_STEPS_TABLE} ORDER BY id`).all().map((r) => r.id)
    : [];
  return { level, appliedSteps };
}

// { exists, level, appliedSteps }. Read-only; a missing world is level 0.
function readWorldLevel(dbPath) {
  if (!fs.existsSync(dbPath)) return { exists: false, level: 0, appliedSteps: [] };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return { exists: true, ...readLevelFrom(db) };
  } finally {
    db.close();
  }
}

// For the server-start guard (P3) and the update pre-check.
//   checkWorldLevel({ dbPath, codeLevel? }) ->
//     { ok, exists, worldLevel, codeLevel, reason: null | "world-newer" | "unreadable", message }
// Never throws and never writes. codeLevel defaults to the steps this code ships.
function checkWorldLevel({ dbPath, codeLevel, codeTree = path.join(__dirname, "..", "..") } = {}) {
  let level = codeLevel;
  try {
    if (level === undefined) level = codeWorldDataLevel();
  } catch (error) {
    return { ok: false, exists: null, worldLevel: null, codeLevel: null, reason: "unreadable", message: `The LU migration steps cannot be loaded: ${error.message}. Nothing was changed.` };
  }
  let world;
  try {
    world = readWorldLevel(dbPath);
  } catch (error) {
    return {
      ok: false, exists: true, worldLevel: null, codeLevel: level, reason: "unreadable",
      message: `The world-data level in ${dbPath} cannot be read (${error.message}). Nothing was changed. Check the file or restore a backup.`,
    };
  }
  if (world.level > level) {
    return {
      ok: false, exists: world.exists, worldLevel: world.level, codeLevel: level, reason: "world-newer",
      message: `The world is at world-data level ${world.level}, but this LU version understands only up to level ${level}. Nothing was changed. Install the LU release the world came from, or restore a backup made with this version.`,
    };
  }
  let format = null;
  try {
    format = checkWorldFormat({ dbPath, tree: codeTree });
  } catch (error) {
    return {
      ok: false, exists: world.exists, worldLevel: world.level, codeLevel: level, reason: "unreadable",
      message: `The world's save format in ${dbPath} cannot be read (${error.message}). Nothing was changed.`,
    };
  }
  if (format) {
    return { ok: false, exists: world.exists, worldLevel: world.level, codeLevel: level, reason: "world-newer", formatCode: format.code, message: format.message };
  }
  return { ok: true, exists: world.exists, worldLevel: world.level, codeLevel: level, reason: null, message: `World-data level ${world.level}, code level ${level}.` };
}

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${WORLD_LEVEL_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), level INTEGER NOT NULL, updated_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${WORLD_STEPS_TABLE} (id TEXT PRIMARY KEY, level INTEGER NOT NULL, applied_at TEXT NOT NULL)`);
  if (!db.prepare(`PRAGMA table_info(${WORLD_STEPS_TABLE})`).all().some(column => column.name === "content_hash")) {
    db.exec(`ALTER TABLE ${WORLD_STEPS_TABLE} ADD COLUMN content_hash TEXT`);
  }
}

// Applied migration bodies are immutable. Older receipts without a hash remain
// visible as legacy receipts; they are never replayed or retroactively attested.
function verifyAppliedSteps(db, steps) {
  const currentLevel = hasTable(db, WORLD_LEVEL_TABLE) ? readLevelFrom(db).level : 0;
  if (!hasTable(db, WORLD_STEPS_TABLE)) {
    if (steps.some(step => step.level <= currentLevel)) throw fail("LU_MIGRATION_HISTORY_MISSING", "The world claims a migrated level without its required receipts.");
    return { legacyReceipts: [] };
  }
  const hasHashes = db.prepare(`PRAGMA table_info(${WORLD_STEPS_TABLE})`).all().some(column => column.name === "content_hash");
  const known = new Map(steps.map(step => [step.id, step]));
  const legacyReceipts = [];
  const completed = new Set();
  const sql = `SELECT id, level${hasHashes ? ", content_hash" : ""} FROM ${WORLD_STEPS_TABLE}`;
  for (const row of db.prepare(sql).iterate()) {
    const step = known.get(row.id);
    if (!step) throw fail("LU_MIGRATION_HISTORY_MISSING", `Applied migration ${row.id} is missing from this release.`);
    if (Number(row.level) !== step.level) throw fail("LU_MIGRATION_HISTORY_CHANGED", `Applied migration ${row.id} changed its level.`);
    if (row.content_hash && row.content_hash !== step.contentHash) {
      throw fail("LU_MIGRATION_HISTORY_CHANGED", `Applied migration ${row.id} changed its content. Keep the existing world and use an intact release.`);
    }
    if (!row.content_hash) legacyReceipts.push(row.id);
    completed.add(row.id);
  }
  for (const step of steps) if (step.level <= currentLevel && !completed.has(step.id)) {
    throw fail("LU_MIGRATION_HISTORY_MISSING", `World-data level ${currentLevel} is missing required migration receipt ${step.id}.`);
  }
  return { legacyReceipts };
}

function setLevel(db, level, now) {
  db.prepare(`INSERT INTO ${WORLD_LEVEL_TABLE} (id, level, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`).run(level, now);
}

function checkPassed(result) {
  if (result === true || result === undefined) return { ok: true };
  if (result && typeof result === "object") return { ok: result.ok !== false, reason: result.reason };
  return { ok: false, reason: "check returned false" };
}

function inTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the failure above already ended it */ }
    throw error;
  }
}

// Runs pending steps on an open, writable connection. Returns the steps that ran.
function migrateOpen(db, pending, fromLevel, toLevel, log, options = {}) {
  const ran = [];
  const now = () => new Date().toISOString();
  pending.forEach((step, i) => {
    const next = pending[i + 1];
    // The world reaches a level only once every step of that level has run.
    const levelAfter = !next || next.level > step.level ? step.level : null;
    try {
      inTransaction(db, () => {
        ensureTables(db);
        if (options.lease) options.lease.renewInTransaction(db);
        const before = options.beforeStep ? options.beforeStep({ db, step }) : null;
        let verdict;
        try { verdict = checkPassed(runStep(db, () => step.check(db, options.context))); }
        catch (error) { verdict = { ok: false, reason: error.message }; }
        if (!verdict.ok) throw fail("LU_MIGRATION_CHECK", `Migration ${step.id} cannot run: ${verdict.reason || "its check failed"}.`);
        runStep(db, () => step.apply(db, options.context));
        // A synchronous step holds this write transaction throughout. Renewal
        // through this same connection cannot be blocked behind its own fence.
        if (options.lease) options.lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
        db.prepare(`INSERT INTO ${WORLD_STEPS_TABLE} (id, level, applied_at, content_hash) VALUES (?, ?, ?, ?)`).run(step.id, step.level, now(), step.contentHash || null);
        if (levelAfter !== null) setLevel(db, levelAfter, now());
        // Include bookkeeping writes in the proof: a trigger on a receipt or
        // level table must not mutate protected state after validation.
        if (options.afterStep) options.afterStep({ db, step, before });
        // That proof may last longer than the lease. Stored with this COMMIT; the write lock kept everyone out so far.
        if (options.lease) options.lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
      });
    } catch (error) {
      if (error.code === "LU_MIGRATION_CHECK") throw error;
      const wrapped = fail("LU_MIGRATION_APPLY", `Migration ${step.id} failed and was undone: ${error.message}`);
      wrapped.cause = error;
      throw wrapped;
    }
    log(`Migration ${step.id} (level ${step.level}): ${step.description}`);
    ran.push({ id: step.id, level: step.level, description: step.description });
  });
  const reached = readLevelFrom(db).level;
  if (toLevel > reached && toLevel > fromLevel) {
    inTransaction(db, () => {
      if (options.lease) options.lease.renewInTransaction(db);
      ensureTables(db);
      setLevel(db, toLevel, now());
    });
  }
  return ran;
}

function sqlString(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

function removeDbFiles(file) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(`${file}${suffix}`, { force: true });
}

// Brings a world up to targetLevel (default: the code's level).
//   runMigrations({ dbPath, targetLevel?, steps?, dryRun?, scratchDir?, log? }) ->
//     { dryRun, exists, fromLevel, toLevel, ran: [{ id, level, description }] }
// dryRun copies the world with VACUUM INTO into scratchDir (default: the OS temp folder), runs
// every check and apply there, and deletes the copy; the world file is only read.
// Refusals: LU_WORLD_NEWER (world above the target), LU_TARGET_LEVEL (target above the steps),
// LU_MIGRATION_CHECK, LU_MIGRATION_APPLY. Earlier steps stay committed when a later one fails;
// the update's pre-update backup is what undoes a whole run.
// A live (not dry) run checks no lease or server state itself: call it only inside an update run
// that has already checked the servers are stopped and holds the maintenance lease (package P5).
function runMigrations({ dbPath, targetLevel, steps = loadSteps(), dryRun = false, scratchDir, log = () => {},
  beforeStep, afterStep, context, lease } = {}) {
  const codeLevel = codeWorldDataLevel(steps);
  const target = targetLevel === undefined ? codeLevel : targetLevel;
  if (!Number.isInteger(target) || target < 0) throw fail("LU_TARGET_LEVEL", `Target world-data level ${target} is not a whole number.`);
  if (target > codeLevel) throw fail("LU_TARGET_LEVEL", `No migration steps reach world-data level ${target}; this code stops at level ${codeLevel}.`);
  const world = readWorldLevel(dbPath);
  if (!world.exists) return { dryRun, exists: false, fromLevel: 0, toLevel: 0, ran: [] };
  if (world.level > target) {
    throw fail("LU_WORLD_NEWER", `The world is at world-data level ${world.level}, above level ${target}. Nothing was changed.`);
  }
  const applied = new Set(world.appliedSteps);
  const pending = steps.filter((s) => s.level > world.level && s.level <= target && !applied.has(s.id));
  const result = { dryRun, exists: true, fromLevel: world.level, toLevel: target, ran: [] };
  {
    const checked = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const legacy = verifyAppliedSteps(checked, steps).legacyReceipts;
      if (legacy.length) result.legacyReceipts = legacy;
    }
    finally { checked.close(); }
  }
  if (!pending.length && target === world.level) return result;

  if (!dryRun) {
    const db = new DatabaseSync(dbPath);
    try {
      result.ran = migrateOpen(db, pending, world.level, target, log, { beforeStep, afterStep, context, lease });
    } finally {
      db.close();
    }
    return result;
  }

  const dir = scratchDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const scratch = path.join(dir, `lu-migrate-dry-run-${process.pid}-${Date.now()}.sqlite`);
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      source.exec(`VACUUM INTO ${sqlString(scratch)}`);
    } finally {
      source.close();
    }
    const db = new DatabaseSync(scratch);
    try {
      result.ran = migrateOpen(db, pending, world.level, target, (line) => log(`[dry run] ${line}`), { beforeStep, afterStep, context });
    } finally {
      db.close();
    }
  } finally {
    removeDbFiles(scratch);
  }
  return result;
}

module.exports = {
  MIGRATIONS_DIR,
  WORLD_LEVEL_TABLE,
  WORLD_STEPS_TABLE,
  loadSteps,
  codeWorldDataLevel,
  readWorldLevel,
  readWorldLevelFrom: readLevelFrom,
  sharedSchemaOf,
  isPristineSharedStore,
  readWorldFormat,
  checkWorldFormat,
  checkWorldLevel,
  runMigrations,
  verifyAppliedSteps,
};
