"use strict";

// b23 O3 package P2: take, list, verify and prune LU data backups.
// Spec: docs/specs/b23-update-backup-restore-SPEC.md sections 4.3 and 4.4.
// Operator notes: docs/LU-UPDATE-BACKUPS.md.
//
// A backup is a plain folder `<root>/<YYYY-MM-DD_HHMMSS>-<kind>/` holding `data/` (same layout
// as the install) and `manifest.json`, written last. A folder without a finished manifest is
// never trusted. `<root>` is `_backup/lu-data/` inside the install, plus an optional second
// folder (owner decision D3).
//
// What to copy comes from P1 (`./inventory.js`): this file never decides what is data. The
// inventory and the safety checks are passed in through `options.deps`, so tests and P3 can
// supply their own.
//
// SQLite goes through the built-in `node:sqlite` only, never better-sqlite3, so the tool keeps
// working while `node_modules` is half-swapped during an update.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const MANIFEST_FILE = "manifest.json";
const VERIFY_FILE = "verify.json";
const MANIFEST_FORMAT = 1;
const TOOL_NAME = "lu-update";
const TOOL_VERSION = "1";
const BACKUP_KINDS = Object.freeze(["manual", "pre-update", "pre-restore"]);
const AUTOMATIC_KINDS = Object.freeze(["pre-update", "pre-restore"]);
// Owner rule (14 Nov 2026): keep the 2 newest unpinned backups of each automatic kind. Manual and
// pinned backups are never removed; every removal is named with its size and logged.
const KEEP_PER_KIND = Object.freeze({ "pre-update": 2, "pre-restore": 2 });
// Removals (any command) are appended here, inside the backup folder they came from.
const PRUNE_LOG_FILE = "update.log";
// Only folders named like the tool's own backups are ever treated as unfinished backups.
const BACKUP_NAME_RE = /^\d{4}-\d{2}-\d{2}_\d{6}-(manual|pre-update|pre-restore)(-\d+)?$/;
const MAINTENANCE_ROLE = "maintenance";
// The same lease time as tools/Maintenance/vacuum-gamestore.js; renewed before every SQLite copy.
const MAINTENANCE_LEASE_MS = 10 * 60 * 1000;
const SETTINGS_PATH = "_local/lu-update/settings.json";
const DEFAULT_BACKUP_ROOT = "_backup/lu-data";
const RUN_LOCK_FILE = ".run.lock";
const runState = require("./state.js");
const storeJob = require("./storeJob.js");

let sqliteModule = null;
function sqlite() {
  // Loaded on first use so `require` of this file stays quiet on Node's experimental warning
  // until a database is actually opened.
  sqliteModule ||= require("node:sqlite");
  return sqliteModule;
}

// ---------------------------------------------------------------------------------------------
// Refusals: the same shape as P1's. Every refusal says what is wrong, that nothing was changed
// and one next step.

function refusal(code, message, next, details = {}) {
  return { code, message, nothingChanged: true, next, details };
}

function refused(refusals, extra = {}) {
  return { ok: false, refusals: Array.isArray(refusals) ? refusals : [refusals], ...extra };
}

// ---------------------------------------------------------------------------------------------
// Paths

function toAbs(root, rel) {
  return path.join(root, ...String(rel).split("/"));
}

function isSafeRelative(rel) {
  if (typeof rel !== "string" || rel === "" || rel.includes("\\") || rel.includes("\0")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function defaultBackupRoot(installRoot) {
  return toAbs(path.resolve(installRoot), DEFAULT_BACKUP_ROOT);
}

function runLockPath(installRoot) {
  return path.join(defaultBackupRoot(installRoot), RUN_LOCK_FILE);
}

function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

function folderStamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  const helper = path.join(__dirname, "atomicFile.js");
  if (fs.existsSync(helper)) require(helper).renameWithRetry(tmp, file);
  else fs.renameSync(tmp, file); // Older complete releases have no shared helper.
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", resolve);
  });
  return hash.digest("hex");
}

// FW5 piece A: copy a file while hashing the SAME read (the fast snapshot hashes ~3.6 GB of
// stopped data once instead of copy + re-hash). Returns { size, sha256 }; throws on any I/O error.
async function copyFileHashed(source, target) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  await new Promise((resolve, reject) => {
    const read = fs.createReadStream(source);
    const write = fs.createWriteStream(target);
    const fail = (error) => { try { read.destroy(); write.destroy(); } catch { /* already closed */ } reject(error); };
    read.on("data", (chunk) => { hash.update(chunk); size += chunk.length; });
    read.on("error", fail);
    write.on("error", fail);
    write.on("finish", resolve);
    read.pipe(write);
  });
  return { size, sha256: hash.digest("hex") };
}

// ---------------------------------------------------------------------------------------------
// Settings: the optional second backup folder (D3). Kept under `_local`, which every update keeps.

function settingsPath(installRoot) {
  return toAbs(path.resolve(installRoot), SETTINGS_PATH);
}

function readSettings(installRoot) {
  const value = readJsonOrNull(settingsPath(installRoot)) || {};
  return {
    format: 1,
    secondBackupFolder: typeof value.secondBackupFolder === "string" && value.secondBackupFolder
      ? value.secondBackupFolder
      : null,
  };
}

function writeSettings(installRoot, settings) {
  const folder = settings && settings.secondBackupFolder ? path.resolve(settings.secondBackupFolder) : null;
  if (folder && isInside(folder, path.resolve(installRoot))) {
    return refused(refusal(
      "SECOND_FOLDER_INSIDE_INSTALL",
      "The second backup folder is inside the install, so it would be lost with it.",
      "Pick a folder outside the install, ideally on another drive.",
      { folder },
    ));
  }
  const file = settingsPath(installRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { format: 1, secondBackupFolder: folder });
  return { ok: true, settings: readSettings(installRoot) };
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------------------------------------
// One run at a time (spec 4.4.5). The lock lives in the default backup root, which the inventory
// leaves out, so it is never copied into a backup or restored.

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const COMPOSE_LOCK_SCOPE = "lu-compose-v1";
const COMPOSE_LOCK_FD = 3;
function composeLockPath(root) {
  return path.join(defaultBackupRoot(root), ".compose-maintenance.lock");
}

function inheritedComposeLock(root) {
  if (process.env.EVEJS_LU_LOCK_SCOPE !== COMPOSE_LOCK_SCOPE) return false;
  const inherited = fs.fstatSync(COMPOSE_LOCK_FD, { bigint: true });
  const expected = fs.lstatSync(composeLockPath(root), { bigint: true });
  if (!expected.isFile() || inherited.dev !== expected.dev || inherited.ino !== expected.ino) {
    throw new Error("The LU Compose maintenance lock descriptor does not match this installation");
  }
  return true;
}

function nativeRunLockIsStale(holder) {
  return holder && holder.scope !== COMPOSE_LOCK_SCOPE && holder.host === os.hostname() &&
    Number.isInteger(holder.pid) && holder.pid > 0 && !processAlive(holder.pid);
}

function removeStaleNativeRunLock(file) {
  // Serialize stale recovery itself. A reader that saw a dead PID can otherwise
  // delete a new owner that took the lock after a different reader recovered it.
  const reclaim = `${file}.reclaim.sqlite`;
  const entry = fs.lstatSync(reclaim, { bigint: true, throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1n || entry.size !== 0n)) {
    throw new Error("The stale run-lock recovery file is not an ordinary empty file.");
  }
  const db = new (sqlite().DatabaseSync)(reclaim, { timeout: 0 });
  try {
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
    if (!nativeRunLockIsStale(readJsonOrNull(file))) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch (error) {
    if ([5, 6].includes(error.errcode & 0xff)) return false;
    throw error;
  } finally { db.close(); }
}

// acquireRunLock without writing anything (dry run): refused only when acquiring would be refused.
function checkRunLock(installRoot) {
  const compose = inheritedComposeLock(installRoot);
  const file = runLockPath(installRoot);
  const holder = fs.existsSync(file) ? readJsonOrNull(file) : undefined;
  if (holder === undefined || (compose && holder?.scope === COMPOSE_LOCK_SCOPE) || nativeRunLockIsStale(holder)) {
    return { ok: true, path: file, release() {} };
  }
  return refused(refusal(
    "RUN_IN_PROGRESS",
    "Another backup, restore or update is running on this install.",
    `Wait for it to finish. If none is running, delete ${file} and try again.`,
    { lockFile: file, holder },
  ));
}

function acquireRunLock(installRoot, { command = "run" } = {}) {
  // The container wrapper holds a kernel lock on the shared volume across
  // the lifetime of its CLI child. Kernel ownership survives a PID namespace
  // change and ends automatically when the last descriptor closes.
  const compose = inheritedComposeLock(installRoot);
  const file = runLockPath(installRoot);
  // The first folder this call created (real-machine test #2: a refused run left an empty
  // _backup/lu-data behind). release() removes the folders it made again while they are empty.
  const madeFrom = fs.mkdirSync(path.dirname(file), { recursive: true });
  const removeMadeFolders = () => {
    if (!madeFrom) return;
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      try {
        fs.rmdirSync(dir); // only an empty folder; anything written there keeps it
      } catch {
        return;
      }
      if (path.resolve(dir) === path.resolve(madeFrom) || path.dirname(dir) === dir) return;
    }
  };
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), command, startedAt: new Date().toISOString(),
    ...(compose ? { scope: COMPOSE_LOCK_SCOPE } : {}) });
  const writeLock = () => {
    if (!compose) return fs.writeFileSync(file, body, { flag: "wx" });
    // Install the complete marker atomically. An interrupted write must
    // never look like an unidentified native lock to the next container.
    const temporary = `${file}.compose-tmp`;
    try {
      fs.rmSync(temporary, { force: true });
      const fd = fs.openSync(temporary, "wx");
      try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.linkSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeLock();
      let released = false;
      return {
        ok: true,
        path: file,
        release() {
          if (released) return;
          released = true;
          fs.rmSync(file, { force: true });
          removeMadeFolders();
        },
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = readJsonOrNull(file);
      if (attempt === 0) {
        if (compose && holder?.scope === COMPOSE_LOCK_SCOPE) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (nativeRunLockIsStale(holder) && removeStaleNativeRunLock(file)) continue;
      }
      return refused(refusal(
        "RUN_IN_PROGRESS",
        "Another backup, restore or update is running on this install.",
        `Wait for it to finish. If none is running, delete ${file} and try again.`,
        { lockFile: file, holder },
      ));
    }
  }
  return refused(refusal("RUN_IN_PROGRESS", "Could not take the run lock.", "Try again.", { lockFile: file }));
}

// ---------------------------------------------------------------------------------------------
// The maintenance lease (spec 4.4.1). The same row and rules the server uses
// (sqliteStore.js acquirePersistenceOwner): an exclusive "maintenance" owner, refused while any
// other live lease exists. Written through node:sqlite.

function openWritable(file) {
  const db = new (sqlite().DatabaseSync)(file);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function marketDatabaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function marketFileIdentity(root, file) {
  try {
    const canonical = fs.realpathSync.native(file);
    const realRoot = fs.realpathSync.native(root);
    const expected = path.join(realRoot, path.relative(root, file));
    const stat = fs.lstatSync(file, { bigint: true });
    if (path.relative(expected, canonical) || !stat.isFile() || stat.nlink !== 1n || !stat.ino || !stat.size) {
      throw new Error("the path is aliased or is not a regular nonempty file");
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        const sidecar = fs.lstatSync(canonical + suffix, { bigint: true });
        if (!sidecar.isFile() || sidecar.nlink !== 1n || (suffix === "-journal" && sidecar.size > 0n)) {
          throw new Error(`${suffix} is aliased, irregular or contains an unresolved rollback journal`);
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return { canonical, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    throw marketDatabaseError("MARKET_DATABASE_PATH", `The Market database ${file} cannot be safely opened for backup (${error.message}).`);
  }
}

function selectMarketSnapshotFile(root, inventory, worldFile) {
  const rel = inventory.marketDatabase;
  if (!rel) {
    if (inventory.marketDatabaseOverride || inventory.entries.some(entry => entry.category === "market" && entry.sqliteMain)) {
      throw marketDatabaseError("MARKET_DATABASE_PATH", "The configured Market database is missing or outside this install.");
    }
    return null;
  }
  if (!isSafeRelative(rel)) throw marketDatabaseError("MARKET_DATABASE_PATH", `Unsafe Market database path ${rel}.`);
  const file = toAbs(root, rel);
  const entry = inventory.entries.find(row => !path.relative(file, toAbs(root, row.path)));
  const identity = marketFileIdentity(root, file);
  const aliasesWorld = worldFile && fs.existsSync(worldFile) && !path.relative(identity.canonical, fs.realpathSync.native(worldFile));
  if (entry?.type !== "file" || entry.copyMethod !== "vacuum-into" || aliasesWorld) {
    throw marketDatabaseError("MARKET_DATABASE_PATH", `The Market database ${file} is not a separate SQLite file in the backup inventory.`);
  }
  return { file, identity };
}

function assertMarketFileIdentity(root, { file, identity }) {
  const current = marketFileIdentity(root, file);
  if (path.relative(current.canonical, identity.canonical) || current.dev !== identity.dev || current.ino !== identity.ino) {
    throw marketDatabaseError("MARKET_DATABASE_PATH", `The Market database ${file} was replaced during backup.`);
  }
}

function isSqliteBusy(error) {
  const result = error.errcode & 0xff;
  return result === 5 || result === 6;
}

function acquireMarketSnapshotLock(root, selected, lease) {
  const { file, identity } = selected;
  if (typeof lease?.assertHeldInTransaction !== "function") {
    throw new Error("A transaction-aware maintenance fence is required for the Market database.");
  }
  let db;
  const check = () => {
    assertMarketFileIdentity(root, selected);
    // The existing writer reservation prevents even a raw SQLite writer. Check
    // the owner here without opening another writer or creating a journal.
    lease.assertHeldInTransaction(db, { allowExpiredWhileLocked: true });
  };
  // A lock that ends well renews the lease: the owner row still shows its age from before the copy.
  const release = (keep = false) => {
    if (!db) return;
    try {
      if (db.isTransaction) db.exec(keep ? "COMMIT" : "ROLLBACK");
    } finally {
      const closing = db;
      db = null;
      closing.close();
    }
  };
  try {
    assertMarketFileIdentity(root, selected);
    lease.renew();
    // mode=rw requires an existing file. SQLite reserves its writer without
    // changing journal mode, leaving the separate VACUUM INTO reader usable.
    db = new (sqlite().DatabaseSync)(`${pathToFileURL(identity.canonical).href}?mode=rw`);
    db.exec("BEGIN IMMEDIATE");
    lease.reserveInTransaction(db);
    db.exec("PRAGMA busy_timeout = 5000"); // for the renewal at the end; a busy Market was refused above at once
    check();
  } catch (error) {
    release();
    if (isSqliteBusy(error)) {
      throw marketDatabaseError("MARKET_DATABASE_BUSY", "Another process is writing to the Market database.");
    }
    if ((error.errcode & 0xff) === 14) {
      throw marketDatabaseError("MARKET_DATABASE_PATH", `The Market database ${file} could not be opened for backup (${error.message}).`);
    }
    throw error;
  }
  return { file, check, renew: check,
    release() {
      if (!db) return;
      try { lease.renewInTransaction(db, { allowExpiredWhileLocked: true }); } catch (error) { release(); throw error; }
      release(true);
    } };
}

function acquireMaintenanceLease(worldFile, options = {}) {
  return require("./storeFence.js").acquireStoreFence(worldFile, {
    ...options, ownerRole: MAINTENANCE_ROLE, exclusive: true, label: "world",
  });
}

function storePathKey(file) {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// One consistent snapshot requires EVERY store to remain quiescent until the
// last copy finishes. Reuse caller-owned fences; never release them here.
function acquireStoreLeases(root, inventory, options = {}, market = null) {
  const supplied = [...(options.leases || []), ...(options.lease ? [options.lease] : [])];
  const byPath = new Map(), leases = [], owned = [];
  for (const lease of supplied) {
    const file = lease && (lease.path || lease.worldFile);
    if (file) byPath.set(storePathKey(file), lease);
  }
  const files = [];
  const add = rel => {
    if (!isSafeRelative(rel)) throw Object.assign(new Error(`The inventory named an unsafe SQLite path: ${rel}`), { code: "UNSAFE_PATH" });
    let current = path.resolve(root);
    for (const part of rel.split("/")) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`A persistent SQLite path is linked: ${rel}`);
    }
    files.push(current);
  };
  if (inventory.worldDatabase && fs.existsSync(toAbs(root, inventory.worldDatabase))) add(inventory.worldDatabase);
  for (const entry of inventory.entries) if (entry.type === "file" && entry.sqlite === "main") add(entry.path);
  const requested = [...new Map(files.map(file => [storePathKey(file), file])).values()];
  const releaseOwned = () => {
    const warnings = [];
    for (const lease of [...owned].reverse()) {
      try { lease.release(); } catch (error) { warnings.push(`Could not release the maintenance fence for ${lease.path || lease.worldFile}: ${error.message}`); }
    }
    return warnings;
  };
  try {
    for (const file of requested) {
      const isMarket = market && !path.relative(market.file, file);
      if (isMarket) assertMarketFileIdentity(root, market);
      if (!fs.existsSync(file)) throw new Error(`An inventoried SQLite store disappeared before fencing: ${file}`);
      const key = storePathKey(file);
      let lease = byPath.get(key);
      if (!lease) {
        try {
          lease = require("./storeFence.js").acquireStoreFence(file, {
            ownerRole: MAINTENANCE_ROLE, exclusive: true, label: path.basename(file),
            leaseMs: options.leaseMs || MAINTENANCE_LEASE_MS,
          });
        } catch (error) {
          if (isMarket && isSqliteBusy(error)) {
            throw marketDatabaseError("MARKET_DATABASE_BUSY", "Another process is writing to the Market database.");
          }
          throw error;
        }
        if (!lease.ok) { releaseOwned(); return lease; }
        owned.push(lease);
        byPath.set(key, lease);
      }
      if (lease.ownerRole !== MAINTENANCE_ROLE || lease.exclusive !== true ||
          typeof lease.assertHeld !== "function" || typeof lease.renew !== "function") {
        throw new Error(`A verified exclusive maintenance fence is required for ${file}`);
      }
      if (!isMarket) lease.assertHeld();
      leases.push(lease);
    }
    return { ok: true, leases, owned, forFile: file => file ? byPath.get(storePathKey(file)) : null,
      assertHeld(except = null) { for (const lease of leases) if (lease !== except) lease.assertHeld(); },
      renew(except = null) { for (const lease of leases) if (lease !== except) lease.renew(); }, releaseOwned };
  } catch (error) {
    releaseOwned();
    throw error;
  }
}

function releaseLeaseRow(file, instanceId) {
  const db = openWritable(file);
  try {
    const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '_persistence_owners'").get();
    if (!table) return 0;
    return Number(db.prepare(
      `UPDATE _persistence_owners SET active = 0, lease_expires_at = 0, released_at = ?
       WHERE owner_role = ? AND instance_id = ? AND active = 1`,
    ).run(new Date().toISOString(), MAINTENANCE_ROLE, instanceId).changes);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// SQLite copies

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
}

function quickCheck(file) {
  const db = new (sqlite().DatabaseSync)(file, { readOnly: true });
  try {
    const result = db.prepare("PRAGMA quick_check").all().map((row) => Object.values(row)[0]);
    return { ok: result.length === 1 && result[0] === "ok", result, tables: tableNames(db) };
  } finally {
    db.close();
  }
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// VACUUM INTO a scratch file, release our own lease in the copy (spec 4.4.3), switch the copy to
// a rollback journal so later read-only checks never write sidecars, then check it.
function copySqlite(source, target, { leaseInstanceId = null } = {}) {
  const src = new (sqlite().DatabaseSync)(source, { readOnly: true });
  let sourceTables;
  try {
    sourceTables = tableNames(src);
    src.exec(`VACUUM INTO ${sqlQuote(target)}`);
  } finally {
    src.close();
  }
  let leaseReleasedInCopy = false;
  const copy = openWritable(target);
  try {
    if (leaseInstanceId && sourceTables.includes("_persistence_owners")) {
      const changed = copy.prepare(
        `UPDATE _persistence_owners SET active = 0, lease_expires_at = 0, released_at = ?
         WHERE owner_role = ? AND instance_id = ?`,
      ).run(new Date().toISOString(), MAINTENANCE_ROLE, leaseInstanceId).changes;
      leaseReleasedInCopy = Number(changed) > 0;
    }
    copy.exec("PRAGMA journal_mode = DELETE");
  } finally {
    copy.close();
  }
  const check = quickCheck(target);
  const missing = sourceTables.filter((name) => !check.tables.includes(name));
  if (!check.ok || missing.length > 0) {
    const error = new Error(
      !check.ok
        ? `the copy failed its check (${check.result.slice(0, 3).join("; ")})`
        : `the copy is missing tables: ${missing.join(", ")}`,
    );
    error.code = "SQLITE_CHECK_FAILED";
    throw error;
  }
  return { tables: check.tables, leaseReleasedInCopy };
}

// ---------------------------------------------------------------------------------------------
// Install facts recorded in the manifest

function installFacts(installRoot) {
  const version = readJsonOrNull(toAbs(installRoot, "config/version.json"));
  const pkg = readJsonOrNull(toAbs(installRoot, "package.json"));
  const luStamp = readJsonOrNull(toAbs(installRoot, "config/lu-version.json"));
  return {
    evejsVersion: (version && version.evejsVersion) || (pkg && pkg.version) || null,
    configSchemaVersion: version && Number.isInteger(version.configSchemaVersion) ? version.configSchemaVersion : null,
    luStamp: luStamp || null,
    // What the stamp says this code understands; the world's own level is read from the world.
    stampWorldDataLevel: luStamp && Number.isInteger(luStamp.worldDataLevel) ? luStamp.worldDataLevel : null,
  };
}

// The world-data level is P4's (tools/lu-update/worldLevel.js readWorldLevel, kept in the world
// itself). Taken from deps.readWorldLevel, else loaded lazily; null when P4 is not installed.
function worldLevelReader(deps) {
  if (deps && typeof deps.readWorldLevel === "function") return deps.readWorldLevel;
  try {
    return require("./worldLevel.js").readWorldLevel;
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

function worldLevelOfCopy(deps, copyFile) {
  const read = worldLevelReader(deps);
  if (!read || !copyFile || !fs.existsSync(copyFile)) return { level: null, source: read ? "no-world" : "unavailable" };
  return { level: read(copyFile).level, source: "world" };
}

// P1 reports `dataRootOverride` when EVEJS_DATA_ROOT or EVEJS_GAMESTORE_DATA_DIR is set: the
// server's world is then outside this install, and the tool would back up or restore the wrong
// one. P1's server check refuses on it, but a caller with skipChecks never runs that, so every
// run checks the inventory itself.
// The same goes for a world kept elsewhere by _local/gameStore.root.
function dataRootOverrideRefusal(inventory, installRoot) {
  const found = require("../../server/src/_secondary/luWorldLevelGate")
    .worldElsewhere(path.resolve(installRoot), inventory?.dataRootOverride, "Run the command again.");
  return found && refusal(found.code, found.message, found.next, { variables: inventory?.dataRootOverride || null });
}

function defaultDeps() {
  // P1 owns inventory.js. Loaded only when the caller supplies nothing.
  const inventory = require("./inventory.js");
  return {
    detectInstallShape: inventory.detectInstallShape,
    buildInventory: inventory.buildInventory,
    checkServersStopped: inventory.checkServersStopped,
    checkDiskSpace: inventory.checkDiskSpace,
  };
}

function resolveDeps(given) {
  const needed = ["detectInstallShape", "buildInventory", "checkServersStopped", "checkDiskSpace"];
  if (given && needed.every((name) => typeof given[name] === "function")) return given;
  return { ...defaultDeps(), ...(given || {}) };
}

function uniqueBackupDir(root, date, kind) {
  const base = `${folderStamp(date)}-${kind}`;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    const dir = path.join(root, name);
    if (!fs.existsSync(dir)) return { name, dir };
  }
}

// ---------------------------------------------------------------------------------------------
// createBackup

/**
 * Take a full data backup.
 *
 * options:
 *   kind        "manual" | "pre-update" | "pre-restore"     (default "manual")
 *   label       free text, stored in the manifest
 *   withLogs    also copy `_local/logs/`
 *   pinned      never pruned until unpinned (pre-update backups, spec 4.6)
 *   backupRoot  default <install>/_backup/lu-data
 *   secondFolder  string = also copy there; null = no second copy; undefined = from settings
 *   keep        { kind: count } for pruning (default KEEP_PER_KIND, 2 + 2); prune: false skips pruning
 *   protect     backup names pruning must keep (P3 keeps the backup it restores from)
 *   ignoreState back up even while a restore or update is unfinished (otherwise refused:
 *               RUN_UNFINISHED)
 *   runLock     an already-held lock from acquireRunLock (P3/P5 hold one for their whole run)
 *   lease       already-held world fence (legacy spelling)
 *   leases      already-held fences for any/all SQLite stores; caller retains ownership
 *   skipChecks  true only when the caller already ran shape + server checks under its own lock
 *   deps        { detectInstallShape, buildInventory, checkServersStopped, checkDiskSpace,
 *                 readWorldLevel? }  (P4's reader; loaded from ./worldLevel.js when absent)
 *   now         Date used for the folder name and manifest time
 *   onStep(step, info)  progress callback: "checked", "leased", "copied", "manifest", "second", "pruned"
 *   keeper      storeFence.keepFences() of the caller, when it keeps its own fences alive already
 *   teller      progress.createTeller() of the caller: says how far the copy is
 *
 * Returns { ok: true, backup: { name, path, manifest }, secondCopy, pruned, warnings, refusals: [] }
 *      or { ok: false, refusals: [Refusal], warnings }.
 */
async function createBackup(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const kind = options.kind || "manual";
  if (!BACKUP_KINDS.includes(kind)) throw new Error(`unknown backup kind: ${kind}`);
  const step = typeof options.onStep === "function" ? options.onStep : () => {};
  const backupRoot = path.resolve(options.backupRoot || defaultBackupRoot(root));
  const warnings = [];

  let lock = options.runLock || null;
  let ownLock = false;
  if (!lock) {
    lock = acquireRunLock(root, { command: `backup ${kind}` });
    if (!lock.ok) return { ...lock, warnings };
    ownLock = true;
  }

  // An interrupted restore or update leaves half-swapped data: never back that up as if whole.
  const unfinished = runState.readState(root);
  if (unfinished && !options.ignoreState) {
    if (ownLock) lock.release();
    return refused(refusal(
      "RUN_UNFINISHED",
      `An earlier ${unfinished.op || "restore or update"} on this install did not finish.`,
      `${runState.recoverHint(root, unfinished)} to finish it, then try again.`,
      { state: unfinished },
    ), { warnings });
  }

  let held = null;
  let marketLock = null;
  // Copying a big store takes longer than a lease lasts: every fence is renewed until the backup is whole.
  let ownKeeper = null;
  const keeperOf = (lease) => (options.keeper?.has(lease) ? options.keeper : ownKeeper);
  const releaseMarketSnapshot = () => {
    if (!marketLock) return;
    const { lease, release } = marketLock;
    marketLock = null;
    keeperOf(lease).reservedBy(lease, null);
    release();
  };
  let dir = null;
  try {
    const deps = resolveDeps(options.deps);
    let shape = null;
    if (!options.skipChecks) {
      shape = deps.detectInstallShape(root);
      if (!shape.backupAllowed) {
        return refused(shape.refusal || refusal(
          "UNKNOWN_SHAPE", "This folder is not a recognised EveJS install.", "Run the command from the install folder.",
        ), { warnings });
      }
      const servers = await deps.checkServersStopped(root, {});
      if (!servers.ok) return refused(servers.refusals, { warnings });
    } else {
      shape = deps.detectInstallShape(root);
    }

    const inventory = deps.buildInventory(root, { withLogs: Boolean(options.withLogs) });
    warnings.push(...(inventory.warnings || []));
    const override = dataRootOverrideRefusal(inventory, root);
    if (override) return refused(override, { warnings });
    const disk = deps.checkDiskSpace({ installRoot: root, backupRoot, neededBytes: inventory.totals.neededBytes });
    if (!disk.ok) return refused(disk.refusals, { warnings });
    step("checked", { inventory });

    const worldFile = inventory.worldDatabase ? toAbs(root, inventory.worldDatabase) : null;
    const market = selectMarketSnapshotFile(root, inventory, worldFile);
    held = acquireStoreLeases(root, inventory, options, market);
    if (!held.ok) return { ...held, warnings };
    const worldLease = held.forFile(worldFile);
    const marketLease = market ? held.forFile(market.file) : null;
    if (market) {
      marketLock = { ...acquireMarketSnapshotLock(root, market, marketLease), lease: marketLease };
    }
    const own = held.leases.filter(lease => !options.keeper?.has(lease));
    if (own.length) ownKeeper = require("./storeFence.js").keepFences(own);
    if (marketLock) keeperOf(marketLease).reservedBy(marketLease, marketLock);
    const assertSnapshotHeld = () => {
      for (const keeper of [ownKeeper, options.keeper]) keeper?.tick();
      held.assertHeld(marketLease);
      marketLock?.check();
    };
    step("leased", { lease: worldLease ? worldLease.instanceId : null,
      leases: held.leases.map(lease => ({ path: lease.path || lease.worldFile, instanceId: lease.instanceId })) });

    const date = options.now instanceof Date ? options.now : new Date();
    const target = uniqueBackupDir(backupRoot, date, kind);
    dir = target.dir;
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });

    const entries = [];
    const excluded = (inventory.excluded || []).map((e) => ({ ...e }));
    for (const entry of inventory.entries) {
      if (!isSafeRelative(entry.path)) {
        const error = new Error(`the inventory named a path outside the install: ${entry.path}`);
        error.code = "UNSAFE_PATH";
        throw error;
      }
      if (entry.type === "link") {
        entries.push({ path: entry.path, type: "link", linkTarget: entry.linkTarget, size: entry.size, category: entry.category });
        continue;
      }
      if (entry.copyMethod === "skip-sidecar") {
        excluded.push({ path: entry.path, type: "file", linkTarget: null, reason: "sqlite-sidecar", sqliteMain: entry.sqliteMain });
        continue;
      }
      const source = toAbs(root, entry.path);
      const copy = toAbs(path.join(dir, "data"), entry.path);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      const record = { path: entry.path, type: "file", linkTarget: null, category: entry.category, copyMethod: entry.copyMethod };
      assertSnapshotHeld();
      if (entry.copyMethod === "vacuum-into") {
        const lease = held.forFile(source);
        if (!lease) throw new Error(`SQLite source has no maintenance fence: ${entry.path}`);
        if (lease === marketLease) marketLock.check();
        const keeper = keeperOf(lease);
        options.teller?.file(copy, entry.size);
        const result = await keeper.whileReading(lease, source,
          () => storeJob.runStoreJob("copySqlite", [source, copy, { leaseInstanceId: lease.instanceId }], { keeper }));
        record.sqlite = { tables: result.tables, quickCheck: "ok" };
        record.leaseReleasedInCopy = result.leaseReleasedInCopy;
      } else {
        await fs.promises.copyFile(source, copy);
        const st = fs.statSync(source);
        try {
          fs.chmodSync(copy, st.mode & 0o777);
          fs.utimesSync(copy, st.atime, st.mtime);
        } catch {
          // ignored: mode and times are kept where the file system allows it
        }
        record.mode = st.mode & 0o777;
      }
      // Never certify a copy of a store that someone else may have written meanwhile.
      assertSnapshotHeld();
      const st = fs.statSync(copy);
      record.size = st.size;
      record.sha256 = await sha256File(copy);
      entries.push(record);
    }
    step("copied", { entries: entries.length });
    assertSnapshotHeld();

    const facts = installFacts(root);
    const worldEntry = worldFile ? entries.find((e) => e.type === "file" && e.path === inventory.worldDatabase) : null;
    // Read from the consistent copy, not the live file.
    const worldLevel = worldLevelOfCopy(options.deps, worldEntry ? toAbs(path.join(dir, "data"), worldEntry.path) : null);
    const files = entries.filter((e) => e.type === "file");
    const manifest = {
      format: MANIFEST_FORMAT,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      name: target.name,
      createdAt: date.toISOString(),
      kind,
      label: options.label == null ? null : String(options.label),
      pinned: Boolean(options.pinned),
      withLogs: Boolean(options.withLogs),
      os: { platform: process.platform, arch: process.arch, node: process.version },
      installRoot: root,
      installShape: shape ? { shape: shape.shape, adapter: shape.adapter, isGit: shape.isGit } : null,
      luStamp: facts.luStamp,
      evejsVersion: facts.evejsVersion,
      configSchemaVersion: facts.configSchemaVersion,
      worldDataLevel: worldLevel.level,
      worldDataLevelSource: worldLevel.source,
      stampWorldDataLevel: facts.stampWorldDataLevel,
      worldDatabase: inventory.worldDatabase || null,
      marketDatabase: inventory.marketDatabase || null,
      referenceData: {
        fingerprint: inventory.reference ? inventory.reference.fingerprint : null,
        tables: inventory.reference ? inventory.reference.tables : 0,
        entries: inventory.reference ? inventory.reference.entries : [],
      },
      entries,
      excluded,
      totals: {
        files: files.length,
        links: entries.length - files.length,
        bytes: files.reduce((sum, e) => sum + e.size, 0),
      },
      warnings: [...warnings],
    };
    // Written last, atomically: a folder without it is never trusted.
    assertSnapshotHeld();
    writeJsonAtomic(path.join(dir, MANIFEST_FILE), manifest);
    // From here the backup is complete: nothing below may delete it or turn the run into a failure.
    const done = dir;
    dir = null;
    const finished = (secondCopy, pruned) => ({
      ok: true, backup: { name: target.name, path: done, manifest }, secondCopy, pruned, warnings, refusals: [],
    });
    let secondCopy = null;
    let pruned = { removed: [], kept: [], failed: [] };
    try {
      step("manifest", { path: done });
      releaseMarketSnapshot();
      const secondFolder = options.secondFolder === undefined ? readSettings(root).secondBackupFolder : options.secondFolder;
      if (secondFolder) {
        secondCopy = await copyToSecondFolder(done, path.resolve(secondFolder), manifest);
        if (!secondCopy.ok) warnings.push(`The second copy in ${secondFolder} failed: ${secondCopy.reason}`);
        step("second", secondCopy);
      }
      if (options.prune !== false) {
        // The second folder follows the same rule, but only after this copy reached it.
        pruned = pruneInstall(root, { backupRoot, keep: options.keep, protect: options.protect,
          secondFolder: secondCopy && secondCopy.ok ? secondFolder : null });
        for (const f of pruned.failed) warnings.push(`Could not remove old backup ${f.name}: ${f.error}`);
        step("pruned", pruned);
      }
    } catch (error) {
      warnings.push(`The backup is complete, but a later step failed: ${error.message}`);
    }
    return finished(secondCopy, pruned);
  } catch (error) {
    if (error.code === "MARKET_DATABASE_PATH" || error.code === "MARKET_DATABASE_BUSY") {
      return refused(refusal(error.code, error.message, error.code === "MARKET_DATABASE_BUSY"
        ? "Stop the Market server and other Market writers, then run the backup again."
        : "Check the Market database path in the install's local Market config, then run the backup again."), { warnings });
    }
    const stale = error.code === "LEASE_LOST" || error.code === "PERSISTENCE_OWNER_STALE";
    return refused(refusal(
      "BACKUP_FAILED",
      `The backup failed: ${error.message}`,
      stale ? "Keep the servers and other maintenance tools stopped, then run the backup again."
        : "Check free space and file permissions, then run the backup again.",
      { error: error.message, errorCode: stale ? "PERSISTENCE_OWNER_STALE" : error.code || null },
    ), { warnings });
  } finally {
    try { releaseMarketSnapshot(); } catch (error) { warnings.push(`Could not close the Market backup connection: ${error.message}`); }
    ownKeeper?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (held?.ok) warnings.push(...held.releaseOwned());
    if (ownLock) lock.release();
  }
}

async function copyToSecondFolder(sourceDir, secondRoot, manifest) {
  const target = path.join(secondRoot, path.basename(sourceDir));
  try {
    if (fs.existsSync(target)) throw new Error("a folder with that name already exists");
    fs.mkdirSync(path.join(target, "data"), { recursive: true });
    for (const entry of manifest.entries) {
      if (entry.type !== "file") continue;
      const to = toAbs(path.join(target, "data"), entry.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(toAbs(path.join(sourceDir, "data"), entry.path), to);
      // A byte snapshot (fast class) records each SQLite main's -wal (and -shm if ever recorded):
      // those hold committed pages, so the second copy carries exactly the recorded sidecars and
      // verifyBackup below re-hashes them. A full-path backup records none: nothing changes there.
      for (const side of entry.sidecars || []) {
        await fs.promises.copyFile(`${toAbs(path.join(sourceDir, "data"), entry.path)}${side.suffix}`, `${to}${side.suffix}`);
      }
    }
    fs.copyFileSync(path.join(sourceDir, MANIFEST_FILE), path.join(target, MANIFEST_FILE));
    const verified = await verifyBackup(target);
    if (!verified.ok) throw new Error("the copy did not verify");
    return { ok: true, path: target };
  } catch (error) {
    try {
      // Only remove what this run started: a folder without our manifest.
      const ours = readJsonOrNull(path.join(target, MANIFEST_FILE));
      if (!ours || ours.createdAt === manifest.createdAt) fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // ignored: the target was never created
    }
    return { ok: false, path: target, reason: error.message };
  }
}

// ---------------------------------------------------------------------------------------------
// readManifest / verifyBackup

/**
 * Read and sanity-check `manifest.json`. Returns { ok: true, manifest } or a refusal:
 * BACKUP_NOT_FOUND, NO_MANIFEST (unfinished backup), MANIFEST_UNREADABLE.
 */
function readManifest(backupDir) {
  const dir = path.resolve(backupDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return refused(refusal("BACKUP_NOT_FOUND", `There is no backup folder at ${dir}.`,
      "Run 'node tools/lu-update.js list' to see the backups.", { path: dir }));
  }
  const file = path.join(dir, MANIFEST_FILE);
  if (!fs.existsSync(file)) {
    return refused(refusal("NO_MANIFEST", `${path.basename(dir)} is an unfinished backup (no manifest.json).`,
      "Use another backup; an unfinished one is never restored from.", { path: dir }));
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return refused(refusal("MANIFEST_UNREADABLE", `The manifest of ${path.basename(dir)} cannot be read.`,
      "Use another backup.", { path: dir, error: error.message }));
  }
  const valid = manifest && manifest.format === MANIFEST_FORMAT && Array.isArray(manifest.entries) &&
    BACKUP_KINDS.includes(manifest.kind) && manifest.entries.every((e) => isSafeRelative(e.path));
  if (!valid) {
    return refused(refusal("MANIFEST_UNREADABLE", `The manifest of ${path.basename(dir)} is not a backup manifest this tool knows.`,
      "Use another backup, or a newer version of this tool.", { path: dir, format: manifest && manifest.format }));
  }
  return { ok: true, manifest, path: dir };
}

/**
 * Re-hash every file, open every SQLite copy read-only (quick_check + recorded tables).
 * Records the result in `verify.json` beside the manifest unless options.record === false.
 * options.checkedBefore: only for a backup createBackup() just made in this run; its quick_check is not made twice.
 * Returns { ok, name, path, manifest, checked, problems: [{ path, problem }], refusals }.
 */
async function verifyBackup(backupDir, options = {}) {
  const read = readManifest(backupDir);
  if (!read.ok) return { ...read, path: path.resolve(backupDir), problems: [], checked: 0 };
  const { manifest } = read;
  const dir = read.path;
  const problems = [];
  let checked = 0;
  for (const entry of manifest.entries) {
    if (entry.type !== "file") continue;
    checked += 1;
    const file = toAbs(path.join(dir, "data"), entry.path);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      problems.push({ path: entry.path, problem: "missing from the backup" });
      continue;
    }
    if (!st.isFile()) {
      problems.push({ path: entry.path, problem: "not a plain file" });
      continue;
    }
    if (st.size !== entry.size) {
      problems.push({ path: entry.path, problem: `size ${st.size}, expected ${entry.size}` });
      continue;
    }
    if ((await sha256File(file)) !== entry.sha256) {
      problems.push({ path: entry.path, problem: "contents changed (hash differs)" });
      continue;
    }
    if (entry.sqlite) {
      try {
        // checkedBefore: this run checked the copy and took its hash after that. The same hash is the same bytes.
        const known = options.checkedBefore === true && entry.sqlite.quickCheck === "ok";
        const check = known ? { ok: true, result: ["ok"], tables: entry.sqlite.tables || [] } : await storeJob.runStoreJob("quickCheck", [file]);
        const missing = (entry.sqlite.tables || []).filter((name) => !check.tables.includes(name));
        if (!check.ok) problems.push({ path: entry.path, problem: `SQLite check failed: ${check.result.slice(0, 3).join("; ")}` });
        else if (missing.length) problems.push({ path: entry.path, problem: `missing tables: ${missing.join(", ")}` });
      } catch (error) {
        problems.push({ path: entry.path, problem: `cannot open as SQLite: ${error.message}` });
      }
    }
    // FW5 piece A: a fast snapshot's -wal copies are part of the data (design sec 2.2 step 4);
    // verify them exactly like the main they belong to. The copy's SQLite check is replaced by
    // the live quick_check (W1): the copy is proven byte-equal to the checked live file.
    for (const side of entry.sidecars || []) {
      const sideFile = `${file}${side.suffix}`;
      let sideStat;
      try {
        sideStat = fs.lstatSync(sideFile);
      } catch {
        problems.push({ path: `${entry.path}${side.suffix}`, problem: "missing from the backup" });
        continue;
      }
      if (!sideStat.isFile()) {
        problems.push({ path: `${entry.path}${side.suffix}`, problem: "not a plain file" });
        continue;
      }
      if (sideStat.size !== side.size) {
        problems.push({ path: `${entry.path}${side.suffix}`, problem: `size ${sideStat.size}, expected ${side.size}` });
        continue;
      }
      if ((await sha256File(sideFile)) !== side.sha256) {
        problems.push({ path: `${entry.path}${side.suffix}`, problem: "contents changed (hash differs)" });
      }
    }
  }
  const ok = problems.length === 0;
  if (options.record !== false) {
    try {
      writeJsonAtomic(path.join(dir, VERIFY_FILE), { at: new Date().toISOString(), ok, checked, problems });
    } catch {
      // ignored: a read-only backup folder can still be verified, just not marked
    }
  }
  return { ok, name: path.basename(dir), path: dir, manifest, checked, problems, refusals: [] };
}

// ---------------------------------------------------------------------------------------------
// listBackups / pruneBackups / setPinned

function describeFolder(dir, location) {
  const name = path.basename(dir);
  const read = readManifest(dir);
  if (!read.ok) {
    return { name, path: dir, location, complete: false, problem: read.refusals[0].code,
      kind: null, label: null, createdAt: null, evejsVersion: null, luBundle: null,
      sizeBytes: null, verified: false, pinned: false };
  }
  const m = read.manifest;
  const last = readJsonOrNull(path.join(dir, VERIFY_FILE));
  return {
    name,
    path: dir,
    location,
    complete: true,
    kind: m.kind,
    label: m.label,
    createdAt: m.createdAt,
    evejsVersion: m.evejsVersion,
    luBundle: m.luStamp && m.luStamp.bundle != null ? m.luStamp.bundle : null,
    worldDataLevel: m.worldDataLevel,
    sizeBytes: m.totals ? m.totals.bytes : null,
    // Every finished backup was checked before its manifest was written; a later failed
    // `verify` (verify.json) marks it bad.
    verified: last ? last.ok === true : true,
    lastVerifiedAt: last ? last.at : m.createdAt,
    pinned: m.pinned === true,
    installRoot: typeof m.installRoot === "string" ? m.installRoot : null,
  };
}

function backupFolders(root) {
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => path.join(root, d.name));
}

function newestFirst(a, b) {
  const ta = a.createdAt || "";
  const tb = b.createdAt || "";
  if (ta !== tb) return ta < tb ? 1 : -1;
  return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
}

/**
 * Backups in the install's backup root and in the second folder, newest first.
 * options: { backupRoot, secondFolder (undefined = from settings, null = none) }
 */
function listBackups(installRoot, options = {}) {
  const root = path.resolve(options.backupRoot || defaultBackupRoot(installRoot));
  const second = options.secondFolder === undefined ? readSettings(installRoot).secondBackupFolder : options.secondFolder;
  const items = backupFolders(root).map((dir) => describeFolder(dir, "primary"));
  if (second) items.push(...backupFolders(path.resolve(second)).map((dir) => describeFolder(dir, "second")));
  return items.sort(newestFirst);
}

function mb(bytes) {
  if (bytes == null) return "? MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Bytes under a folder (files and links, not following links); unreadable parts count 0. */
function folderBytes(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += folderBytes(p);
    else {
      try {
        total += fs.lstatSync(p).size;
      } catch { /* gone meanwhile */ }
    }
  }
  return total;
}

function appendPruneLog(logFile, lines) {
  if (!lines.length) return;
  const at = new Date().toISOString();
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, lines.map((l) => `${at} ${l}\n`).join(""));
}

/** One screen and log line per removed backup: name and size, and where it was. */
function removalLines(pruned) {
  return ((pruned && pruned.removedItems) || []).map((r) =>
    `Removed old backup ${r.name} (${mb(r.sizeBytes)})${r.location === "second" ? " from the second folder" : ""}.`);
}

/**
 * Keep the newest `keep[kind]` unpinned backups of each automatic kind (default 2 pre-update and
 * 2 pre-restore). Never removes a manual or pinned backup, the newest verified backup, a protected
 * one, or an unfinished folder. A folder that cannot be removed is reported in `failed`, never
 * thrown. Each removal is appended to update.log in that folder (not on a dry run).
 * comingKind: count one more, newer backup of that kind (what a coming update will add).
 * installRoot: count and remove only backups whose manifest names this install (a second folder
 * can be shared by several installs; a backup without that name is left alone).
 * Returns { removed: [names], removedItems: [{ name, sizeBytes, location, path }], kept, failed }.
 */
function pruneBackups(backupRoot, { keep = KEEP_PER_KIND, dryRun = false, protect = [], location = "primary", comingKind = null, installRoot = null } = {}) {
  const root = path.resolve(backupRoot);
  const rule = { ...KEEP_PER_KIND, ...(keep || {}) };
  const items = backupFolders(root).map((dir) => describeFolder(dir, location)).sort(newestFirst);
  const owner = installRoot ? path.resolve(installRoot) : null;
  const complete = items.filter((b) => b.complete && (!owner || (b.installRoot && path.resolve(b.installRoot) === owner)));
  const newestVerified = complete.find((b) => b.verified);
  const removedItems = [];
  const failed = [];
  for (const kind of AUTOMATIC_KINDS) {
    const places = Math.max(0, Number(rule[kind]) - (comingKind === kind ? 1 : 0));
    complete.filter((b) => b.kind === kind && !b.pinned).slice(places).forEach((b) => {
      if (newestVerified && b.name === newestVerified.name) return;
      if ((protect || []).includes(b.name)) return;
      // The whole folder: a pre-update backup also holds program/ and modules/, which the
      // manifest's totals do not count.
      const sizeBytes = folderBytes(b.path);
      if (!dryRun) {
        try {
          // The manifest goes first, so a folder that cannot be removed completely counts as
          // unfinished and is never trusted or restored from.
          fs.rmSync(path.join(b.path, MANIFEST_FILE), { force: true });
          fs.rmSync(b.path, { recursive: true, force: true });
        } catch (error) {
          failed.push({ name: b.name, error: error.message, location });
          return;
        }
      }
      removedItems.push({ name: b.name, sizeBytes, location, path: b.path });
    });
  }
  if (!dryRun) {
    try {
      appendPruneLog(path.join(root, PRUNE_LOG_FILE), [
        ...removalLines({ removedItems }),
        ...failed.map((f) => `Could not remove old backup ${f.name}: ${f.error}`),
      ]);
    } catch { /* the screen still names every removal */ }
  }
  const removed = removedItems.map((r) => r.name);
  return { removed, removedItems, failed, kept: items.map((b) => b.name).filter((n) => !removed.includes(n)) };
}

/**
 * Prune the install's backup folder and (only when named, after a copy reached it) the second
 * folder by the same rule. options: { backupRoot, secondFolder (a folder, or none),
 * keep, protect, dryRun, comingKind }.
 */
function pruneInstall(installRoot, options = {}) {
  const root = path.resolve(options.backupRoot || defaultBackupRoot(installRoot));
  const common = { keep: options.keep, protect: options.protect, dryRun: options.dryRun, comingKind: options.comingKind };
  const result = pruneBackups(root, common);
  // Only after a copy reached it: createBackup names the folder. Other callers leave the second
  // folder as it is until the next backup copies there.
  const second = typeof options.secondFolder === "string" ? options.secondFolder : null;
  if (second && fs.existsSync(path.resolve(second)) && path.resolve(second) !== root) {
    // A second folder may be shared by several installs: only this install's backups count.
    const more = pruneBackups(path.resolve(second), { ...common, location: "second", installRoot });
    result.removed.push(...more.removed.map((n) => `${n} (second folder)`));
    result.removedItems.push(...more.removedItems);
    result.failed.push(...more.failed.map((f) => ({ ...f, name: `${f.name} (second folder)` })));
    // The install's own update.log names them as well: one place lists every removal.
    if (!options.dryRun) {
      try {
        appendPruneLog(path.join(root, PRUNE_LOG_FILE), removalLines(more));
      } catch { /* the screen still names every removal */ }
    }
  }
  return result;
}

/** Free bytes for an unprivileged user on the disk holding `dir` (nearest existing parent). */
function freeBytesAt(dir) {
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const st = fs.statfsSync(at);
  return Number(st.bavail) * Number(st.bsize);
}

/**
 * Size of the backup folder and free disk space, for the update plan and `status`. Above half of
 * the free space it warns and names the backups the keep rule removes next (a dry run: nothing is
 * removed). options: { backupRoot, comingKind, freeBytes(dir) (tests) }.
 * Returns { backupRoot, backupBytes, freeBytes, warn, wouldGo: [{ name, sizeBytes, location }], lines }.
 */
function spaceReport(installRoot, options = {}) {
  const root = path.resolve(options.backupRoot || defaultBackupRoot(installRoot));
  const backupBytes = folderBytes(root);
  let freeBytes = null;
  try {
    freeBytes = (options.freeBytes || freeBytesAt)(root);
  } catch { /* unknown */ }
  const wouldGo = pruneBackups(root, { dryRun: true, comingKind: options.comingKind || null }).removedItems;
  const warn = freeBytes != null && backupBytes > freeBytes / 2;
  const lines = [`Backup folder: ${mb(backupBytes)} in ${root}; free disk space: ${freeBytes == null ? "unknown" : mb(freeBytes)}.`];
  if (warn) {
    lines.push("Warning: the backups use more than half of the free disk space.");
    const when = options.comingKind === "pre-update" ? "after confirm-update" : "at the next backup";
    lines.push(wouldGo.length
      ? `The keep rule removes these ${when}: ${wouldGo.map((b) => `${b.name} (${mb(b.sizeBytes)})`).join(", ")}.`
      : "No backup is due for removal under the keep rule; manual backups are only removed by you.");
  }
  return { backupRoot: root, backupBytes, freeBytes, warn, wouldGo, lines };
}

/** Unfinished backup folders (no manifest) in the install's backup folder and the second folder. */
function listUnfinished(installRoot, options = {}) {
  const root = path.resolve(options.backupRoot || defaultBackupRoot(installRoot));
  const second = options.secondFolder === undefined ? readSettings(installRoot).secondBackupFolder : options.secondFolder;
  const found = [];
  const scan = (dir, location) => {
    for (const p of backupFolders(dir)) {
      if (!BACKUP_NAME_RE.test(path.basename(p))) continue;
      if (fs.existsSync(path.join(p, MANIFEST_FILE))) continue;
      found.push({ name: path.basename(p), path: p, location, sizeBytes: folderBytes(p) });
    }
  };
  scan(root, "primary");
  if (second && path.resolve(second) !== root) scan(path.resolve(second), "second");
  return found;
}

function unfinishedLine(u) {
  return `${u.name} (${mb(u.sizeBytes)})${u.location === "second" ? " in the second folder" : ""}`;
}

const SECOND_UNFINISHED_NOTE = "it may belong to another install that is still writing it, so it is never removed by this " +
  "command; remove it by hand once no install is backing up";

/**
 * The explicit removal of unfinished backup folders (`prune --unfinished`). Never automatic:
 * names each folder and its size, then options.confirm(lines) must say true (or options.yes).
 * Holds the run lock, so a backup still being written is never taken for unfinished.
 * Returns { ok, removed: [{ name, sizeBytes, location }], lines, failed, refusals }.
 */
async function pruneUnfinished(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const lock = acquireRunLock(root, { command: "prune --unfinished" });
  if (!lock.ok) return lock;
  try {
    const state = runState.readState(root);
    if (state) {
      return refused(refusal("RUN_UNFINISHED", `An earlier ${state.op || "restore or update"} on this install did not finish.`,
        `${runState.recoverHint(root, state)} first; it may still need its folders.`, { state }));
    }
    const all = listUnfinished(root, options);
    // Second folder: named only. Its run lock is another install's, so a copy in progress there
    // looks unfinished too.
    const elsewhere = all.filter((u) => u.location === "second").map((u) => `Left alone: ${unfinishedLine(u)}; ${SECOND_UNFINISHED_NOTE}.`);
    const found = all.filter((u) => u.location !== "second");
    if (!found.length) return { ok: true, removed: [], failed: [], lines: [...elsewhere, "No unfinished backup folders to remove in this install."], refusals: [] };
    const lines = ["Unfinished backup folders (never restored from):", ...found.map((u) => `  ${unfinishedLine(u)}`), ...elsewhere, "Remove them?"];
    const yes = options.yes || (typeof options.confirm === "function" ? await options.confirm(lines) : false);
    if (!yes) return refused(refusal("CANCELLED", "No unfinished backup folder was removed.", "Run it again and answer y to remove them."), { lines });
    const removed = [];
    const failed = [];
    const said = [];
    for (const u of found) {
      try {
        fs.rmSync(u.path, { recursive: true, force: true });
        removed.push(u);
        said.push(`Removed unfinished backup ${unfinishedLine(u)}.`);
      } catch (error) {
        failed.push({ name: u.name, error: error.message });
        said.push(`Could not remove unfinished backup ${unfinishedLine(u)}: ${error.message}`);
      }
    }
    try {
      appendPruneLog(path.join(path.resolve(options.backupRoot || defaultBackupRoot(root)), PRUNE_LOG_FILE), said);
    } catch { /* the screen still names every removal */ }
    return { ok: failed.length === 0, removed, failed, lines: [...said, ...elsewhere], refusals: [] };
  } finally {
    lock.release();
  }
}

/**
 * Pin or unpin a finished backup (confirm-update unpins, spec 4.6). With options.secondFolder
 * (a folder, or undefined = from options.installRoot's settings) the same-named copy in the
 * second folder is changed too. Returns { ok, path, pinned, second: path | null }.
 */
function setPinned(backupDir, pinned, options = {}) {
  const read = readManifest(backupDir);
  if (!read.ok) return read;
  writeJsonAtomic(path.join(read.path, MANIFEST_FILE), { ...read.manifest, pinned: Boolean(pinned) });
  let second = null;
  const folder = options.secondFolder !== undefined ? options.secondFolder
    : options.installRoot ? readSettings(options.installRoot).secondBackupFolder : null;
  if (folder) {
    const copy = path.join(path.resolve(folder), path.basename(read.path));
    if (path.resolve(copy) !== read.path) {
      const other = readManifest(copy);
      if (other.ok && other.manifest.createdAt === read.manifest.createdAt) {
        writeJsonAtomic(path.join(copy, MANIFEST_FILE), { ...other.manifest, pinned: Boolean(pinned) });
        second = copy;
      }
    }
  }
  return { ok: true, path: read.path, pinned: Boolean(pinned), second };
}

/** Find a backup by folder name (primary first, then the second folder) or by path. */
function resolveBackup(installRoot, nameOrPath, options = {}) {
  if (!nameOrPath) return null;
  if (path.isAbsolute(nameOrPath) || nameOrPath.includes("/") || nameOrPath.includes("\\")) return path.resolve(nameOrPath);
  const found = listBackups(installRoot, options).find((b) => b.name === nameOrPath);
  return found ? found.path : path.join(path.resolve(options.backupRoot || defaultBackupRoot(installRoot)), nameOrPath);
}

module.exports = {
  createBackup,
  checkRunLock,
  copyToSecondFolder,
  releaseLeaseRow,
  dataRootOverrideRefusal,
  sha256File,
  writeJsonAtomic,
  readJsonOrNull,
  toAbs,
  installFacts,
  verifyBackup,
  readManifest,
  listBackups,
  pruneBackups,
  pruneInstall,
  pruneUnfinished,
  listUnfinished,
  removalLines,
  spaceReport,
  folderBytes,
  setPinned,
  resolveBackup,
  acquireRunLock,
  runLockPath,
  composeLockPath,
  COMPOSE_LOCK_SCOPE,
  acquireMaintenanceLease,
  acquireStoreLeases,
  copySqlite,
  copyFileHashed,
  quickCheck,
  readSettings,
  writeSettings,
  defaultBackupRoot,
  refusal,
  isSafeRelative,
  MANIFEST_FILE,
  VERIFY_FILE,
  MANIFEST_FORMAT,
  BACKUP_KINDS,
  AUTOMATIC_KINDS,
  KEEP_PER_KIND,
  PRUNE_LOG_FILE,
  MAINTENANCE_LEASE_MS,
  SETTINGS_PATH,
  DEFAULT_BACKUP_ROOT,
  uniqueBackupDir,
  TOOL_NAME,
  TOOL_VERSION,
};
