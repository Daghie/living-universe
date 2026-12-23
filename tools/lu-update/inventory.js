"use strict";

// LU UPDATE FRAMEWORK, PACKAGE P1: WHAT IS DATA, AND MAY WE TOUCH IT NOW?
//
// Spec: docs/specs/b23-update-backup-restore-SPEC.md, sections 3, 4.4 and 10 (P1). The
// interface is frozen for the backup package (P2); docs/LU-UPDATE-TOOL.md describes it.
//
//   buildInventory       the include list a backup copies, what is left out on purpose and why,
//                        reference data (fingerprinted, not copied) and size totals
//   detectInstallShape   which recognized install record this folder carries
//   checkServersStopped  game + market ports on loopback, and the world's lease rows
//   checkDiskSpace       free space on the backup drive and on the install drive
//   runPreflight         all of the above, refusals collected
//
// Rules that matter here:
// - The include list is computed: everything the stock update policy keeps that exists, minus
//   generated paths, plus the LU settings list. A fixed list misses legacy source-tree data.
// - The walk uses lstat and never follows a link. A link is an entry of type "link" with its
//   target. Generated trees are pruned before walking, never listed file by file.
// - SQLite is read through node:sqlite with readOnly: true, never better-sqlite3, so this works
//   while node_modules is half-swapped. Nothing here writes anything.
// - A refusal is a value, not an exception: { code, message, nothingChanged, next, details }.

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");

const POLICY_REL = "tools/Updater/update-policy.json";
const MARKET_DIR_REL = "externalservices/market-server";
const MARKET_TOML_REL = `${MARKET_DIR_REL}/config/market-server.local.toml`;
const DEFAULT_MARKET_DB_REL = "data/generated/market.sqlite";
const WORLD_REL = "_local/gameStore/gamestore.sqlite";
const STATIC_DATA_REL = "_local/gameStore/data";
const DEFAULT_BACKUP_REL = "_backup/lu-data";
const SPACE_MARGIN = 1.1;
const LU_INSTALL_RECORD_DIR = "_local/lu-install";
const LU_INSTALL_RECORD_REL = LU_INSTALL_RECORD_DIR + "/install.json";
const LU_INSTALL_RECORD_SCHEMA = "lu.full-install.v1";

// P8: the launcher's receipt is checked by content in detectInstallShape; it is not in INSTALL_RECORDS (its list is pinned).
const launcherReceipt = require("./launcherReceipt.js");

const INSTALL_RECORDS = Object.freeze([
  { name: "linux-setup-release", path: "_local/evejs-linux-setup/release.json" },
  { name: "integrated-lu", path: "_local/evejs-linux-integrated-lu/install.json" },
  { name: "xeve-patch", path: "_local/x-eve-patch/install.json" },
  { name: "direct-deploy", path: "_local/living-universe-direct-deploy/install.json" },
  { name: "direct-deploy-managed", path: "_local/living-universe-direct-deploy/managed-install.json" },
  { name: "lu-install", path: LU_INSTALL_RECORD_REL },
]);

// Never backed up. Directories here are pruned before the walk. A bare name ("node_modules")
// matches at any depth; a path matches that path only.
const GENERATED_PATHS = Object.freeze([
  "node_modules",
  "externalservices/market-server/target",
  "tools/market-seed/target",
  "tools/market-seederv2/target",
  "tools/market-seederv3/target",
  "tools/market-seederv2/cache",
  "tools/market-seederv3/cache",
  "_local/luMonitor/bridge.json",
  "packaging/dist",
  "packaging/tmp",
  // Performance telemetry (runtimePerformanceTelemetry.js) and the download cache: hundreds of MB
  // on a played install, rebuilt by the server and the launcher.
  "_local/runtime-performance",
  "_local/downloads",
  // #514: the moon pack's index cache (about the pack's size). The server rebuilds it from the pack
  // when it is missing or stale (moonCompositionRuntime.js loadFromDisk); the pack itself is world
  // data and stays in the backup.
  "_local/gameStore/moon-compositions.index.bin",
]);

// Not backed up and never deleted by any part of this tool.
// _local/backups holds whole-world copies that EveJS's own tools write (the sovereignty reset of
// the 261115.2 and older releases did; 261126.2 removed it): copying them would put old worlds in
// every backup.
const NEVER_TOUCH = Object.freeze(["lu-backups", ".evejs-linux-runtime", "_local/backups"]);

// The server reads its world from these when set (dataRoot.js, gameStore/storeRoot.js). The tool
// only knows the install's own _local, so it refuses rather than check or copy another world.
const DATA_ROOT_VARIABLES = Object.freeze(["EVEJS_DATA_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]);

// A stock EveJS install carries these even when no install record was ever written (a Windows
// install kept current by the stock updater): enough to back up and restore, not to update.
const STOCK_INSTALL_MARKERS = Object.freeze(["server/index.js", "StartServer.bat"]);
const LOG_TREES = Object.freeze(["_local/logs", "logs", "server/logs", "server/src/logs"]);
const REFERENCE_TREES = Object.freeze(["_local/sde", STATIC_DATA_REL]);

// Settings files the stock policy does not already keep (spec 4.5). Policy keepFiles and keepMine
// are read from the policy itself, never copied here.
const LU_SETTINGS_FILES = Object.freeze([
  "config/xeve.json",
  "config/pos-legacy-production.json",
  "evejs.config.x-eve.json",
  "evejs.config.x-eve.local.json",
  "evejs.config.json",
  "evejs.config.local.json",
  ".env",
  ".env.local",
  "EvEJSConfig.bat",
  MARKET_TOML_REL,
]);

const LU_RECORD_DIRS = Object.freeze([
  "_local/x-eve-patch",
  "_local/world-reset",
  "_local/config-backups",
  "_local/luMonitor",
  "_local/evejs-linux-setup",
  "_local/evejs-linux-integrated-lu",
  "_local/living-universe-direct-deploy",
  LU_INSTALL_RECORD_DIR,
]);

const DEFAULT_PORTS = Object.freeze({
  game: 26000, gateway: 26002, images: 26001, marketHttp: 40110, marketRpc: 40111,
});

// ---------------------------------------------------------------------------------------------
// Small helpers

function refusal(code, message, next, details = undefined) {
  const out = { code, message, nothingChanged: true, next };
  if (details !== undefined) out.details = details;
  return out;
}

// Blank values count as unset, as the server reads them.
function dataRootOverride(env = process.env) {
  const set = {};
  for (const name of DATA_ROOT_VARIABLES) {
    const value = String((env && env[name]) || "").trim();
    if (value) set[name] = value;
  }
  return Object.keys(set).length ? set : null;
}

function dataRootOverrideRefusal(override) {
  const names = Object.keys(override);
  return refusal(
    "DATA_ROOT_OVERRIDE",
    `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} set, so the server keeps its world outside ` +
      "this install's _local folder. The tool only checks and backs up the install's own world.",
    `Run the command again without ${names.join(" or ")} set.`,
    { variables: override },
  );
}

function refusalError(ref) {
  const error = new Error(`${ref.message} Nothing was changed. ${ref.next}`);
  error.refusal = ref;
  return error;
}

const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join("/");
const toAbs = (root, rel) => path.join(root, ...rel.split("/"));
const lower = (value) => value.toLowerCase();

// Case-insensitive, because the stock policy says Windows matching is.
function underOrAt(rel, tree) {
  const a = lower(rel);
  const b = lower(tree);
  return a === b || a.startsWith(`${b}/`);
}

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "i");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function lstatOrNull(abs) {
  try {
    return fs.lstatSync(abs);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function formatBytes(bytes) {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  return `${Math.max(1, Math.ceil(bytes / 1024 ** 2))} MB`;
}

// Minimal reader for the market toml: [section] headers and `key = value` lines with integer,
// boolean or quoted string values. Enough for ports and database_path; nothing else is read.
function readSimpleToml(file) {
  const out = {};
  let section = "";
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!pair) continue;
    let value = pair[2].trim();
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    else if (/^-?\d+$/.test(value)) value = Number(value);
    else if (value === "true" || value === "false") value = value === "true";
    out[section ? `${section}.${pair[1]}` : pair[1]] = value;
  }
  return out;
}

function marketSettings(installRoot) {
  const tomlAbs = toAbs(installRoot, MARKET_TOML_REL);
  let toml = {};
  let present = false;
  try {
    toml = readSimpleToml(tomlAbs);
    present = true;
  } catch {
    toml = {};
  }
  const port = (value, fallback) => (Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback);
  const dbSetting = typeof toml["storage.database_path"] === "string" && toml["storage.database_path"]
    ? toml["storage.database_path"]
    : DEFAULT_MARKET_DB_REL;
  const dbAbs = path.resolve(toAbs(installRoot, MARKET_DIR_REL), dbSetting);
  return {
    present,
    httpPort: port(toml["network.port"], DEFAULT_PORTS.marketHttp),
    rpcPort: port(toml["rpc.port"], DEFAULT_PORTS.marketRpc),
    dbAbs,
  };
}

// The tool's own copy of the table ownership map: engine-owned static tables are regenerated and
// refreshed at boot, everything else in gameStore/data is operator work or unclassified. Without
// the map every table counts as operator work, which only makes a backup bigger.
function loadTableOwnership() {
  try {
    const ownership = require(path.join(__dirname, "..", "..", "server", "src", "gameStore", "tableOwnership.js"));
    return (table) => {
      if (!ownership.isClassified(table)) return "unknown";
      return ownership.isRuntimeTable(table) ? "operator" : "engine";
    };
  } catch {
    return () => "unknown";
  }
}

// ---------------------------------------------------------------------------------------------
// Inventory

function loadPolicy(policyPath) {
  let policy;
  try {
    policy = readJson(policyPath);
  } catch (error) {
    throw refusalError(refusal(
      "POLICY_MISSING",
      `The update policy file could not be read (${policyPath}: ${error.code || error.message}).`,
      "Reinstall or repair this install so tools/Updater/update-policy.json is present, then run the command again.",
      { policyPath },
    ));
  }
  const list = (key) => (Array.isArray(policy[key]) ? policy[key].map(String) : []);
  return {
    keepTrees: list("keepTrees"),
    keepFiles: list("keepFiles"),
    keepGlobs: list("keepGlobs").map(globToRegExp),
    keepMine: list("keepMine"),
    backupRoot: typeof policy.backupRoot === "string" ? policy.backupRoot : "_backup",
  };
}

function categoryFor(rel, { marketDbRel, settingsSet, certGlobs }) {
  const l = lower(rel);
  const sqlite = /\.sqlite$/i.test(rel);
  if (marketDbRel && (l === lower(marketDbRel) || l.startsWith(`${lower(marketDbRel)}-`))) return "market";
  if (underOrAt(rel, `${MARKET_DIR_REL}/data`)) return "market";
  if (sqlite || /\.sqlite-(wal|shm)$/i.test(rel)) {
    if (underOrAt(rel, "_local/gameStore") || underOrAt(rel, "server/src/gameStore")) return "world";
    return "data";
  }
  if (settingsSet.has(l)) return "settings";
  if (l === "_local/gamestore/manifest.json") return "store-marker";
  if (underOrAt(rel, "_local/gameStore/content-packs")) return "content-packs";
  if (/^server\/src\/gamestore\/data\/[^/]+\/data\.json$/.test(l)) return "legacy-tables";
  if (underOrAt(rel, STATIC_DATA_REL)) return "data";
  for (const tree of ["_local/gameStore/images", "_local/images", "_local/skinr",
    "server/src/gameStore/images", "server/src/_secondary/image/generated"]) {
    if (underOrAt(rel, tree)) return "images";
  }
  if (underOrAt(rel, "_local/chat") || underOrAt(rel, "server/src/_secondary/data/chat")) return "chat";
  if (underOrAt(rel, "_local/certs") || certGlobs.some((re) => re.test(rel))) return "certs";
  if (LOG_TREES.some((tree) => underOrAt(rel, tree))) return "logs";
  if (LU_RECORD_DIRS.some((tree) => underOrAt(rel, tree))) return "lu-records";
  if (l === ".evejs-installed-files.json") return "lu-records";
  return "data";
}

function sqliteRole(rel) {
  if (/\.sqlite$/i.test(rel)) return { sqlite: "main", sqliteMain: null };
  const side = /^(.*\.sqlite)-(wal|shm)$/i.exec(rel);
  if (side) return { sqlite: side[2].toLowerCase(), sqliteMain: side[1] };
  return { sqlite: null, sqliteMain: null };
}

function buildInventory(installRoot, options = {}) {
  const { isSetupLockPath } = require("../../server/src/gameStore/sharedSaveSwap");
  const root = path.resolve(installRoot);
  const rootStat = lstatOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) {
    throw refusalError(refusal(
      "INSTALL_ROOT_MISSING",
      `There is no install folder at ${root}.`,
      "Run the command from the install folder, or name the install folder.",
      { installRoot: root },
    ));
  }
  const withLogs = options.withLogs === true;
  const policyPath = options.policyPath ? path.resolve(options.policyPath) : toAbs(root, POLICY_REL);
  const policy = loadPolicy(policyPath);
  const market = marketSettings(root);
  const override = dataRootOverride(options.env);
  const configuredMarketRel = toRel(root, market.dbAbs);
  const marketDbRel = configuredMarketRel && configuredMarketRel !== ".." &&
    !configuredMarketRel.startsWith("../") && !path.isAbsolute(configuredMarketRel) ? configuredMarketRel : null;
  const marketKey = marketDbRel === null ? null : lower(marketDbRel);

  const settings = [...policy.keepFiles, ...policy.keepMine, ...LU_SETTINGS_FILES];
  const settingsSet = new Set(settings.map(lower));
  const certGlobs = policy.keepGlobs.filter((re) => /cert/i.test(re.source));
  const ctx = { marketDbRel, settingsSet, certGlobs };
  const backupRootRel = policy.backupRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const ownership = loadTableOwnership();

  // Trees whose whole content is kept (pruned of generated/never-touch/reference/logs below).
  const includeTrees = policy.keepTrees.filter((tree) =>
    !underOrAt(tree, backupRootRel) &&
    !GENERATED_PATHS.some((gen) => matchesGenerated(tree, gen)) &&
    !(LOG_TREES.some((logs) => underOrAt(tree, logs)) && !withLogs));
  if (!includeTrees.some((tree) => underOrAt("_local", tree))) includeTrees.push("_local");

  const entries = [];
  const excluded = [];
  const referenceEntries = [];
  const warnings = [];
  const preservationIssues = [];
  const seen = new Set();

  const addEntry = (rel, stat) => {
    if (isSetupLockPath(rel)) return;
    const key = lower(rel);
    if (seen.has(key)) return;
    seen.add(key);
    const isLink = stat.isSymbolicLink();
    let linkTarget = null;
    if (isLink) {
      try {
        linkTarget = fs.readlinkSync(toAbs(root, rel));
      } catch (error) {
        warnings.push(`${rel}: link target unreadable (${error.code || error.message})`);
      }
    }
    const marketSidecar = marketKey && ["wal", "shm"].find(suffix => key === `${marketKey}-${suffix}`);
    const role = isLink ? { sqlite: null, sqliteMain: null }
      : key === marketKey ? { sqlite: "main", sqliteMain: null }
      : marketSidecar ? { sqlite: marketSidecar, sqliteMain: marketDbRel } : sqliteRole(rel);
    entries.push({
      path: rel,
      absPath: toAbs(root, rel),
      type: isLink ? "link" : "file",
      linkTarget,
      size: stat.size,
      category: categoryFor(rel, ctx),
      sqlite: role.sqlite,
      sqliteMain: role.sqliteMain,
      copyMethod: role.sqlite === "main" ? "vacuum-into" : role.sqlite ? "skip-sidecar" : "copy",
    });
  };
  const exclude = (rel, stat, reason) => {
    excluded.push({
      path: rel,
      type: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file",
      linkTarget: stat.isSymbolicLink() ? safeReadlink(toAbs(root, rel)) : null,
      reason,
    });
  };

  const isIncludedTree = (rel) => includeTrees.some((tree) => underOrAt(rel, tree));
  const isKeptFile = (rel) =>
    settingsSet.has(lower(rel)) ||
    policy.keepGlobs.some((re) => re.test(rel)) ||
    (marketDbRel !== null && [marketDbRel, `${marketDbRel}-wal`, `${marketDbRel}-shm`].some((p) => lower(p) === lower(rel)));

  // Returns the reason a path is left out on purpose, or null.
  const exclusionReason = (rel) => {
    if (isSetupLockPath(rel)) return "setup-lock";
    if (lower(rel) === ".git") return "git";
    // The sealed Standard Market is a program file shipped by the release, not the player's market.
    if (lower(rel) === `${MARKET_DIR_REL}/standard-market`) return "program-carry";
    if (NEVER_TOUCH.some((tree) => underOrAt(rel, tree))) return "never-touch";
    if (underOrAt(rel, backupRootRel)) return "backup-root";
    if (GENERATED_PATHS.some((gen) => matchesGenerated(rel, gen))) return "generated";
    if (!withLogs && LOG_TREES.some((tree) => lower(rel) === lower(tree))) return "logs";
    if (REFERENCE_TREES.some((tree) => lower(rel) === lower(tree))) return "reference";
    return null;
  };

  const walk = (relDir) => {
    const absDir = relDir ? toAbs(root, relDir) : root;
    let names;
    try {
      names = fs.readdirSync(absDir);
    } catch (error) {
      warnings.push(`${relDir || "."}: folder unreadable (${error.code || error.message})`);
      preservationIssues.push({ code: "UNREADABLE_PERSISTENT_DIRECTORY", path: relDir || "." });
      return;
    }
    names.sort();
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      const stat = lstatOrNull(toAbs(root, rel));
      if (!stat) continue;
      const reason = exclusionReason(rel);
      if (reason) {
        exclude(rel, stat, reason);
        if (reason === "reference") handleReference(rel, stat);
        continue;
      }
      if (stat.isDirectory()) {
        walk(rel);
      } else if (isIncludedTree(rel) || isKeptFile(rel)) {
        // Files and links alike; a link is recorded, never followed.
        addEntry(rel, stat);
      }
    }
  };

  let fingerprintLines = [];
  let engineTables = 0;
  const unsavedTables = [];
  const handleReference = (rel, stat) => {
    referenceEntries.push({
      path: rel,
      type: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file",
      linkTarget: stat.isSymbolicLink() ? safeReadlink(toAbs(root, rel)) : null,
    });
    if (lower(rel) !== lower(STATIC_DATA_REL)) return;
    // gameStore/data: fingerprint the engine-owned tables (read through a link for stat only).
    // In a real folder, operator and unclassified tables are data and are backed up.
    const absDir = toAbs(root, rel);
    let tables;
    try {
      tables = fs.readdirSync(absDir).sort();
    } catch (error) {
      warnings.push(`${rel}: folder unreadable (${error.code || error.message})`);
      preservationIssues.push({ code: "UNREADABLE_REFERENCE_DIRECTORY", path: rel });
      return;
    }
    for (const table of tables) {
      const tableRel = `${rel}/${table}`;
      const owner = ownership(table);
      if (owner === "engine") {
        engineTables += 1;
        fingerprintLines = fingerprintLines.concat(statLines(absDir, table));
      } else if (!stat.isSymbolicLink()) {
        const tableStat = lstatOrNull(toAbs(root, tableRel));
        if (!tableStat) continue;
        if (tableStat.isDirectory()) walkAll(tableRel);
        else addEntry(tableRel, tableStat);
      } else {
        // Behind a link the folder belongs to another tree, so nothing in it is copied. Say which
        // edited or unclassified tables that leaves out instead of dropping them silently.
        unsavedTables.push(table);
      }
    }
    if (unsavedTables.length) {
      warnings.push(`${rel}: is a link, so its operator or unclassified tables are not backed up ` +
        `(${unsavedTables.join(", ")})`);
      preservationIssues.push({ code: "UNBACKED_LINKED_TABLES", path: rel, tables: [...unsavedTables] });
    }
  };
  // Everything under a folder, no inclusion test (the caller decided), links recorded.
  const walkAll = (relDir) => {
    let names;
    try {
      names = fs.readdirSync(toAbs(root, relDir)).sort();
    } catch (error) {
      warnings.push(`${relDir}: folder unreadable (${error.code || error.message})`);
      preservationIssues.push({ code: "UNREADABLE_PERSISTENT_DIRECTORY", path: relDir });
      return;
    }
    for (const name of names) {
      const rel = `${relDir}/${name}`;
      const stat = lstatOrNull(toAbs(root, rel));
      if (!stat) continue;
      if (stat.isDirectory()) walkAll(rel);
      else addEntry(rel, stat);
    }
  };

  walk("");

  // A market database configured outside every kept tree is still the market.
  if (marketDbRel && !seen.has(lower(marketDbRel))) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const stat = lstatOrNull(toAbs(root, marketDbRel + suffix));
      if (stat && !stat.isDirectory()) addEntry(marketDbRel + suffix, stat);
    }
  }
  if (!marketDbRel) {
    warnings.push(`market database is outside the install (${market.dbAbs}); it is not in this inventory`);
    preservationIssues.push({ code: "EXTERNAL_MARKET_DATABASE", path: market.dbAbs });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const entry of entries) {
    if (entry.type === "link") preservationIssues.push({ code: "LINKED_PERSISTENT_DATA", path: entry.path, target: entry.linkTarget });
    if (entry.type === "link" && entry.linkTarget !== null && !fs.existsSync(entry.absPath)) {
      warnings.push(`${entry.path}: link target does not exist (${entry.linkTarget})`);
    }
  }

  let bytes = 0;
  let sqliteBytes = 0;
  let files = 0;
  let links = 0;
  for (const entry of entries) {
    bytes += entry.size;
    if (entry.type === "link") links += 1;
    else files += 1;
    if (entry.sqlite === "main" || entry.sqlite === "wal") sqliteBytes += entry.size;
  }
  // A VACUUM INTO copy is at most main + wal; -shm is never copied.
  const estimateBytes = entries
    .filter((entry) => entry.sqlite !== "shm")
    .reduce((total, entry) => total + entry.size, 0);

  const worldEntry = entries.find((entry) => lower(entry.path) === lower(WORLD_REL) && entry.type === "file");
  return {
    installRoot: root,
    policyPath,
    withLogs,
    entries,
    excluded,
    reference: {
      entries: referenceEntries,
      fingerprint: fingerprintLines.length
        ? crypto.createHash("sha256").update(fingerprintLines.join("\n")).digest("hex")
        : null,
      tables: engineTables,
      unsavedTables,
    },
    dataRootOverride: override,
    marketDatabaseOverride: path.relative(path.join(root, MARKET_DIR_REL, DEFAULT_MARKET_DB_REL), market.dbAbs) ? market.dbAbs : null,
    marketDatabase: marketDbRel && seen.has(lower(marketDbRel)) ? marketDbRel : null,
    worldDatabase: worldEntry ? worldEntry.path : null,
    totals: {
      files,
      links,
      bytes,
      sqliteBytes,
      estimateBytes,
      neededBytes: Math.ceil(estimateBytes * SPACE_MARGIN),
    },
    warnings,
    preservationIssues,
  };
}

function matchesGenerated(rel, gen) {
  if (!gen.includes("/")) return rel.split("/").some((part) => lower(part) === lower(gen));
  return underOrAt(rel, gen);
}

function safeReadlink(abs) {
  try {
    return fs.readlinkSync(abs);
  } catch {
    return null;
  }
}

// "table/relative/file\tsize\tmtimeMs" for every file under one table, stat through links.
function statLines(dataDir, table) {
  const out = [];
  const visit = (relParts) => {
    const abs = path.join(dataDir, ...relParts);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      let names = [];
      try {
        names = fs.readdirSync(abs).sort();
      } catch {
        return;
      }
      for (const name of names) visit([...relParts, name]);
    } else {
      out.push(`${relParts.join("/")}\t${stat.size}\t${Math.trunc(stat.mtimeMs)}`);
    }
  };
  visit([table]);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Install shape

// The full-install receipt is evidence of a completed first install. Read it only from the
// installation's own directories, not through a symlink or Windows junction.
function hasFullInstallRecord(root) {
  if (!lstatOrNull(toAbs(root, "_local"))?.isDirectory() ||
      !lstatOrNull(toAbs(root, LU_INSTALL_RECORD_DIR))?.isDirectory()) return false;
  const file = toAbs(root, LU_INSTALL_RECORD_REL);
  if (!lstatOrNull(file)?.isFile()) return false;
  try {
    const record = readJson(file);
    return record?.schema === LU_INSTALL_RECORD_SCHEMA &&
      typeof record.sourceCommit === "string" && /^[0-9a-f]{40}$/i.test(record.sourceCommit) &&
      Number.isSafeInteger(record.bundle) && record.bundle > 0;
  } catch {
    return false;
  }
}

function detectInstallShape(installRoot) {
  const root = path.resolve(installRoot);
  const records = INSTALL_RECORDS.map((record) => ({
    name: record.name,
    path: record.path,
    present: record.name === "lu-install"
      ? hasFullInstallRecord(root)
      : Boolean(lstatOrNull(toAbs(root, record.path))?.isFile()),
  }));
  const has = (name) => records.find((record) => record.name === name).present;
  const isGit = lstatOrNull(path.join(root, ".git")) !== null;
  const stockMarkers = STOCK_INSTALL_MARKERS.every((rel) => Boolean(lstatOrNull(toAbs(root, rel))?.isFile()));

  let shape = "unknown";
  let adapter = null;
  if (isGit) shape = "git-checkout";
  else if (has("integrated-lu")) [shape, adapter] = ["integrated-lu", "full-tree"];
  else if (has("direct-deploy") || has("direct-deploy-managed")) [shape, adapter] = ["direct-deploy", "full-tree"];
  else if (has("xeve-patch")) [shape, adapter] = ["xeve-patch", "xeve-patch"];
  else if (has("lu-install")) [shape, adapter] = ["full-install", "full-tree"];
  else if (launcherReceipt.hasLauncherReceipt(root)) [shape, adapter] = ["launcher-package", "full-tree"];
  else if (has("linux-setup-release")) shape = "stock";

  let ref = null;
  if (shape === "git-checkout") {
    ref = refusal(
      "GIT_CHECKOUT_NO_UPDATE",
      "This folder is a Git checkout. Backup and restore work here; update does not.",
      "Update a Git checkout with Git (pull or check out the new branch).",
    );
  } else if (shape === "stock") {
    ref = refusal(
      "NO_LU_INSTALLED",
      "This is a stock EveJS install without Living Universe, so there is no LU to update.",
      "Install Living Universe with the installer first.",
    );
  } else if (shape === "unknown") {
    ref = refusal(
      "UNKNOWN_SHAPE",
      stockMarkers
        ? "This EveJS install carries no recognized install record, so the tool cannot tell how LU " +
          "was installed. Backup and restore work here; update does not."
        : "This folder carries no recognized install record, so the tool cannot tell how it was installed.",
      "Run the tool from an install made by the LU installer, or reinstall with it.",
      { records: INSTALL_RECORDS.map((record) => record.path) },
    );
  }
  return {
    shape,
    adapter,
    isGit,
    records,
    stockMarkers,
    backupAllowed: shape !== "unknown" || stockMarkers,
    updateAllowed: adapter !== null,
    refusal: ref,
  };
}

// ---------------------------------------------------------------------------------------------
// Servers stopped

function serverPorts(installRoot) {
  let server = {};
  try {
    server = readJson(toAbs(installRoot, "config/server.json"));
  } catch {
    server = {};
  }
  const pick = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
  };
  let imagesPort = DEFAULT_PORTS.images;
  try {
    const url = new URL(String(server.images && server.images.imageServerUrl));
    imagesPort = pick(url.port, DEFAULT_PORTS.images);
  } catch {
    imagesPort = DEFAULT_PORTS.images;
  }
  const market = marketSettings(installRoot);
  return [
    { name: "game", source: "config/server.json", port: pick(server.network && server.network.serverPort, DEFAULT_PORTS.game) },
    { name: "gateway", source: "config/server.json", port: pick(server.gateway && server.gateway.microservicesPort, DEFAULT_PORTS.gateway) },
    { name: "images", source: "config/server.json", port: imagesPort },
    { name: "market-http", source: MARKET_TOML_REL, port: market.httpPort },
    { name: "market-rpc", source: MARKET_TOML_REL, port: market.rpcPort },
  ];
}

// Open = something accepted a connection. A timeout counts as open: on loopback nothing drops
// packets, so a port that neither accepts nor refuses is busy, and busy fails closed.
function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function readLeases(worldAbs, now) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(worldAbs, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_persistence_owners'")
      .get();
    if (!table) return [];
    const columns = new Set(db.prepare("PRAGMA table_info('_persistence_owners')").all().map((c) => c.name));
    const exclusive = columns.has("exclusive") ? "exclusive" : "0 AS exclusive";
    const expires = columns.has("lease_expires_at") ? "lease_expires_at" : "0 AS lease_expires_at";
    return db
      .prepare(`SELECT owner_role, instance_id, active, ${exclusive}, ${expires} FROM _persistence_owners ORDER BY owner_role`)
      .all()
      .map((row) => {
        const leaseExpiresAt = Number(row.lease_expires_at);
        const live = Number(row.active) === 1 && leaseExpiresAt > now;
        return {
          ownerRole: String(row.owner_role),
          instanceId: String(row.instance_id),
          active: Number(row.active) === 1,
          exclusive: Number(row.exclusive) === 1,
          leaseExpiresAt,
          live,
          waitMs: live ? leaseExpiresAt - now : 0,
        };
      });
  } finally {
    db.close();
  }
}

function describeWait(waitMs) {
  const minutes = Math.ceil(waitMs / 60_000);
  return minutes <= 1 ? "1 minute" : `${minutes} minutes`;
}

async function checkServersStopped(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const worldAbs = toAbs(root, WORLD_REL);
  try {
    const { pendingSaveSwap } = require("../../server/src/gameStore/sharedSaveSwap");
    const pending = pendingSaveSwap(worldAbs);
    if (pending) {
      const message = pending === "marked" ? "A Setup Game save upgrade is waiting for recovery."
        : "The active Game database is missing and a Setup backup and staging file exist without a recovery marker.";
      const next = pending === "marked" ? "With Game and Market stopped, rerun Setup to finish the marked upgrade."
        : "Keep the original backup, staged save and sidecars together. Inspect the interrupted Setup upgrade.";
      return { ok: false, ports: [], leases: [], worldChecked: false,
        refusals: [refusal("SETUP_SAVE_SWAP_PENDING", message, next, { world: WORLD_REL, pending })] };
    }
  } catch (error) {
    return { ok: false, ports: [], leases: [], worldChecked: false,
      refusals: [refusal("SETUP_SAVE_SWAP_UNREADABLE", `The pending Setup save state could not be checked (${error.message}).`,
        "Check the install and saved files before running the command again.", { world: WORLD_REL })] };
  }
  const now = options.now ?? Date.now();
  const host = options.host || "127.0.0.1";
  const timeoutMs = options.connectTimeoutMs ?? 750;

  const ports = serverPorts(root);
  const opens = await Promise.all(ports.map((p) => probePort(host, p.port, timeoutMs)));
  ports.forEach((p, i) => {
    p.open = opens[i];
  });

  const refusals = [];
  const override = dataRootOverride(options.env);
  if (override) refusals.push(dataRootOverrideRefusal(override));
  const openGame = ports.filter((p) => p.open && !p.name.startsWith("market"));
  const openMarket = ports.filter((p) => p.open && p.name.startsWith("market"));
  if (openGame.length) {
    refusals.push(refusal(
      "SERVER_PORT_OPEN",
      `The game server is still running (port ${openGame.map((p) => p.port).join(", ")} answers).`,
      "Stop the server, then run the command again.",
      { ports: openGame },
    ));
  }
  if (openMarket.length) {
    refusals.push(refusal(
      "MARKET_PORT_OPEN",
      `The market server is still running (port ${openMarket.map((p) => p.port).join(", ")} answers).`,
      "Stop the market server, then run the command again.",
      { ports: openMarket },
    ));
  }

  let leases = [];
  let worldChecked = false;
  // skipWorld: ports only (a dry run asks before it copies anything).
  if (!options.skipWorld && lstatOrNull(worldAbs)?.isFile()) {
    try {
      // A dry run passes readFile: the lease rows come from a private copy (dryRunView.js).
      leases = readLeases(options.readFile ? options.readFile(worldAbs) : worldAbs, now);
      worldChecked = true;
    } catch (error) {
      refusals.push(refusal(
        "WORLD_UNREADABLE",
        `The world file could not be read to check that it is free (${error.message}).`,
        "Start and stop the server once so it closes the world cleanly, then run the command again.",
        { path: WORLD_REL },
      ));
    }
  }
  const live = leases.filter((lease) => lease.live);
  if (live.length) {
    const waitMs = Math.max(...live.map((lease) => lease.waitMs));
    refusals.push(refusal(
      "LEASE_ACTIVE",
      `The world is still marked in use by ${live.map((lease) => lease.ownerRole).join(", ")} ` +
        `for up to ${describeWait(waitMs)} (a server or maintenance tool is running, or stopped without closing).`,
      `Stop the server or tool if it runs; otherwise wait ${describeWait(waitMs)} and run the command again.`,
      { leases: live },
    ));
  }
  return { ok: refusals.length === 0, ports, leases, worldChecked, refusals };
}

// ---------------------------------------------------------------------------------------------
// Disk space

function nearestExisting(abs) {
  let current = path.resolve(abs);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function checkDiskSpace({
  installRoot,
  backupRoot,
  neededBytes = 0,
  installNeededBytes = 0,
  statfs = fs.statfsSync,
} = {}) {
  const root = path.resolve(installRoot);
  const backupPath = backupRoot ? path.resolve(backupRoot) : toAbs(root, DEFAULT_BACKUP_REL);
  const backupAt = nearestExisting(backupPath);
  const installAt = nearestExisting(root);
  const free = (at) => {
    const s = statfs(at);
    return Number(s.bavail) * Number(s.bsize);
  };
  let sameDrive = false;
  try {
    sameDrive = fs.statSync(backupAt).dev === fs.statSync(installAt).dev;
  } catch {
    sameDrive = false;
  }
  const backupFree = free(backupAt);
  const installFree = free(installAt);
  // On one drive both needs come out of the same free space.
  const backupOk = backupFree >= neededBytes + (sameDrive ? installNeededBytes : 0);
  const installOk = installFree >= installNeededBytes + (sameDrive ? neededBytes : 0);

  const refusals = [];
  if (!backupOk) {
    refusals.push(refusal(
      "LOW_DISK_BACKUP",
      `Not enough free space for the backup: it needs ${formatBytes(neededBytes + (sameDrive ? installNeededBytes : 0))}, ` +
        `the drive holding ${backupPath} has ${formatBytes(backupFree)}.`,
      "Free space on that drive, or choose another backup folder, then run the command again.",
      { path: backupPath, freeBytes: backupFree, neededBytes },
    ));
  }
  if (!installOk) {
    refusals.push(refusal(
      "LOW_DISK_INSTALL",
      `Not enough free space in the install for the update: it needs ${formatBytes(installNeededBytes + (sameDrive ? neededBytes : 0))}, ` +
        `the drive holding ${root} has ${formatBytes(installFree)}.`,
      "Free space on the install drive, then run the command again.",
      { path: root, freeBytes: installFree, neededBytes: installNeededBytes },
    ));
  }
  return {
    ok: refusals.length === 0,
    backup: { path: backupPath, measuredAt: backupAt, freeBytes: backupFree, neededBytes, ok: backupOk },
    install: { path: root, freeBytes: installFree, neededBytes: installNeededBytes, ok: installOk },
    sameDrive,
    refusals,
  };
}

// ---------------------------------------------------------------------------------------------
// Everything at once

async function runPreflight(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const refusals = [];
  const shape = detectInstallShape(root);
  if (shape.refusal && (options.forUpdate || !shape.backupAllowed)) refusals.push(shape.refusal);

  let inventory = null;
  try {
    inventory = buildInventory(root, options);
  } catch (error) {
    if (!error.refusal) throw error;
    refusals.push(error.refusal);
  }
  const servers = await checkServersStopped(root, options);
  refusals.push(...servers.refusals);
  let disk = null;
  if (inventory) {
    disk = checkDiskSpace({
      installRoot: root,
      backupRoot: options.backupRoot,
      neededBytes: inventory.totals.neededBytes,
      installNeededBytes: options.installNeededBytes || 0,
      statfs: options.statfs || fs.statfsSync,
    });
    refusals.push(...disk.refusals);
  }
  return { ok: refusals.length === 0, shape, inventory, servers, disk, refusals };
}

module.exports = {
  buildInventory,
  detectInstallShape,
  checkServersStopped,
  serverPorts,
  probePort,
  checkDiskSpace,
  marketSettings,
  runPreflight,
  INSTALL_RECORDS,
  LU_INSTALL_RECORD_REL,
  LU_INSTALL_RECORD_SCHEMA,
  GENERATED_PATHS,
  NEVER_TOUCH,
  LU_SETTINGS_FILES,
  DEFAULT_PORTS,
  DATA_ROOT_VARIABLES,
  STOCK_INSTALL_MARKERS,
  WORLD_REL,
};

// `node tools/lu-update/inventory.js [installRoot] [--with-logs]`: read-only report.
if (require.main === module) {
  const args = process.argv.slice(2);
  const target = args.find((arg) => !arg.startsWith("--")) || path.resolve(__dirname, "..", "..");
  runPreflight(target, { withLogs: args.includes("--with-logs") }).then((result) => {
    const inv = result.inventory;
    console.log(`Install: ${path.resolve(target)} (${result.shape.shape})`);
    if (inv) {
      console.log(`Backup would take ${inv.entries.length} entries, ${formatBytes(inv.totals.bytes)} ` +
        `(needs ${formatBytes(inv.totals.neededBytes)} free).`);
    }
    for (const ref of result.refusals) console.log(`Refused: ${ref.message} Nothing was changed. ${ref.next}`);
    if (result.ok) console.log("All checks passed. Nothing was changed.");
    process.exitCode = result.ok ? 0 : 2;
  });
}
