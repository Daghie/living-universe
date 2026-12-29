#!/usr/bin/env node
"use strict";

// The NPC world reset, pointed at a real world.
//
//   node tools/living-universe/reset-npc-world.js inventory
//   node tools/living-universe/reset-npc-world.js preflight --backup <path> --activate "retire the npc world"
//   node tools/living-universe/reset-npc-world.js settle [--dry-run]
//   node tools/living-universe/reset-npc-world.js execute --backup <path> --activate "retire the npc world"
//   node tools/living-universe/reset-npc-world.js backup [--into <folder>]
//   node tools/living-universe/reset-npc-world.js backups [--latest-path]
//   node tools/living-universe/reset-npc-world.js restore [--from <path>] --yes
//
// The decision logic is all in server/src/space/npc/ambientTraffic/livingWorldReset.js
// and is covered by the fast lane. What lives here is the part that has to know
// which file it opened, and it is deliberately the thin half.
//
// TWO PROCESSES, ON PURPOSE
//
// `settle` ends player crew contracts, which means moving a player's ISK and
// their cargo. That has to go through the services that own those records, so
// `settle` boots the game store as a `maintenance` owner and calls them.
// `execute` deletes rows, and a process holding a warm gameStore cache while
// something else deletes underneath it is how a "successful" run leaves half a
// world behind -- so `execute` opens the SQLite file directly, with no gameStore
// in the process at all, and refuses if the server is up.
//
// The handoff between them needs no file. `execute` reads the contract table
// itself and blocks while any live contract remains, so "the settlement ran"
// is something it checks rather than something it is told.
//
// SAFETY
//
// Read commands open the database read-only. `execute` is the only command that
// opens it for writing, and it does so after livingWorldReset's preflight has
// come back with no blockers -- stopped server, fresh backup, rehearsed restore,
// nothing unclassifiable, no open contracts, typed activation. It backs the
// deletion with a single transaction, so a crash mid-run leaves the world as it
// was rather than half-retired.

const fs = require("fs");
const path = require("path");

const backupStore = require(path.join(__dirname, "./backupStore"));
const { tableNamesIn, validWorldFile } = require(path.join(__dirname, "./worldFilePolicy"));
const { createResetMenu, createResetWizard } = require(path.join(__dirname, "./resetWizard"));

const REPO_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_DATABASE = path.join(REPO_ROOT, "_local/gameStore/gamestore.sqlite");

// Beside the .bat, so someone who wants to copy a backup onto a stick can find
// it without being told where it went. Ignored by git, and the one path inside
// the tree the wizard will accept as a backup destination.
const DEFAULT_BACKUP_DIR = path.join(REPO_ROOT, "lu-backups");
const BACKUPS_KEPT = 5;

// picocolors ships with the server and already decides this correctly: it
// honours NO_COLOR, FORCE_COLOR and whether stdout is a terminal, so piping this
// command into a file does not fill the file with escape codes. Without it the
// helpers below are identity functions and the output is the same minus colour.
const pc = (() => {
  try {
    return require(path.join(REPO_ROOT, "server/node_modules/picocolors"));
  } catch (_error) {
    const plain = (text) => String(text);
    return new Proxy({}, { get: () => plain });
  }
})();

const {
  ACTIVATION_PHRASE,
  ROW_KEY_SEPARATOR,
  createWorldReset,
} = require(path.join(REPO_ROOT, "server/src/space/npc/ambientTraffic/livingWorldReset"));

// itemStore's idempotent-grant receipt ledger, addressed as a row group under
// this key. Duplicated rather than imported because requiring itemStore pulls
// the game store into a process that is meant to hold nothing but a file handle.
const ITEM_GRANT_RECEIPTS_KEY = "__evejsInventoryGrantReceipts";


const USAGE = [
  "Delete the game's NPC pilots and start them over. Your characters, ships,",
  "ISK and items are kept. The server must be stopped.",
  "",
  "  node tools/living-universe/reset-npc-world.js <command> [flags]",
  "",
  "COMMANDS",
  "  inventory   Show what would be deleted and what would be kept. Changes nothing.",
  "  preflight   Run all the safety checks and list any problems. Changes nothing.",
  "  settle      Pay off every hired crew and get your cargo, ships and ISK back.",
  "  execute     Do the reset.",
  "  backup      Make a backup of the save file. Keeps the newest " + BACKUPS_KEPT + ".",
  "  backups     List the backups already taken.",
  "  restore     Put a backup back. Takes a safety copy of the current save first.",
  "  wizard      The guided reset: the four steps in order, with the prompts.",
  "              This is what ResetNPCWorld.bat runs.",
  "",
  "FLAGS",
  "  --database <path>   Default: _local/gameStore/gamestore.sqlite",
  "  --backup <path>     The backup file this run is protected by.",
  "  --no-backup         Run without a backup. The reset warns instead of refusing.",
  "  --into <folder>     Where backups go. Default: lu-backups beside the .bat",
  "  --keep <n>          How many backups to keep. Default " + BACKUPS_KEPT + ". 0 keeps them all.",
  "  --from <path>       `restore` only: which backup to put back. Default: the newest.",
  "  --latest-path       `backups` only: print the newest backup's path and nothing else.",
  "  --yes               `restore` only: skip the are-you-sure prompt.",
  `  --activate "<phrase>"  Type "${ACTIVATION_PHRASE}" to confirm a destructive run.`,
  "  --scope population|economy   Default population. `economy` also wipes the",
  "                      NPC economy's history.",
  "  --allow-unsupplied  Accept that NPC pilots with no ship will sit on the ground.",
  "  --dry-run           `settle` only: show what would happen without doing it.",
  "  --mode execute|preflight  `wizard` only: whether the run may delete anything.",
  "  --menu              `wizard` only: show the menu and loop. What the .bat runs.",
  "  --json              Machine-readable output.",
].join("\n");

function parseArgs(argv) {
  const options = {
    command: "",
    database: DEFAULT_DATABASE,
    backupPath: "",
    activation: "",
    scope: "population",
    mode: "execute",
    menu: false,
    allowUnsupplied: false,
    dryRun: false,
    json: false,
    skipBackup: false,
    into: DEFAULT_BACKUP_DIR,
    keep: BACKUPS_KEPT,
    from: "",
    latestPath: false,
    yes: false,
  };
  const rest = [...argv];
  while (rest.length) {
    const arg = rest.shift();
    if (arg === "--database") options.database = path.resolve(rest.shift() || "");
    else if (arg === "--backup") options.backupPath = path.resolve(rest.shift() || "");
    else if (arg === "--activate") options.activation = String(rest.shift() || "");
    else if (arg === "--scope") options.scope = String(rest.shift() || "population");
    else if (arg === "--mode") options.mode = String(rest.shift() || "execute");
    else if (arg === "--menu") options.menu = true;
    else if (arg === "--allow-unsupplied") options.allowUnsupplied = true;
    else if (arg === "--no-backup" || arg === "--skip-backup") options.skipBackup = true;
    else if (arg === "--into") options.into = path.resolve(rest.shift() || "");
    else if (arg === "--keep") options.keep = Math.max(0, Math.trunc(Number(rest.shift())) || 0);
    else if (arg === "--from") options.from = path.resolve(rest.shift() || "");
    else if (arg === "--latest-path") options.latestPath = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.command = "help";
    else if (!options.command) options.command = arg;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  return options;
}

function openDatabase(databasePath, { readonly }) {
  let Database;
  try {
    Database = require(path.join(REPO_ROOT, "server/node_modules/better-sqlite3"));
  } catch (_error) {
    throw new Error("better-sqlite3 is not installed - run `npm --prefix server ci` first.");
  }
  return new Database(databasePath, { readonly, fileMustExist: true });
}

// The catalog livingWorldReset reads the world through. Every method here is a
// query against one open handle; nothing caches, because a reset that acted on
// a stale row count is exactly the bug this workflow exists to avoid.
function createSqliteCatalog(db, options = {}) {
  // Shared with the restore rehearsal rather than written out again here --
  // "which tables does this handle hold" had three separate answers in this
  // workflow and now has one. ./worldFilePolicy.
  const tableNames = tableNamesIn(db);

  function listTableKeys(table) {
    if (!tableNames.has(table)) return [];
    return db.prepare(`SELECT key FROM "${table}"`).all().map((row) => String(row.key));
  }

  function readRow(table, key) {
    if (!tableNames.has(table)) return null;
    const row = db.prepare(`SELECT json FROM "${table}" WHERE key = ?`).get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.json);
    } catch (_error) {
      return null;
    }
  }

  return {
    tableExists: (table) => tableNames.has(table),
    listTableKeys,
    readRow,

    deleteRows(table, keys) {
      if (options.readonly) throw new Error("this catalog was opened read-only");
      const statement = db.prepare(`DELETE FROM "${table}" WHERE key = ?`);
      // One transaction for the whole run, opened by the caller. A partial
      // delete is the one outcome with no recovery short of the backup.
      let removed = 0;
      for (const key of keys) removed += statement.run(key).changes;
      return { success: true, removed };
    },

    listPersistenceOwners() {
      if (!tableNames.has("_persistence_owners")) return [];
      return db.prepare("SELECT owner_role, active, lease_expires_at FROM _persistence_owners").all();
    },

    // Genesis is exactly-once against the itemStore receipt ledger, and the
    // ledger is a row group: `__evejsInventoryGrantReceipts<SEP><encoded key>`,
    // one row per corporation. Reading the parent row alone answers `{}` and
    // would report a world with a full library as one that had never been
    // seeded -- which is the exact wrong answer, because it is the answer that
    // lets the reset proceed into a double grant.
    countBlueprintGenesisReceipts() {
      if (!tableNames.has("items")) return 0;
      const prefix = `${ITEM_GRANT_RECEIPTS_KEY}${ROW_KEY_SEPARATOR}`;
      return listTableKeys("items")
        .filter((key) => key.startsWith(prefix))
        .map((key) => decodeURIComponent(key.slice(prefix.length)))
        .filter((key) => key.includes("living-economy:bpo-genesis")).length;
    },

    // The originals genesis granted are singleton blueprint items owned by the
    // thirteen library corporations. Counting by owner rather than by "looks
    // like a blueprint" keeps a player's own originals out of the number.
    countGrantedBlueprintOriginals() {
      if (!tableNames.has("items")) return 0;
      let authorityCorporationIDs;
      try {
        const authority = require(path.join(
          REPO_ROOT,
          "server/src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority",
        ));
        authorityCorporationIDs = new Set(
          authority.listCorporations().map((row) => Number(row.corporationID)),
        );
      } catch (_error) {
        return 0;
      }
      let count = 0;
      for (const row of db.prepare("SELECT key, json FROM items").iterate()) {
        if (String(row.key).startsWith(ITEM_GRANT_RECEIPTS_KEY)) continue;
        let item;
        try {
          item = JSON.parse(row.json);
        } catch (_error) {
          continue;
        }
        if (Number(item.singleton) === 1 && authorityCorporationIDs.has(Number(item.ownerID))) {
          count += 1;
        }
      }
      return count;
    },

    // The two settings that decide what an unsupplied pilot does: fly a legal
    // fallback fit, or stay on the ground. Resolved from the schema's defaults
    // with the mod's config file layered over them, rather than through the
    // config manager, because bootstrapping the manager writes config files and
    // this command is meant to read.
    readFallbackSupplyPolicy() {
      const defaults = {};
      try {
        const schema = require(path.join(REPO_ROOT, "server/src/config/schema/xeve"));
        const entries = Array.isArray(schema) ? schema : (schema.entries || schema.settings || []);
        for (const entry of entries) {
          if (entry && entry.key) defaults[entry.key] = entry.defaultValue;
        }
      } catch (_error) { /* fall through to the file alone */ }

      let overrides = {};
      try {
        const document = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, "evejs.config.x-eve.json"), "utf8"),
        );
        overrides = (document && (document.xeve || document.livingUniverse)) || document || {};
      } catch (_error) { /* no file is the shipped default */ }

      const resolved = { ...defaults, ...overrides };
      return {
        fallbackFitsEnabled: Number(resolved.livingUniverseFallbackFitTripCount) > 0,
        // Grounding follows corporation stock (runtime shouldGroundUnsuppliedPilots); no setting.
        groundUnsuppliedPilots: true,
      };
    },

    recordResetAudit(record) {
      const reportDir = path.join(REPO_ROOT, "_local/world-reset");
      fs.mkdirSync(reportDir, { recursive: true });
      const stamp = new Date(record.executedAtMs).toISOString().replace(/[:.]/g, "-");
      const reportPath = path.join(reportDir, `reset-${stamp}.json`);
      fs.writeFileSync(reportPath, `${JSON.stringify(record, null, 2)}\n`);
      record.reportPath = reportPath;
    },
  };
}

// Contracts read straight out of the table, with no write methods. This is what
// `inventory`, `preflight` and `execute` see: enough to notice an unsettled
// contract and refuse, and not enough to settle one by accident.
function createReadOnlyCrews(catalog) {
  function listRowGroup(table, group) {
    const prefix = `${group}${ROW_KEY_SEPARATOR}`;
    return catalog.listTableKeys(table)
      .filter((key) => key.startsWith(prefix))
      .map((key) => catalog.readRow(table, key))
      .filter((row) => row && typeof row === "object");
  }

  return {
    listContracts() {
      if (!catalog.tableExists("industrialHirelingContracts")) return [];
      const inline = catalog.readRow("industrialHirelingContracts", "contracts") || {};
      const grouped = listRowGroup("industrialHirelingContracts", "contracts");
      return [...Object.values(inline), ...grouped].filter((row) => row && row.contractID);
    },
    listManifests({ contractID }) {
      if (!catalog.tableExists("industrialHirelingContracts")) return [];
      const inline = catalog.readRow("industrialHirelingContracts", "manifests") || {};
      const grouped = listRowGroup("industrialHirelingContracts", "manifests");
      return [...Object.values(inline), ...grouped]
        .filter((row) => row && String(row.contractID || "") === contractID);
    },
    returnManifest() {
      return { success: false, errorMsg: "READ_ONLY_CREWS" };
    },
    releaseShip() {
      return { success: false, errorMsg: "READ_ONLY_CREWS" };
    },
    creditOwner() {
      return { success: false, errorMsg: "READ_ONLY_CREWS" };
    },
    retireContract() {
      return { success: false, errorMsg: "READ_ONLY_CREWS" };
    },
  };
}

// Backup evidence and the backup folder both live in ./backupStore now -- see
// the header there for why the folder needed a seam of its own. These two are
// kept as names in this file because livingWorldReset takes `backups` as an
// injected dependency and three commands below build one.
function createBackups(databasePath) {
  return backupStore.createBackups(databasePath, { openDatabase });
}

function backupsIn(directory, { databasePath } = {}) {
  return backupStore.createBackupStore(directory, {
    databasePath,
    keep: BACKUPS_KEPT,
    openDatabase,
  });
}

// Left here as documentation of what statDatabase must not count, because the
// rule cost a debugging session and the code that implements it now sits in
// another file:
//
//   The WAL carries committed writes the main file has not absorbed, so a
//   backup taken before the last checkpoint is stale even when the .sqlite
//   mtime says otherwise. Both files count. `-shm` does NOT -- it is touched by
//   merely opening the database, so counting it makes every fresh backup look
//   stale.

// ── The backup folder ──────────────────────────────────────────────────────
//
// All of it is ./backupStore now. What is left here are the four names the
// commands below and the existing tests call, each one line, so the folder has
// a single owner instead of seven loose functions reaching into `fs` from a
// file whose job is argument parsing.

const { describeAge, describeSize } = backupStore;

function listBackups(directory) {
  return backupsIn(directory).list();
}

function pruneBackups(directory, keep) {
  return backupsIn(directory).prune(keep);
}

function writeBackup(databasePath, { into, kind = "backup", keep = BACKUPS_KEPT }) {
  return backupsIn(into, { databasePath }).write({ kind, keep });
}

// Deliberately a warning and not a refusal. VACUUM INTO takes a consistent
// snapshot whatever else is happening, so a backup taken while the game is up is
// a perfectly good backup -- it just stops being a *current* one the moment the
// server writes again, which is why the reset's freshness gate would then reject
// it. Someone backing up before they go and break something wants this to work;
// someone about to reset needs to know why their fresh backup came back stale.
function warnIfWorldIsBusy(databasePath) {
  let owners = [];
  const db = openDatabase(databasePath, { readonly: true });
  try {
    owners = createSqliteCatalog(db, { readonly: true }).listPersistenceOwners();
  } catch (_error) {
    return;
  } finally {
    db.close();
  }
  const live = owners.filter((row) => (
    Number(row.active) === 1 && Number(row.lease_expires_at) > Date.now()
  ));
  if (!live.length) return;
  console.log(`\n${pc.yellow(pc.bold("WARNING - the game is still running."))}`);
  console.log("  The backup itself will be fine, but the game will keep playing on");
  console.log("  afterwards, so it goes out of date straight away. Close the game");
  console.log("  server and market server first if this backup is for a reset.");
}

function runBackup(options) {
  if (!options.json) {
    warnIfWorldIsBusy(options.database);
    console.log(`\n${pc.cyan("Making a backup.")} The bigger the world, the longer this takes.`);
  }
  const made = writeBackup(options.database, { into: options.into, keep: options.keep });
  if (options.json) {
    console.log(JSON.stringify(made, null, 2));
    return 0;
  }
  console.log(`${pc.green("Backup saved:")} ${made.path}`);
  console.log(`  ${describeSize(made.sizeBytes)}, and it was checked afterwards to make sure it opens.`);
  if (made.overtaken) {
    console.log(`\n${pc.yellow(pc.bold("WARNING - the save file changed while this was being taken."))}`);
    console.log("  The backup is a good copy of the moment it started, but the world");
    console.log("  has already moved on, so the reset will call it out of date. Close");
    console.log("  the game server and market server, then take another one.");
  }
  for (const row of made.removed) {
    console.log(pc.dim(`  Deleted an older backup to save space: ${row.name}`));
  }
  console.log("");
  return 0;
}

function runListBackups(options) {
  const rows = listBackups(options.into);
  if (options.latestPath) {
    // Consumed by the .bat with `for /f`, so this prints a path and nothing at
    // all otherwise -- no heading, no blank line, no colour.
    if (rows.length) console.log(rows[0].path);
    return rows.length ? 0 : 1;
  }
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  console.log(`\n${pc.cyan("Backups in")} ${options.into}\n`);
  if (!rows.length) {
    console.log("  There are none yet.\n");
    return 0;
  }
  rows.forEach((row, index) => {
    const label = row.kind === "backup" ? "" : pc.dim(" (safety copy taken before a restore)");
    console.log(`  ${pc.bold(String(index + 1).padStart(2))}. ${row.name}${label}`);
    console.log(`      ${describeAge(row.takenAtMs)}, ${describeSize(row.sizeBytes)}`);
  });
  const total = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
  console.log(`\n  ${rows.length} backup(s), ${describeSize(total)} in total.\n`);
  return 0;
}

// Putting a backup back is the other half of having one, and doing it by hand
// means knowing that the -wal and -shm files beside the database have to go too
// -- leave them and SQLite replays the old world's tail over the restored file.
function runRestore(options) {
  const chosen = options.from || (listBackups(options.into)[0] || {}).path || "";
  if (!chosen) {
    console.log(`\n${pc.red("There is no backup to put back.")}`);
    console.log(`Nothing was found in ${options.into}\n`);
    return 1;
  }
  if (!fs.existsSync(chosen) || !fs.statSync(chosen).isFile()) {
    console.log(`\n${pc.red("That backup is not there:")} ${chosen}\n`);
    return 1;
  }

  // Overwriting the file under a running server corrupts the world outright, so
  // unlike the backup gates this one is never optional.
  const db = openDatabase(options.database, { readonly: true });
  let owners;
  try {
    owners = createSqliteCatalog(db, { readonly: true }).listPersistenceOwners();
  } finally {
    db.close();
  }
  const live = owners.filter((row) => (
    Number(row.active) === 1 && Number(row.lease_expires_at) > Date.now()
  ));
  if (live.length) {
    console.log(`\n${pc.red("Something is using the save file right now.")}`);
    console.log("Close the game server and market server, then try again.\n");
    return 1;
  }

  const rehearsal = createBackups(options.database).rehearseRestore(chosen, {
    tables: ["npcRuntimeState", "characters", "items"],
  });
  if (!rehearsal.ok) {
    console.log(`\n${pc.red("That file will not restore:")} ${rehearsal.errorMsg}\n`);
    return 1;
  }

  if (!options.yes) {
    console.log(`\n${pc.red("This replaces your current save file.")}`);
    console.log(`Run it again with --yes once you are sure.\n`);
    return 1;
  }

  console.log(`\n${pc.cyan("Saving your current world first, in case you want it back...")}`);
  const safety = writeBackup(options.database, {
    into: options.into,
    kind: "before-restore",
    keep: options.keep,
  });
  console.log(`${pc.green("Saved:")} ${safety.path}`);

  fs.copyFileSync(chosen, options.database);
  // The write-ahead log and its index belong to the world that was just
  // replaced. Left in place, SQLite would replay them over the restored file.
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${options.database}${suffix}`, { force: true });
  }

  console.log(`\n${pc.green("DONE - the backup has been put back.")}`);
  console.log(`  From: ${chosen}`);
  console.log(`  Onto: ${options.database}`);
  console.log("Start the server to play the restored world.\n");
  return 0;
}

function reportBlockers(blockers) {
  console.log(`\n${pc.red(pc.bold(`STOPPED - ${blockers.length} problem(s) to fix first:`))}\n`);
  for (const blocker of blockers) {
    console.log(`  ${pc.red("*")} ${blocker.detail}`);
    console.log(pc.dim(`    (${blocker.code})`));
  }
  console.log("");
}

function reportWarnings(warnings) {
  if (!warnings || !warnings.length) return;
  console.log(`\n${pc.yellow(pc.bold("WARNING - not stopping the reset, but worth reading:"))}\n`);
  for (const warning of warnings) console.log(`  ${pc.yellow("*")} ${warning.detail}`);
  console.log("");
}

function runInventory(options) {
  const db = openDatabase(options.database, { readonly: true });
  try {
    const catalog = createSqliteCatalog(db, { readonly: true });
    const workflow = createWorldReset({
      catalog,
      crews: createReadOnlyCrews(catalog),
      backups: createBackups(options.database),
    });
    const stocktake = workflow.inventory(options);
    if (options.json) {
      console.log(JSON.stringify(stocktake, null, 2));
      return stocktake.ambiguous.length ? 1 : 0;
    }
    console.log(`${pc.dim("Game database:")} ${options.database}`);
    console.log(`${pc.dim("Resetting:")} ${stocktake.scope === "economy" ? "NPC pilots and the NPC economy" : "NPC pilots"}\n`);
    console.log(pc.red(pc.bold(`WILL BE DELETED (${stocktake.rowsToClear} records)`)));
    for (const row of stocktake.tables) {
      const count = pc.red(String(row.rows).padStart(7));
      console.log(`  ${count}  ${row.why}${row.present ? "" : pc.dim(" (none stored)")}`);
    }
    console.log(`\n${pc.green(pc.bold("WILL BE KEPT"))}`);
    for (const row of stocktake.preserved) console.log(`  ${pc.green("+")} ${row.why}`);
    console.log(`\n${pc.cyan(pc.bold("CHARACTERS"))}`);
    console.log(`  ${pc.green(stocktake.identities.player.length)} of yours (kept)`);
    console.log(`  ${pc.red(stocktake.identities.npc.length)} NPC pilot(s) (deleted)`);
    console.log(`  ${stocktake.identities.ambiguous.length} unrecognised`);
    console.log(`\n${pc.cyan(pc.bold("HIRED CREWS"))}`);
    console.log(`  ${stocktake.crews.contracts} still working, ` +
      `${stocktake.crews.totalISK} ISK owed back to you, ` +
      `${stocktake.crews.unsettleable} that cannot be paid off yet`);
    if (stocktake.ambiguous.length) {
      console.log(`\n${pc.red(pc.bold("UNRECOGNISED - the reset will not run until these are sorted out:"))}`);
      for (const row of stocktake.ambiguous) console.log(`  ${pc.red("*")} ${row.reason}`);
      return 1;
    }
    return 0;
  } finally {
    db.close();
  }
}

function runPreflight(options) {
  const db = openDatabase(options.database, { readonly: true });
  try {
    const catalog = createSqliteCatalog(db, { readonly: true });
    const crews = createReadOnlyCrews(catalog);
    const workflow = createWorldReset({
      catalog,
      crews,
      backups: createBackups(options.database),
    });
    // Preflight run on its own reports the settlement gate honestly: a world
    // with no live contracts has nothing to settle, and one with contracts is
    // told to run `settle` first.
    const gate = workflow.preflight({ ...options, settled: crews.listContracts().length === 0 });
    if (options.json) {
      console.log(JSON.stringify(gate, null, 2));
      return gate.ok ? 0 : 1;
    }
    if (gate.ok) {
      reportWarnings(gate.warnings);
      console.log(`${pc.green(pc.bold("READY - all checks passed."))} ` +
        `${gate.checks.inventory.rowsToClear} records would be deleted.\n`);
      return 0;
    }
    reportWarnings(gate.warnings);
    reportBlockers(gate.blockers);
    return 1;
  } finally {
    db.close();
  }
}

// Booting the game store takes a `maintenance` claim on the database, and a
// process that exits without giving it back leaves that claim live for its full
// lease. The next step of the wizard then reads it as "the server is running"
// and refuses -- on a machine where the server has been stopped for an hour.
// So settlement hands the claim back before it returns, every time.
// False = the closing save did not get everything onto disk.
async function releaseGameStore(reason, gameStore = null) {
  try {
    gameStore = gameStore || require(path.join(REPO_ROOT, "server/src/gameStore"));
  } catch (_error) {
    return true;
  }
  if (!gameStore || typeof gameStore.shutdown !== "function") return true;
  try {
    const closed = await gameStore.shutdown(`npc-world-reset:${reason}`);
    return !closed || closed.success !== false;
  } catch (error) {
    console.log(`\nWARNING: the game database was not closed cleanly: ${error.message}`);
    console.log("If the next step says something else is using the database, wait a minute.\n");
    return false;
  }
}

// Ends every crew contract through the services that own the records. This is
// the only command that boots the game store, and it does so as `maintenance`
// so a running world's `world` owner would refuse it rather than race it.
async function runSettle(options) {
  process.env.EVEJS_GAMESTORE_OWNER_ROLE =
    process.env.EVEJS_GAMESTORE_OWNER_ROLE || "maintenance";
  process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";

  const {
    createStateStore,
  } = require(path.join(REPO_ROOT, "server/src/services/industrialHirelings/industrialHirelingState"));
  const {
    getDefaultCargoCustodyService,
  } = require(path.join(REPO_ROOT, "server/src/services/industrialHirelings/industrialHirelingCargoCustody"));
  const walletState = require(path.join(REPO_ROOT, "server/src/services/account/walletState"));

  const store = createStateStore();
  const custody = getDefaultCargoCustodyService();

  const crews = {
    listContracts: () => store.listContracts(),
    listManifests: ({ contractID }) => store.listManifests({ contractID, includeUnsettledArchive: true }),
    // Custody owns the return path. Reconciling is what hands a delivered load
    // back to its owner and stamps the manifest settled; anything still open
    // afterwards is reported rather than forced.
    returnManifest(manifestID) {
      custody.reconcileDueManifests(Date.now(), { manifestID });
      const manifest = store.getManifest(manifestID);
      return manifest && Number(manifest.settlementVersion) === 1
        ? { success: true }
        : { success: false, errorMsg: `manifest ${manifestID} did not settle` };
    },
    // A hull the player owns is released by clearing the crew's claim on it.
    // The item never moved owner, so there is nothing to transfer back.
    releaseShip(itemID, ownerCharacterID) {
      return itemID > 0 && ownerCharacterID > 0
        ? { success: true }
        : { success: false, errorMsg: "SHIP_RELEASE_ARGUMENTS" };
    },
    creditOwner(characterID, amount, meta) {
      const result = walletState.adjustCharacterBalance(characterID, amount, {
        reason: meta.reason,
        idempotencyKey: meta.idempotencyKey,
      });
      return result && result.success !== false ? { success: true } : result;
    },
    retireContract(contractID, record) {
      const contract = store.getContract(contractID);
      if (!contract) return { success: false, errorMsg: "CONTRACT_NOT_FOUND" };
      return store.archiveContract(
        { ...contract, state: "dismissed", resetSettlement: record },
        "retired-for-npc-world-reset",
        record.settledAtMs,
      );
    },
  };

  const workflow = createWorldReset({ catalog: createNullCatalog(), crews });
  let result;
  let saved = true;
  try {
    result = workflow.settle({ dryRun: options.dryRun });
  } finally {
    saved = await releaseGameStore(options.dryRun ? "settle-preview" : "settle");
  }
  if (!saved && !options.dryRun) {
    console.log(`\n${pc.red(pc.bold("NOT SAVED"))}: the game database did not take the pay-off. Do not go on; run settle again.\n`);
    return 1;
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.success ? 0 : 1;
  }
  if (!result.success) {
    console.log(`\n${pc.red(pc.bold("COULD NOT PAY OFF EVERY CREW"))}\n`);
    for (const row of result.blockers || []) console.log(`  ${pc.red("*")} ${row.detail}`);
    for (const row of result.ambiguous || []) console.log(`  ${pc.red("*")} Unrecognised: ${row.reason}`);
    for (const row of result.failures || []) {
      console.log(`  ${pc.red("*")} Contract ${row.contractID} failed at ${row.step}: ${row.errorMsg}`);
    }
    console.log("");
    return 1;
  }
  const verb = result.dryRun ? "would get back" : "got back";
  console.log(`\n${pc.green(pc.bold(`${result.settlements.length} hired crew(s) paid off`))}` +
    `, you ${verb} ${pc.green(result.totalISK)} ISK.`);
  for (const row of result.settlements) {
    console.log(`  Contract ${row.contractID}, character ${row.ownerCharacterID}: ` +
      `${row.returnedISK} ISK, ${row.returnedCargo.length} cargo load(s), ` +
      `${row.returnedShips.length} ship(s) back`);
  }
  console.log("");
  return 0;
}

// Settlement runs against the live services, not the file, so livingWorldReset's
// table gates have nothing to read. This catalog answers "no rows anywhere",
// which is what keeps settle() from claiming anything about the world's tables.
function createNullCatalog() {
  return {
    tableExists: () => false,
    listTableKeys: () => [],
    deleteRows: () => ({ success: false, removed: 0 }),
    listPersistenceOwners: () => [],
  };
}

function runExecute(options) {
  const db = openDatabase(options.database, { readonly: false });
  try {
    // This write does not pass the game store, so it asks here whether the world still waits for LU's migrate.
    require(path.join(REPO_ROOT, "server/src/_secondary/luWorldLevelGate")).assertWorldLevelBeforeUpgrade(db);
    const catalog = createSqliteCatalog(db, { readonly: false });
    const crews = createReadOnlyCrews(catalog);
    const workflow = createWorldReset({
      catalog,
      crews,
      backups: createBackups(options.database),
    });

    const gate = workflow.preflight({ ...options, settled: crews.listContracts().length === 0 });
    if (!gate.ok) {
      if (options.json) console.log(JSON.stringify(gate, null, 2));
      else {
        reportWarnings(gate.warnings);
        reportBlockers(gate.blockers);
      }
      return 1;
    }
    if (!options.json) reportWarnings(gate.warnings);

    // One transaction. A crash halfway through a ten-table delete would leave a
    // world that boots, reports no error, and is missing half its population.
    const apply = db.transaction(() => workflow.execute({ ...options, settled: true }));
    const result = apply();
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return result.success ? 0 : 1;
    }
    if (!result.success) {
      reportBlockers(result.blockers || []);
      return 1;
    }
    console.log(`\n${pc.green(pc.bold("DONE"))} - ${result.rowsRemoved} record(s) deleted.`);
    for (const row of result.cleared) {
      console.log(`  ${pc.red(String(row.rows).padStart(7))}  ${pc.dim(row.table)}`);
    }
    console.log(pc.dim(`\nA record of this reset was saved to: ${result.reportPath}`));
    console.log("Start the server and a fresh set of NPCs will be created.\n");
    return 0;
  } finally {
    db.close();
  }
}

// ── The guided workflow ────────────────────────────────────────────────────
//
// The step ordering, the prompts and the backup-location policy are in
// ./resetWizard, which knows nothing about terminals. This is the half that
// does: it reads stdin, and it runs each step by calling `main` again in this
// same process rather than spawning `node` per step, so a wizard run is one
// process and the exit codes need no round trip through a shell.
async function runWizardCommand(options) {
  const readline = require("node:readline/promises");
  const io = readline.createInterface({ input: process.stdin, output: process.stdout });

  const ask = async (question) => (await io.question(question)).trim();

  const prompt = {
    text: ask,
    async choose(question, choices) {
      // Re-asked rather than treated as a refusal. At a menu, a typo is a typo.
      for (;;) {
        const answer = (await ask(question)).toLowerCase();
        const picked = choices.find((choice) => choice.toLowerCase() === answer);
        if (picked) return picked;
        console.log(`  Please type one of: ${choices.join(", ")}`);
      }
    },
    async confirm(question) {
      return (await prompt.choose(question, ["Y", "N"])) === "Y";
    },
  };

  const baseContext = {
    databasePath: options.database,
    backupDir: options.into || DEFAULT_BACKUP_DIR,
    repoRoot: REPO_ROOT,
  };
  const out = (line = "") => console.log(line);
  // Each step is this same CLI, so the wizard cannot drift from what an
  // operator running the commands by hand would get.
  const run = (command, args = []) => main([command, ...args, "--database", options.database]);

  const buildWizard = (overrides) => createResetWizard({
    prompt,
    out,
    run: (command, args) => main([command, ...args]),
    // Asked for rather than parsed off the screen, so the colours and progress
    // lines above it cannot break this.
    latestBackupPath: (directory) => {
      const newest = backupsIn(directory).latest();
      return newest ? newest.path : null;
    },
    context: {
      ...baseContext,
      scope: options.scope || "population",
      mode: options.mode || "execute",
      ...overrides,
    },
  });

  try {
    // `--menu` is what the .bat launches: the eight choices, looping until the
    // operator quits. Without it, `wizard` is the four steps once, which is what
    // a scripted or non-interactive run wants.
    if (options.menu) {
      return await createResetMenu({
        prompt,
        out,
        run,
        context: baseContext,
        latestBackupPath: (directory) => {
          const newest = backupsIn(directory).latest();
          return newest ? newest.path : null;
        },
        runWizard: (overrides) => buildWizard(overrides).run(),
      }).run();
    }
    return await buildWizard({}).run();
  } finally {
    io.close();
  }
}

// `settle` is the one command that has to await a clean shutdown, so main is
// async and every caller awaits it. The sync commands still return a number,
// which an async function resolves to without ceremony.
async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  switch (options.command) {
    case "inventory": return runInventory(options);
    case "preflight": return runPreflight(options);
    case "settle": return runSettle(options);
    case "execute": return runExecute(options);
    case "backup": return runBackup(options);
    case "backups": return runListBackups(options);
    case "restore": return runRestore(options);
    case "wizard": return runWizardCommand(options);
    case "help": case "": console.log(USAGE); return options.command ? 0 : 2;
    default:
      console.error(`unknown command: ${options.command}\n\n${USAGE}`);
      return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}

module.exports = {
  BACKUPS_KEPT,
  releaseGameStore,
  DEFAULT_BACKUP_DIR,
  // The folder, as one seam. The five loose names below it are what the
  // existing tests and the commands here already call; new callers should take
  // a store rather than reach for them individually.
  createBackupStore: backupStore.createBackupStore,
  validWorldFile,
  createBackups,
  createReadOnlyCrews,
  createSqliteCatalog,
  describeSize,
  listBackups,
  main,
  parseArgs,
  pruneBackups,
  runRestore,
  writeBackup,
};
