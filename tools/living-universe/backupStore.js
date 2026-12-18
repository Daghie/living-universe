"use strict";

// The backup folder, behind one seam.
//
// `createBackups(databasePath)` was already injected into livingWorldReset as a
// dependency -- statBackup, statDatabase, rehearseRestore -- and that half was
// testable. The *folder* was not: listBackups, pruneBackups, writeBackup,
// sidecarPathFor, backupStamp, describeSize and describeAge were inline `fs`
// behind no interface, exported one by one off the bottom of reset-npc-world.js
// so the tests could reach them. `writeBackup` called `createBackups` twice on
// its own, rather than being handed one.
//
// createBackupStore(directory, { databasePath }) is that folder as one object,
// so a caller passes a store the way it already passes a catalog and a crews
// reader, and a test passes a scratch directory instead of monkey-patching fs.
//
// WHAT THE FOLDER IS FOR
//
// Asking an operator to produce "a consistent SQLite file, not a live copy" is
// asking them to know why a live copy is not consistent. The tool knows, so the
// tool takes the backup: VACUUM INTO writes a transactionally consistent copy of
// the world from a read-only handle, including everything sitting in the WAL,
// which is precisely the file the freshness and restore gates are looking for.
//
// Each backup carries a sidecar .json naming the world it came from, so a folder
// of backups is readable a year later and a restore can say what it is about to
// overwrite and with what.

const fs = require("fs");
const os = require("os");
const path = require("path");

const { tableNamesIn } = require(path.join(__dirname, "./worldFilePolicy"));

const BACKUPS_KEPT = 5;

// The three tables a backup is checked against. A file that opens but holds
// none of them is a backup of something else.
const VERIFIED_TABLES = Object.freeze(["npcRuntimeState", "characters", "items"]);

function defaultOpenDatabase(repoRoot) {
  return (databasePath, { readonly }) => {
    let Database;
    try {
      Database = require(path.join(repoRoot, "server/node_modules/better-sqlite3"));
    } catch (_error) {
      throw new Error(
        "better-sqlite3 is not installed - run `npm --prefix server ci` first.",
      );
    }
    return new Database(databasePath, { readonly, fileMustExist: true });
  };
}

function backupStamp(atMs) {
  const pad = (value) => String(value).padStart(2, "0");
  const at = new Date(atMs);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}` +
    `_${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

function describeSize(bytes) {
  const kb = Number(bytes) / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
  const mb = kb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function describeAge(atMs, nowMs = Date.now()) {
  const minutes = Math.max(0, Math.round((nowMs - atMs) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute(s) ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour(s) ago`;
  return `${Math.round(hours / 24)} day(s) ago`;
}

function sidecarPathFor(backupPath) {
  return `${backupPath.replace(/\.sqlite$/i, "")}.json`;
}

// Backup evidence: what livingWorldReset's preflight is handed. `rehearseRestore`
// is the one that earns its place -- it opens the backup as a database and reads
// back the tables the reset is about to clear, so an operator learns the file is
// unreadable before the world is gone rather than after.
function createBackups(databasePath, { openDatabase } = {}) {
  const open = openDatabase || defaultOpenDatabase(path.resolve(__dirname, "../.."));
  return {
    statBackup(backupPath) {
      try {
        const stat = fs.statSync(backupPath);
        return { exists: stat.isFile(), modifiedAtMs: stat.mtimeMs, sizeBytes: stat.size };
      } catch (_error) {
        return { exists: false };
      }
    },
    statDatabase() {
      // The WAL carries committed writes the main file has not absorbed, so a
      // backup taken before the last checkpoint is stale even when the .sqlite
      // mtime says otherwise. Both files count.
      //
      // `-shm` does NOT, and the difference is not academic. It is the WAL
      // index: derived from the WAL, rebuilt on demand, removed on a clean
      // close, and holding no committed data of its own. It is also touched by
      // merely *opening* the database, including read-only -- so counting it
      // means the act of taking a backup stamps the world newer than the backup,
      // and every run refuses with BACKUP_STALE on a backup that is seconds old.
      // Found exactly that way.
      let newest = 0;
      for (const suffix of ["", "-wal"]) {
        try {
          newest = Math.max(newest, fs.statSync(`${databasePath}${suffix}`).mtimeMs);
        } catch (_error) { /* a missing WAL is a checkpointed world */ }
      }
      return { modifiedAtMs: newest };
    },
    rehearseRestore(backupPath, { tables }) {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lu-restore-rehearsal-"));
      const restored = path.join(scratch, "restored.sqlite");
      try {
        fs.copyFileSync(backupPath, restored);
        const db = open(restored, { readonly: true });
        try {
          const present = tableNamesIn(db);
          const counts = {};
          for (const table of tables) {
            if (!present.has(table)) continue;
            counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
          }
          if (!Object.keys(counts).length) {
            return {
              ok: false,
              errorMsg: `${backupPath} opened, but none of the tables the reset clears are in it. ` +
                "That is a backup of a different database.",
            };
          }
          return { ok: true, tables: counts, restoredFrom: backupPath };
        } finally {
          db.close();
        }
      } catch (error) {
        return { ok: false, errorMsg: `${backupPath} did not open as a database: ${error.message}` };
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}

/**
 * The backup folder as one object.
 *
 * `databasePath` is the world the store backs up and restores; a store with no
 * world is still useful for `list` and `prune`, which is what `backups` does.
 */
function createBackupStore(directory, options = {}) {
  const { databasePath, keep = BACKUPS_KEPT, openDatabase } = options;
  const open = openDatabase || defaultOpenDatabase(path.resolve(__dirname, "../.."));
  // Made once and handed to the steps that need it, rather than constructed
  // twice inside writeBackup as it used to be.
  const evidence = databasePath ? createBackups(databasePath, { openDatabase: open }) : null;

  function requireWorld(what) {
    if (!databasePath) {
      throw new Error(`this backup store has no world to ${what}`);
    }
    return evidence;
  }

  // Sorted newest first. A file with no readable sidecar is still listed -- a
  // backup someone dropped in by hand is still a backup -- it is just described
  // by its own timestamp rather than by what it says about itself.
  function list() {
    let names;
    try {
      names = fs.readdirSync(directory);
    } catch (_error) {
      return [];
    }
    const rows = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith(".sqlite")) continue;
      const backupPath = path.join(directory, name);
      let stat;
      try {
        stat = fs.statSync(backupPath);
      } catch (_error) {
        continue;
      }
      if (!stat.isFile()) continue;
      let sidecar = {};
      try {
        sidecar = JSON.parse(fs.readFileSync(sidecarPathFor(backupPath), "utf8")) || {};
      } catch (_error) { /* a hand-dropped backup has no sidecar */ }
      rows.push({
        path: backupPath,
        name,
        takenAtMs: Number(sidecar.takenAtMs) || stat.mtimeMs,
        sizeBytes: stat.size,
        source: String(sidecar.source || ""),
        kind: String(sidecar.kind || (name.startsWith("before-restore-") ? "before-restore" : "backup")),
      });
    }
    return rows.sort((left, right) => right.takenAtMs - left.takenAtMs);
  }

  function latest() {
    return list()[0] || null;
  }

  // Retention is per kind. A safety copy taken before a restore is not a backup
  // the operator asked for, and letting the two compete for the same five slots
  // is how asking for one restore silently discards four deliberate backups.
  function prune(keepThisMany = keep) {
    if (!keepThisMany) return [];
    const removed = [];
    const byKind = new Map();
    for (const row of list()) {
      if (!byKind.has(row.kind)) byKind.set(row.kind, []);
      byKind.get(row.kind).push(row);
    }
    for (const rows of byKind.values()) {
      for (const row of rows.slice(keepThisMany)) {
        try {
          fs.rmSync(row.path, { force: true });
          fs.rmSync(sidecarPathFor(row.path), { force: true });
          removed.push(row);
        } catch (_error) { /* a backup that will not delete is not worth failing over */ }
      }
    }
    return removed;
  }

  // One consistent copy, then proof that it opens and holds the tables the reset
  // clears. An unverified backup is a file, not a safety net.
  function write({ kind = "backup", keep: keepThisMany = keep } = {}) {
    const backups = requireWorld("write to");
    fs.mkdirSync(directory, { recursive: true });
    const takenAtMs = Date.now();
    const prefix = kind === "backup" ? "world" : kind;
    // VACUUM INTO refuses to write over an existing file, and two backups inside
    // the same second share a timestamp. Rare by hand, routine in a test.
    let backupPath = path.join(directory, `${prefix}-${backupStamp(takenAtMs)}.sqlite`);
    for (let attempt = 2; fs.existsSync(backupPath); attempt += 1) {
      backupPath = path.join(directory, `${prefix}-${backupStamp(takenAtMs)}-${attempt}.sqlite`);
    }

    const db = open(databasePath, { readonly: true });
    try {
      // SQLite takes this path literally; a Windows backslash inside a string
      // literal is an escape waiting to happen, and forward slashes are accepted
      // on every platform.
      db.prepare("VACUUM INTO ?").run(backupPath.replace(/\\/g, "/"));
    } finally {
      db.close();
    }

    const rehearsal = backups.rehearseRestore(backupPath, { tables: VERIFIED_TABLES });
    if (!rehearsal.ok) {
      fs.rmSync(backupPath, { force: true });
      throw new Error(`the backup was written but would not open: ${rehearsal.errorMsg}`);
    }

    const sizeBytes = fs.statSync(backupPath).size;
    // Said here, plainly, rather than three steps later as BACKUP_STALE. If the
    // world moved on while the snapshot was being written, the operator wants to
    // hear it beside the backup it applies to.
    const worldAtMs = backups.statDatabase().modifiedAtMs;
    const overtaken = worldAtMs > fs.statSync(backupPath).mtimeMs;
    fs.writeFileSync(sidecarPathFor(backupPath), `${JSON.stringify({
      kind,
      source: databasePath,
      takenAtMs,
      sizeBytes,
      tables: rehearsal.tables,
    }, null, 2)}\n`);

    return {
      path: backupPath,
      takenAtMs,
      sizeBytes,
      overtaken,
      removed: prune(keepThisMany),
    };
  }

  return Object.freeze({
    directory,
    databasePath: databasePath || null,
    backups: evidence,
    list,
    latest,
    prune,
    write,
    sidecarPathFor,
    describeSize,
    describeAge,
    backupStamp,
  });
}

module.exports = {
  BACKUPS_KEPT,
  VERIFIED_TABLES,
  backupStamp,
  createBackupStore,
  createBackups,
  describeAge,
  describeSize,
  sidecarPathFor,
};
