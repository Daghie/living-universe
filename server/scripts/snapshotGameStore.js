"use strict";

// A consistent copy of the live game store, taken while the server is running.
//
// Every piece of static reference data this server has -- solar systems, NPC
// profiles, structure types, item types -- lives in the game store, not in
// files beside it. So a script that points EVEJS_GAMESTORE_DATA_DIR at an
// empty directory does not get a clean world, it gets no world at all: zero
// systems, zero profiles, and failures that look like bugs in the thing you
// are testing.
//
// The other option is the persistence lease. A played world holds it, and a
// second `world` owner waits 35 seconds and then throws. That is correct
// behaviour and not worth working around.
//
// So: VACUUM INTO from a read-only connection. SQLite writes a consistent
// snapshot of a live WAL database without taking the write lock, which means
// a verify script can run against a real world without stopping the server
// and without touching it.

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_SOURCE = path.join(__dirname, "../../_local/gameStore/gamestore.sqlite");

function quoteForSql(filePath) {
  return filePath.replace(/\\/g, "/").replace(/'/g, "''");
}

// Static reference data -- solar systems, item types, NPC profiles, structure
// types -- is JSON under the data directory, not rows in the database. The
// snapshot alone therefore yields a world with zero systems in it.
//
// The tree is 526 MB, most of it celestials, so copying it per run is not on.
// Almost all of it is read-only in practice, so it gets junctioned, and only
// the tables a caller says it will write are copied. A table that is written
// through a junction would reach the live world, which is why the write set
// is explicit rather than guessed.
const DEFAULT_WRITABLE_TABLES = Object.freeze([
  "alliances",
  "corporations",
  "characters",
  "structures",
  "structureTypes",
]);

// The snapshot inherits the live world's persistence-owner row, lease and all.
// Nothing is holding that lease in the copy, but the row still looks live, so
// the next opener waits out its expiry -- 22 seconds of nothing, once per run.
// Clearing it costs one statement and is safe by definition: this database is
// a copy no other process knows about.
function clearInheritedLease(databasePath) {
  let Database;
  try {
    Database = require("better-sqlite3");
  } catch (_error) {
    return false;
  }
  let db = null;
  try {
    db = new Database(databasePath);
    db.prepare("DELETE FROM _persistence_owners").run();
    return true;
  } catch (_error) {
    // An older snapshot may predate the table. Waiting out a lease is a
    // slower run, not a broken one.
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_error) {
        // Nothing to salvage.
      }
    }
  }
}

function mirrorStaticTables(sourceDataDir, targetDataDir, options = {}) {
  const linked = [];
  const copied = [];
  if (!fs.existsSync(sourceDataDir)) {
    return { linked, copied };
  }
  const writable = new Set(
    Array.isArray(options.writableTables) ? options.writableTables : DEFAULT_WRITABLE_TABLES,
  );

  for (const entry of fs.readdirSync(sourceDataDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const from = path.join(sourceDataDir, entry.name);
    const to = path.join(targetDataDir, entry.name);
    if (fs.existsSync(to)) continue;

    if (writable.has(entry.name)) {
      try {
        fs.cpSync(from, to, { recursive: true });
        copied.push(entry.name);
      } catch (_error) {
        fs.mkdirSync(to, { recursive: true });
      }
      continue;
    }

    try {
      fs.symlinkSync(from, to, "junction");
      linked.push(entry.name);
    } catch (_error) {
      // No junction privileges: fall back to leaving the table absent, which
      // reads as an empty static table rather than silently sharing the live
      // one.
    }
  }

  return { linked, copied };
}

// The layout matters. gameStore resolves its database as
// `path.resolve(DATA_DIR, "..", "gamestore.sqlite")`, so the snapshot has to
// sit one level *above* the directory handed to EVEJS_GAMESTORE_DATA_DIR:
//
//   <root>/gamestore.sqlite   the snapshot
//   <root>/data/              empty, and where writes land
//
// Point the env var at <root>/data. Put the database inside it instead and
// every static table silently falls back to empty, which is the failure this
// comment exists to save you.
//
// `data/` is deliberately left empty rather than linked at the live tree:
// everything static comes out of the snapshot, and a junction would put this
// script's writes into the world you play.
//
// Snapshots are ~200 MB and take about a second, so the same one is reused
// until it goes stale. Pass `maxAgeMs: 0` to force a fresh one.
function ensureSnapshot(options = {}) {
  const sourcePath = path.resolve(options.sourcePath || DEFAULT_SOURCE);
  const label = String(options.label || "gamestore-snapshot");
  const maxAgeMs = options.maxAgeMs === undefined ? 30 * 60_000 : Number(options.maxAgeMs);
  // Never default to os.tmpdir(): the snapshot is a ~200 MB copy of the live store. Use an
  // explicit targetDir or the EVEJS_SNAPSHOT_DIR parent directory, otherwise fail clearly.
  const configuredParent = String(process.env.EVEJS_SNAPSHOT_DIR || "").trim();
  if (!options.targetDir && !configuredParent) {
    return {
      success: false,
      errorMsg: "SNAPSHOT_DIR_NOT_CONFIGURED: set EVEJS_SNAPSHOT_DIR to a scratch directory (not /tmp) or pass targetDir",
    };
  }
  const rootDir = options.targetDir || path.join(configuredParent, label);
  const targetDir = path.join(rootDir, "data");
  const targetPath = path.join(rootDir, "gamestore.sqlite");

  if (!fs.existsSync(sourcePath)) {
    return { success: false, errorMsg: `SOURCE_NOT_FOUND: ${sourcePath}` };
  }

  if (fs.existsSync(targetPath) && maxAgeMs > 0) {
    const ageMs = Date.now() - fs.statSync(targetPath).mtimeMs;
    if (ageMs < maxAgeMs) {
      return { success: true, dataDir: targetDir, path: targetPath, reused: true, ageMs };
    }
  }

  fs.rmSync(rootDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  let Database;
  try {
    Database = require("better-sqlite3");
  } catch (error) {
    return { success: false, errorMsg: `BETTER_SQLITE3_UNAVAILABLE: ${error.message}` };
  }

  const startedAtMs = Date.now();
  let db = null;
  try {
    db = new Database(sourcePath, { readonly: true });
    // The live server checkpoints on its own schedule; wait rather than fail
    // if we land on one.
    db.pragma("busy_timeout = 30000");
    db.exec(`VACUUM INTO '${quoteForSql(targetPath)}'`);
  } catch (error) {
    return { success: false, errorMsg: `SNAPSHOT_FAILED: ${error.message}` };
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_error) {
        // Closing a read-only handle cannot lose data.
      }
    }
  }

  clearInheritedLease(targetPath);
  const linked = mirrorStaticTables(path.join(path.dirname(sourcePath), "data"), targetDir, options);

  return {
    success: true,
    dataDir: targetDir,
    path: targetPath,
    reused: false,
    elapsedMs: Date.now() - startedAtMs,
    bytes: fs.statSync(targetPath).size,
    linkedTables: linked.linked,
    copiedTables: linked.copied,
  };
}

module.exports = { ensureSnapshot, DEFAULT_SOURCE };

if (require.main === module) {
  const result = ensureSnapshot({ maxAgeMs: 0 });
  if (!result.success) {
    console.error(result.errorMsg);
    process.exit(1);
  }
  console.log(
    `snapshot ${result.dataDir} (${(result.bytes / 1048576).toFixed(0)} MB in ${(result.elapsedMs / 1000).toFixed(1)}s)`,
  );
}
