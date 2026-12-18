#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
"use strict";

/**
 * upgrade-legacy-save.js  (offline maintenance command)
 *
 * Brings a game save written by an older release to the current format, in
 * place. This is the one-time step that startup asks for with "Legacy Eve.js
 * game database ... Convert it manually" or "needs the one-time upgrade";
 * setup runs it for the player so they never have to move files by hand. It
 * can be run again at any time: a save in the current format is left as it is.
 *
 * What it does, in this order:
 *   1. stops at once (exit 0) when there is no save yet or the save is already
 *      in the current format;
 *   2. checks there is room for a second copy of the save;
 *   3. writes the upgraded save to a new file next to it:
 *      - a save from before the shared game schema is converted with
 *        server/src/gameStore/migrateSharedStore.js;
 *      - a schema 35 save is rebuilt in the current schema with
 *        server/src/gameStore/rebuildSharedStore.js.
 *      Both read the save, including changes still in its -wal file, verify
 *      every row they write, and remove the retired 24.01 AIR career goal data:
 *      career progress and claimed rewards move into the Career Program
 *      achievements (server/src/gameStore/careerSaveRetirement.js). The
 *      converter also folds the older split layouts (structures, mining) and
 *      retires legacy groups that only ever held an empty object;
 *   4. checks the new file passes the same check as server startup;
 *   5. records the staged and original file proofs, then moves the original
 *      save and its -wal, -shm and -journal files, unchanged, into
 *      <store>/backup-<date>-pre-shared-schema/ (a save from before the shared
 *      schema) or <store>/backup-<date>-pre-schema-<version>/;
 *   6. publishes the new file as gamestore.sqlite without overwriting an
 *      existing save.
 * Converting a save from before the shared schema also leaves out wallet
 * journal lines from before the wallet cap whose amounts are too large for the
 * new format, and lowers an out-of-range old balance copy on a character
 * record to the wallet limit. Both are reported; the backup still has the
 * originals. It removes and counts drones and fighters left in space without a
 * pilot: 261115.2 and older saved them still moving, and they flew off after
 * every restart. The backup still has them.
 * Rebuilding a schema 35 save also saves any batch left in its save journal,
 * through the store's own recovery: a row the schema refuses is set aside and
 * reported, as the server would do.
 * If the swap is interrupted, the recovery marker refuses writers and a normal
 * retry finishes the same marked swap when the staged save, original and
 * sidecars still match; the original files are never left half-moved.
 *
 * Then, for a converted save and for a current one alike, every saved dungeon
 * instance that has no part fingerprints yet (subtree_digests) is saved once
 * with them. The server rewrites such an instance in full the first time it
 * saves it, about 10 ms each, and a whole save's worth in one batch held the
 * database long enough at startup for the scheduler to time out. The rows are
 * saved with the same text and fingerprints the server would write, so their
 * content does not change. This step runs under the maintenance owner lease,
 * so it refuses to run beside the server.
 *
 * The server must be stopped. The converter refuses a save with a live writer,
 * and this command refuses a save whose files change while it converts.
 *
 *   node tools/Maintenance/upgrade-legacy-save.js [--store-root <folder>]
 *   node tools/Maintenance/upgrade-legacy-save.js --check [--store-root <folder>]
 *
 *   --check       change nothing; exit 0 when nothing needs doing, 3 when the
 *                 save is in an older format or has dungeon instances without
 *                 fingerprints, 1 when the save cannot be used
 *   --store-root  the store (default: the one the server uses, _local/gameStore)
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { acquireNativeLuSaveLock, assertNoInterruptedLuUpdate, beginSaveSwap, finishSaveSwap, nativeLuInstallForGame,
  pendingSaveSwap, readSaveSwap, withSaveSwapLock } = require("../../server/src/gameStore/sharedSaveSwap");
const { assertOutsideSourceStore, resolveStoreRoot } = require("../../server/src/gameStore/storeRoot");

const DATABASE_NAME = "gamestore.sqlite";
const SIDECARS = ["-wal", "-shm", "-journal"];
const EXIT_NEEDS_UPGRADE = 3;
const DUNGEON_TABLE = "dungeonRuntimeState";
// About 2 s of full rewrites per transaction.
const DIGEST_BATCH_ROWS = 200;
// The offline digest pass can take much longer than the default 30 s lease.
const DIGEST_LEASE_MS = 5 * 60_000;
const DIGEST_RENEW_INTERVAL_MS = 30_000;

function parseArguments(argv) {
  const options = { check: false, storeRoot: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (argument === "--store-root" && argv[index + 1]) options.storeRoot = path.resolve(argv[++index]);
    else throw new Error("Usage: node tools/Maintenance/upgrade-legacy-save.js [--check] [--store-root <folder>]");
  }
  return options;
}

// "none" (no save yet), "current", "legacy" (from before the shared schema) or
// "previous" (schema 35). Anything else throws with the same message server
// startup would print.
function classifySave(file) {
  const { prepareSharedStore } = require("../../server/src/gameStore/startupSharedStore");
  try {
    prepareSharedStore(file, { checkOnly: true });
    return fs.existsSync(file) ? "current" : "none";
  } catch (error) {
    if (error && error.code === "GAMESTORE_LEGACY_SCHEMA") return "legacy";
    if (error && error.code === "GAMESTORE_SAVE_UPGRADE_REQUIRED") return "previous";
    throw error;
  }
}

function presentFiles(file) {
  return [file, ...SIDECARS.map(suffix => file + suffix)].filter(candidate => fs.existsSync(candidate));
}

// The -shm file is SQLite's shared-memory index; reading the save updates it,
// so only the files that hold data are compared.
function fingerprint(file) {
  return presentFiles(file).filter(candidate => !candidate.endsWith("-shm")).map(candidate => {
    const stat = fs.statSync(candidate);
    return `${path.basename(candidate)}:${stat.size}:${stat.mtimeMs}`;
  }).join("|");
}

function saveSize(file) {
  return presentFiles(file).reduce((total, candidate) => total + fs.statSync(candidate).size, 0);
}

function assertFreeSpace(directory, needed) {
  if (typeof fs.statfsSync !== "function") return;
  const stats = fs.statfsSync(directory);
  const free = Number(stats.bavail) * Number(stats.bsize);
  if (free < needed) {
    const gb = bytes => (bytes / 1024 ** 3).toFixed(1);
    throw new Error(`Converting the save needs about ${gb(needed)} GB free on this drive; ${gb(free)} GB is free. Free some space and try again.`);
  }
}

function today() {
  const now = new Date();
  const pad = value => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function uniquePath(base, extension = "") {
  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? `${base}${extension}` : `${base}-${attempt}${extension}`;
    if (!fs.existsSync(candidate) && !SIDECARS.some(suffix => fs.existsSync(candidate + suffix))) return candidate;
  }
}

function openDatabase(file, options) {
  // The server's copy of better-sqlite3, so this also runs inside the Docker image.
  const Database = require(require.resolve("better-sqlite3", { paths: [path.join(__dirname, "..", "..", "server")] }));
  return new Database(file, options);
}

// The view keys of saved dungeon instances without part fingerprints. The
// typed table keeps the fingerprints; the view only accepts them on write. A
// save from before the fingerprint column lists every instance.
function dungeonKeysWithoutDigests(db) {
  const columns = db.prepare("SELECT name FROM pragma_table_info('dungeon_instances')").pluck().all();
  if (columns.length === 0) return [];
  return db.prepare(columns.includes("subtree_digests")
    ? "SELECT legacy_key FROM dungeon_instances WHERE subtree_digests IS NULL ORDER BY row_id"
    : "SELECT legacy_key FROM dungeon_instances ORDER BY row_id").pluck().all();
}

// Read without changing the save.
function countDungeonRowsWithoutDigests(file) {
  if (!fs.existsSync(file)) return 0;
  const db = openDatabase(file, { readonly: true, fileMustExist: true });
  try {
    return dungeonKeysWithoutDigests(db).length;
  } finally {
    db.close();
  }
}

// Saves each dungeon instance that has no fingerprints once, in the text the
// server saves (JSON.stringify of the parsed row), so the server's next save of
// an unchanged part is skipped. Returns how many instances were saved.
function fillDungeonDigests(file, { log = console.log } = {}) {
  if (countDungeonRowsWithoutDigests(file) === 0) return 0;
  const crypto = require("node:crypto");
  const sqliteStore = require("../../server/src/gameStore/sqliteStore");
  sqliteStore.init(file);
  let fence = null;
  try {
    try {
      fence = sqliteStore.acquirePersistenceOwner(
        "maintenance", `upgrade-legacy-save:${process.pid}:${crypto.randomUUID()}`,
        { leaseMs: DIGEST_LEASE_MS });
    } catch (error) {
      if (String(error && error.code || "").startsWith("PERSISTENCE_OWNER")) {
        throw new Error("The saved game is in use, probably by the server. Stop the server and try again.");
      }
      throw error;
    }
    let lastRenewal = Date.now();
    const renewIfNeeded = () => {
      if (Date.now() - lastRenewal >= DIGEST_RENEW_INTERVAL_MS) {
        fence = sqliteStore.renewPersistenceOwner(fence, { leaseMs: DIGEST_LEASE_MS });
        lastRenewal = Date.now();
      }
    };
    // Opened after init, which adds the fingerprint column to an older save.
    const select = openDatabase(file, { readonly: true, fileMustExist: true });
    let keys;
    try {
      keys = dungeonKeysWithoutDigests(select);
      log(`Saving ${keys.length} dungeon site(s) once in the new layout so the first server start is quick ...`);
      const read = select.prepare(`SELECT json FROM "${DUNGEON_TABLE}" WHERE key = ?`).pluck();
      for (let start = 0; start < keys.length; start += DIGEST_BATCH_ROWS) {
        const upserts = [];
        for (const key of keys.slice(start, start + DIGEST_BATCH_ROWS)) {
          renewIfNeeded();
          const json = read.get(key);
          if (typeof json === "string") upserts.push([key, JSON.stringify(JSON.parse(json))]);
        }
        renewIfNeeded();
        sqliteStore.applyChanges(DUNGEON_TABLE, upserts, [], fence);
        renewIfNeeded();
      }
    } finally {
      select.close();
    }
    return keys.length;
  } finally {
    try {
      if (fence) sqliteStore.releasePersistenceOwner(fence);
    } finally {
      sqliteStore.close();
    }
  }
}

async function upgradeLegacySave(storeRoot, { log = console.log } = {}) {
  const file = assertOutsideSourceStore(path.join(storeRoot, DATABASE_NAME));
  const install = nativeLuInstallForGame(file);
  if (!install) return upgradeStore(file, log);

  // Share the native LU updater's lock before staging or inspecting a missing save.
  // The per-store SQLite lock still protects standalone recovery and Docker volumes.
  const lock = acquireNativeLuSaveLock(install, "setup-save-upgrade");
  try {
    assertNoInterruptedLuUpdate(install);
    return await upgradeStore(file, log);
  } finally { lock.release(); }
}

function upgradeStore(file, log) {
  if (pendingSaveSwap(file) !== "marked" && !fs.existsSync(file)) return { status: classifySave(file) };
  return withSaveSwapLock(file, () => upgradeLocked(file, log));
}

async function upgradeLocked(file, log) {
  const storeRoot = path.dirname(file);
  const { assertSharedStore, prepareSharedStore } = require("../../server/src/gameStore/startupSharedStore");
  if (pendingSaveSwap(file) === "marked") {
    const backupDir = finishSaveSwap(file, assertSharedStore);
    prepareSharedStore(file, { checkOnly: true });
    return { status: "recovered", backupDir, dungeonSitesSaved: fillDungeonDigests(file, { log }) };
  }
  const state = classifySave(file);
  if (state === "current") {
    const dungeonSitesSaved = fillDungeonDigests(file, { log });
    return dungeonSitesSaved > 0 ? { status: "filled", dungeonSitesSaved } : { status: state };
  }
  if (state !== "legacy" && state !== "previous") return { status: state };

  const size = saveSize(file);
  // The converter stages a full copy and verifies it before publishing.
  assertFreeSpace(storeRoot, Math.ceil(size * 1.5));

  const before = fingerprint(file);
  const converted = path.join(storeRoot, `gamestore.shared-${randomUUID()}.sqlite`);
  log(`Converting ${(size / 1024 ** 2).toFixed(0)} MB of saved game. This can take several minutes ...`);
  const { SCHEMA_VERSION } = require("../../server/src/gameStore/shared-schema/version");
  let droppedWalletHistory = [];
  let removedAbandonedInSpace = [];
  let retiredEmptyGroups = [];
  let careerRetirement = null;
  let leftOutTables = [];
  let setAside = [];
  try {
    if (state === "legacy") {
      const { migrateSharedStore } = require("../../server/src/gameStore/migrateSharedStore");
      ({ droppedWalletHistory = [], removedAbandonedInSpace = [], retiredEmptyGroups = [], careerRetirement = null } =
        await migrateSharedStore(file, converted));
    } else {
      const { rebuildSharedStore } = require("../../server/src/gameStore/rebuildSharedStore");
      ({ career: careerRetirement, leftOutTables, setAside } = rebuildSharedStore(file, converted));
    }
    prepareSharedStore(converted, { checkOnly: true });
    if (fingerprint(file) !== before) {
      throw new Error("The save changed while it was being converted. Stop the server and any other EvEJS tool, then try again.");
    }
  } catch (error) {
    fs.rmSync(converted, { force: true });
    throw error;
  }

  const backupDir = uniquePath(path.join(storeRoot,
    `backup-${today()}-${state === "legacy" ? "pre-shared-schema" : `pre-schema-${SCHEMA_VERSION}`}`));
  // PR #696: the marked swap proves the staged, original and sidecar files before any rename and
  // finishes a cut-off run (pendingSaveSwap) on the next attempt.
  beginSaveSwap(file, converted, backupDir);
  finishSaveSwap(file, assertSharedStore);

  prepareSharedStore(file, { checkOnly: true });
  const dungeonSitesSaved = fillDungeonDigests(file, { log });
  return {
    status: "upgraded", backupDir, droppedWalletHistory, removedAbandonedInSpace, retiredEmptyGroups,
    careerRetirement, leftOutTables, setAside, dungeonSitesSaved,
  };
}

// What the removal of the retired AIR career goal data did, in plain lines.
function careerRetirementLines({ careerRetirement: career, leftOutTables = [], setAside = [] }) {
  const lines = [];
  if (career && (career.characters > 0 || career.missionChainsFolded > 0)) {
    lines.push(`Moved the old AIR career goal progress of ${career.characters} character(s) into the Career Program ` +
      `achievements; ${career.claimsMarked} career reward(s) already claimed stay claimed.`);
  }
  if (career && career.pendingClaimsPaid > 0) {
    lines.push(`${career.pendingClaimsPaid} career reward claim(s) still being paid had already paid out and count as claimed.`);
  }
  if (career && career.pendingClaimsUnpaid > 0) {
    lines.push(`${career.pendingClaimsUnpaid} career reward claim(s) still being paid had paid nothing; the matching achievement rewards can be claimed.`);
  }
  const retired = leftOutTables.filter(({ name }) => name.includes("career"));
  const other = leftOutTables.filter(({ name }) => !name.includes("career"));
  if (retired.length > 0) {
    const rows = retired.reduce((total, { rows: count }) => total + count, 0);
    lines.push(`Removed ${retired.length} retired career table(s) holding ${rows} row(s).`);
  }
  for (const { name, rows } of other) lines.push(`Left out table ${name} (${rows} row(s)): the current format has no such table.`);
  for (const { table, key, error } of setAside) {
    lines.push(`Set aside an unsaved change to ${table} ${key}: ${error}`);
  }
  return lines;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const storeRoot = options.storeRoot || resolveStoreRoot();
  if (options.check) {
    const file = assertOutsideSourceStore(path.join(storeRoot, DATABASE_NAME));
    assertNoInterruptedLuUpdate(nativeLuInstallForGame(file));
    if (pendingSaveSwap(file) === "marked") {
      readSaveSwap(file);
      console.log("A Setup save upgrade was interrupted. Rerun Setup to finish the marked swap.");
      return EXIT_NEEDS_UPGRADE;
    }
    const state = classifySave(file);
    if (state === "legacy" || state === "previous") {
      const format = state === "legacy" ? "the old" : "the previous";
      console.log(`The saved game is in ${format} format and needs a one-time upgrade. The original is kept in a backup folder.`);
      return EXIT_NEEDS_UPGRADE;
    }
    const withoutDigests = state === "current" ? countDungeonRowsWithoutDigests(file) : 0;
    if (withoutDigests > 0) {
      console.log(`The saved game has ${withoutDigests} dungeon site(s) to save once in the new layout, so the server starts quickly.`);
      return EXIT_NEEDS_UPGRADE;
    }
    console.log(state === "none" ? "No saved game yet." : "The saved game is in the current format.");
    return 0;
  }
  const result = await upgradeLegacySave(storeRoot);
  if (result.status === "filled") {
    console.log(`Saved ${result.dungeonSitesSaved} dungeon site(s) in the new layout. The saved game is ready.`);
  } else if (result.status === "recovered") {
    console.log(`Finished the interrupted save upgrade. The original save is kept unchanged in "${result.backupDir}".`);
  } else if (result.status === "upgraded") {
    console.log("The saved game was upgraded to the current format.");
    for (const { table, key, ledger, count, loweredTo } of result.droppedWalletHistory) {
      console.log(loweredTo === undefined
        ? `Removed ${count} old wallet history line(s) from ${table} ${key} (${ledger}): their amounts are above what the new format stores.`
        : `Lowered the old copy of the balance on ${table} ${key} to the wallet limit of ${loweredTo.toLocaleString("en-US")} ISK.`);
    }
    const abandoned = result.removedAbandonedInSpace;
    if (abandoned.length > 0) {
      const fighters = abandoned.filter(({ categoryID }) => categoryID === 87).length;
      console.log(`Removed ${abandoned.length - fighters} drone(s) and ${fighters} fighter squadron(s) left in space without a pilot.`);
    }
    for (const line of careerRetirementLines(result)) console.log(line);
    for (const { table, key } of result.retiredEmptyGroups) {
      console.log(`Retired empty legacy group ${table}[${key}].`);
    }
    if (result.dungeonSitesSaved > 0) console.log(`Saved ${result.dungeonSitesSaved} dungeon site(s) in the new layout.`);
    console.log(`The original save is kept unchanged in "${result.backupDir}".`);
  } else {
    console.log(result.status === "none" ? "No saved game yet; nothing to upgrade." : "The saved game is already in the current format.");
  }
  return 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, error => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = { classifySave, countDungeonRowsWithoutDigests, fillDungeonDigests, parseArguments, upgradeLegacySave };
